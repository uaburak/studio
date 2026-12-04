import Foundation

/// The phone as a canvas worker on the hub (Aşama 4): the worker protocol of packages/contract
/// protocol.ts over `GET /api/hub/canvas`, with the account's session (an owner or Admin — never a
/// worker token), announcing only the canvas types the phone's Wecra engine runs
/// (`DEVICE_CANVAS_JOB_TYPES`). The hub keeps the canvas jobs on the Mac app's canvas runner while
/// it is connected ("Mac first") and gives an Admin's phone only its brands' jobs.
///
/// As the Mac's executor (apps/desktop/src/main/canvas/executor.ts): `hello` with the jobs it still
/// holds, `job.ack` then progress and heartbeats while a job runs, the result kept until the hub
/// acknowledges it (sent again after a reconnect), a cancel aborts it, one job at a time (a second
/// dispatch is handed back as busy). `release(reason:)` hands a running job back at once — the app
/// is leaving the foreground and the job could not finish in the time iOS gives — so the hub
/// queues it again instead of waiting for the lease to run out.
public actor CanvasWorkerClient {
    /// The canvas job types the phone runs (contract `DEVICE_CANVAS_JOB_TYPES`).
    public static let capabilities = ["canvas.read", "canvas.apply", "canvas.create"]
    /// The hub's protocol version (contract `PROTOCOL_VERSION`).
    public static let protocolVersion = 1
    /// Byte for byte the contract's `KEEPALIVE_PING_FRAME` (answered without waking the hub).
    public static let keepalive = #"{"type":"ping","ts":0}"#

    /// What runs a job (the Wecra page): its output as JSON, or a thrown error (its message is
    /// the job's error).
    public typealias Run = @Sendable (_ job: Data, _ progress: @escaping @Sendable (Double, String?) -> Void) async throws -> Data
    public typealias Cancel = @Sendable (_ jobId: String) async -> Void
    public typealias Connect = @Sendable () async throws -> any CanvasWorkerSocket

    public enum State: Equatable, Sendable {
        case stopped, connecting, connected, waiting
    }

    private let workerId: String
    private let version: String
    private let connect: Connect
    private let run: Run
    private let cancel: Cancel
    private let heartbeat: Duration
    private let ping: Duration
    private let retry: @Sendable (Int) -> Duration

    private var socket: (any CanvasWorkerSocket)?
    /// Frames go out one after another, in the order they were made (one sender per socket).
    private var outbox: AsyncStream<String>.Continuation?
    private var unsent = 0
    private var generation = 0
    private var failures = 0
    private(set) public var state: State = .stopped
    /// The running job: its id, attempt and task.
    private var active: (id: String, attempt: Int?, task: Task<Void, Never>, reason: String?)?
    /// Results the hub has not acknowledged (sent again after a reconnect).
    private var results: [String: String] = [:]
    private var loops: [Task<Void, Never>] = []
    private var onState: (@Sendable (State) -> Void)?

    public init(workerId: String, version: String, connect: @escaping Connect, run: @escaping Run, cancel: @escaping Cancel,
                heartbeat: Duration = .seconds(15), ping: Duration = .seconds(30),
                retry: @escaping @Sendable (Int) -> Duration = { .seconds(min(30, 1 << min($0, 5))) }) {
        self.workerId = workerId
        self.version = version
        self.connect = connect
        self.run = run
        self.cancel = cancel
        self.heartbeat = heartbeat
        self.ping = ping
        self.retry = retry
    }

    public func observe(_ listener: @escaping @Sendable (State) -> Void) {
        onState = listener
        listener(state)
    }

    public var runningJob: String? { active?.id }
    public var pendingResults: Int { results.count }

    private func set(_ next: State) {
        guard state != next else { return }
        state = next
        onState?(next)
    }

    // MARK: Lifecycle

    public func start() {
        guard state == .stopped else { return }
        set(.connecting)
        loops = [
            Task { [weak self] in await self?.every(\.heartbeat) { await $0.beat() } },
            Task { [weak self] in await self?.every(\.ping) { await $0.sendRaw(CanvasWorkerClient.keepalive) } },
        ]
        Task { await self.open() }
    }

    /// Stops: a running job is handed back (`job.release`, sent before the socket closes), the
    /// socket closed.
    public func stop(reason: String = "app background") async {
        guard state != .stopped else { return }
        await release(reason: reason)
        await flush(timeout: .seconds(2))
        for loop in loops { loop.cancel() }
        loops = []
        generation += 1
        closeSocket()
        set(.stopped)
    }

    /// Waits until every frame made so far went out (or `timeout`).
    private func flush(timeout: Duration) async {
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        while unsent > 0, socket != nil, clock.now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    private func closeSocket() {
        outbox?.finish()
        outbox = nil
        unsent = 0
        socket?.close()
        socket = nil
    }

    /// Hands the running job back to the hub now (it queues it again), and aborts it here.
    public func release(reason: String) async {
        guard let job = active else { return }
        active?.reason = "release"
        send(["type": "job.release", "jobId": job.id, "reason": reason], attempt: job.attempt)
        job.task.cancel()
        await cancel(job.id)
        if active?.id == job.id { active = nil }
    }

    /// Waits until the running job has finished (true) or `timeout` passed (false).
    public func finishRunning(timeout: Duration) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        while active != nil, clock.now < deadline {
            try? await Task.sleep(for: .milliseconds(100))
        }
        return active == nil
    }

    private func every(_ interval: KeyPath<CanvasWorkerClient, Duration>, _ body: @Sendable (CanvasWorkerClient) async -> Void) async {
        let period = self[keyPath: interval]
        while !Task.isCancelled {
            try? await Task.sleep(for: period)
            if Task.isCancelled { return }
            await body(self)
        }
    }

    private func open() async {
        guard state != .stopped else { return }
        generation += 1
        let mine = generation
        set(.connecting)
        do {
            let socket = try await connect()
            guard mine == generation, state != .stopped else { return socket.close() }
            self.socket = socket
            let (frames, outbox) = AsyncStream<String>.makeStream()
            self.outbox = outbox
            unsent = 0
            Task { [weak self] in
                for await text in frames {
                    try? await socket.send(text)
                    await self?.didSend()
                }
            }
            failures = 0
            set(.connected)
            hello()
            for result in results.values { sendRaw(result) }
            Task { await self.receiveLoop(socket, generation: mine) }
        } catch {
            lost(mine)
        }
    }

    private func lost(_ mine: Int) {
        guard mine == generation, state != .stopped else { return }
        closeSocket()
        failures += 1
        set(.waiting)
        let wait = retry(failures)
        Task {
            try? await Task.sleep(for: wait)
            await self.reopen(after: mine)
        }
    }

    private func reopen(after mine: Int) async {
        guard mine == generation, state == .waiting else { return }
        await open()
    }

    private func receiveLoop(_ socket: any CanvasWorkerSocket, generation mine: Int) async {
        while mine == generation {
            do {
                let text = try await socket.receive()
                guard mine == generation else { return }
                receive(text)
            } catch {
                lost(mine)
                return
            }
        }
    }

    // MARK: Protocol

    private func hello() {
        var held = results.keys.sorted()
        if let id = active?.id, !held.contains(id) { held.insert(id, at: 0) }
        send([
            "type": "hello",
            "protocolVersion": Self.protocolVersion,
            "workerId": workerId,
            "capabilities": Self.capabilities,
            "workerVersion": version,
            "concurrency": 1,
            "activeJobIds": Array(held.prefix(100)),
        ])
    }

    private func beat() {
        if let id = active?.id { send(["type": "job.heartbeat", "jobIds": [id]]) }
        for result in results.values { sendRaw(result) }
    }

    /// One frame from the hub.
    func receive(_ text: String) {
        guard let data = text.data(using: .utf8),
              let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = message["type"] as? String else { return }
        switch type {
        case "ping":
            send(["type": "pong", "ts": message["ts"] as? Int ?? 0])
        case "job.dispatch":
            guard let job = message["job"] as? [String: Any], let id = job["id"] as? String,
                  let jobData = try? JSONSerialization.data(withJSONObject: job) else { return }
            dispatch(id: id, type: job["type"] as? String ?? "", job: jobData, attempt: message["attempt"] as? Int)
        case "job.cancel":
            guard let id = message["jobId"] as? String, let job = active, job.id == id else { return }
            active?.reason = "cancel"
            job.task.cancel()
            Task { await self.cancel(id) }
        case "job.result.ack":
            if let id = message["jobId"] as? String { results.removeValue(forKey: id) }
        default:
            return
        }
    }

    private func dispatch(id: String, type: String, job: Data, attempt: Int?) {
        if active?.id == id { return }
        if let result = results[id] {
            // Finished already (the ack got lost): the result again.
            sendRaw(result)
            return
        }
        guard active == nil, Self.capabilities.contains(type) else {
            send(["type": "job.release", "jobId": id, "reason": "busy"], attempt: attempt)
            return
        }
        send(["type": "job.ack", "jobId": id], attempt: attempt)
        let run = self.run
        let task = Task { [weak self] in
            let report: @Sendable (Double, String?) -> Void = { [weak self] value, message in
                Task { await self?.progress(id: id, attempt: attempt, value: value, message: message) }
            }
            do {
                let output = try await run(job, report)
                await self?.finish(id: id, attempt: attempt, output: output, error: nil)
            } catch {
                await self?.finish(id: id, attempt: attempt, output: nil, error: error)
            }
        }
        active = (id, attempt, task, nil)
    }

    private func progress(id: String, attempt: Int?, value: Double, message: String?) {
        guard active?.id == id else { return }
        var frame: [String: Any] = ["type": "job.progress", "jobId": id, "progress": max(0, min(1, value))]
        if let message, !message.isEmpty { frame["message"] = String(message.prefix(2_000)) }
        send(frame, attempt: attempt)
    }

    private func finish(id: String, attempt: Int?, output: Data?, error: (any Error)?) {
        guard let job = active, job.id == id else { return }
        active = nil
        // Handed back (the app is leaving): the hub runs it again; nothing to report.
        if job.reason == "release" { return }
        var frame: [String: Any] = ["type": "job.result", "jobId": id]
        if let attempt { frame["attempt"] = attempt }
        if job.reason == "cancel" {
            frame["status"] = "cancelled"
        } else if let output, let object = try? JSONSerialization.jsonObject(with: output) as? [String: Any] {
            frame["status"] = "succeeded"
            frame["output"] = object
        } else {
            frame["status"] = "failed"
            frame["error"] = String((error.map(Self.describe) ?? "Tuval işi sonuç vermedi.").prefix(10_000))
        }
        guard let text = Self.encode(frame) else { return }
        results[id] = text
        sendRaw(text)
    }

    static func describe(_ error: any Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
    }

    // MARK: Frames

    static func encode(_ frame: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(frame),
              let data = try? JSONSerialization.data(withJSONObject: frame, options: [.sortedKeys]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// `attempt`, when the dispatch had one, echoed (an older hub's dispatch has none).
    private func send(_ frame: [String: Any], attempt: Int? = nil) {
        var frame = frame
        if let attempt { frame["attempt"] = attempt }
        guard let text = Self.encode(frame) else { return }
        sendRaw(text)
    }

    private func sendRaw(_ text: String) {
        guard socket != nil, state == .connected, let outbox else { return }
        unsent += 1
        outbox.yield(text)
    }

    private func didSend() {
        unsent = max(0, unsent - 1)
    }
}

/// The hub's WebSocket as the worker client uses it (URLSession's in the app, a fake in tests).
public protocol CanvasWorkerSocket: AnyObject, Sendable {
    func send(_ text: String) async throws
    func receive() async throws -> String
    func close()
}

/// `URLSessionWebSocketTask` as a `CanvasWorkerSocket`.
public final class URLSessionCanvasWorkerSocket: CanvasWorkerSocket, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    public init(request: URLRequest, session: URLSession = .shared) {
        task = session.webSocketTask(with: request)
        task.maximumMessageSize = 16 * 1024 * 1024
        task.resume()
    }

    public func send(_ text: String) async throws {
        try await task.send(.string(text))
    }

    public func receive() async throws -> String {
        switch try await task.receive() {
        case .string(let text): return text
        case .data(let data): return String(decoding: data, as: UTF8.self)
        @unknown default: return ""
        }
    }

    public func close() {
        task.cancel(with: .normalClosure, reason: nil)
    }
}

extension APIClient {
    /// The phone's canvas worker socket (`GET /api/hub/canvas`) with this client's session.
    public func canvasWorkerSocket() async throws -> URLSessionCanvasWorkerSocket {
        var request = URLRequest(url: try webSocketURL("/api/hub/canvas"))
        for (name, value) in try await authHeaders() { request.setValue(value, forHTTPHeaderField: name) }
        return URLSessionCanvasWorkerSocket(request: request, session: session)
    }
}
