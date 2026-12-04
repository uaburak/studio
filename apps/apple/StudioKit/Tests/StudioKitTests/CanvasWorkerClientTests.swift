import Foundation
import Synchronization
import Testing
@testable import StudioKit

/// The phone's canvas worker on the hub (CanvasWorkerClient): the worker protocol as the Mac's
/// canvas executor speaks it, with a fake socket and a fake Wecra page.
@Suite("Canvas worker (iPhone)")
struct CanvasWorkerClientTests {
    /// A hub socket in memory: what the client sent, and frames to hand it.
    final class FakeSocket: CanvasWorkerSocket, @unchecked Sendable {
        private let state = Mutex<(sent: [String], inbox: [String], waiting: CheckedContinuation<String, Error>?, closed: Bool)>(([], [], nil, false))

        func send(_ text: String) async throws {
            state.withLock { $0.sent.append(text) }
        }

        func receive() async throws -> String {
            try await withCheckedThrowingContinuation { c in
                let ready: String?? = state.withLock { s in
                    if s.closed { return .some(nil) }
                    if !s.inbox.isEmpty { return .some(s.inbox.removeFirst()) }
                    s.waiting = c
                    return .none
                }
                switch ready {
                case .some(.some(let text)): c.resume(returning: text)
                case .some(.none): c.resume(throwing: URLError(.networkConnectionLost))
                case .none: break
                }
            }
        }

        func close() {
            let waiting = state.withLock { s -> CheckedContinuation<String, Error>? in
                s.closed = true
                defer { s.waiting = nil }
                return s.waiting
            }
            waiting?.resume(throwing: URLError(.networkConnectionLost))
        }

        func deliver(_ object: [String: Any]) {
            let text = String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)!
            let waiting = state.withLock { s -> CheckedContinuation<String, Error>? in
                if let w = s.waiting {
                    s.waiting = nil
                    return w
                }
                s.inbox.append(text)
                return nil
            }
            waiting?.resume(returning: text)
        }

        var frames: [[String: Any]] {
            state.withLock { $0.sent }.compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
        }

        func frames(_ type: String) -> [[String: Any]] { frames.filter { $0["type"] as? String == type } }
    }

    /// The page: each job waits until the test lets it finish.
    final class FakePage: @unchecked Sendable {
        let gates = Mutex<[String: CheckedContinuation<Data, Error>]>([:])
        let cancelled = Mutex<[String]>([])
        let started = Mutex<[String]>([])

        func run(_ job: Data, _ progress: @escaping @Sendable (Double, String?) -> Void) async throws -> Data {
            let object = try JSONSerialization.jsonObject(with: job) as? [String: Any]
            let id = object?["id"] as? String ?? ""
            started.withLock { $0.append(id) }
            progress(0.5, "Kareler dışa aktarılıyor")
            return try await withCheckedThrowingContinuation { c in gates.withLock { $0[id] = c } }
        }

        func finish(_ id: String, output: [String: Any]? = ["version": 4], error: String? = nil) {
            let gate = gates.withLock { $0.removeValue(forKey: id) }
            if let error {
                gate?.resume(throwing: NSError(domain: "wecra", code: 1, userInfo: [NSLocalizedDescriptionKey: error]))
            } else {
                gate?.resume(returning: try! JSONSerialization.data(withJSONObject: output ?? [:]))
            }
        }

        func cancel(_ id: String) {
            cancelled.withLock { $0.append(id) }
            finish(id, error: "İptal edildi.")
        }
    }

    /// The sockets the client opened, in order.
    final class Sockets: @unchecked Sendable {
        private let list = Mutex<[FakeSocket]>([])
        func add(_ socket: FakeSocket) { list.withLock { $0.append(socket) } }
        var count: Int { list.withLock { $0.count } }
        var first: FakeSocket? { list.withLock { $0.first } }
        var last: FakeSocket? { list.withLock { $0.last } }
    }

    private func until(_ condition: @escaping () async -> Bool) async {
        for _ in 0..<200 {
            if await condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    private func make(_ sockets: Sockets, page: FakePage) -> CanvasWorkerClient {
        CanvasWorkerClient(
            workerId: "iphone-test", version: "1.0",
            connect: {
                let socket = FakeSocket()
                sockets.add(socket)
                return socket
            },
            run: { job, progress in try await page.run(job, progress) },
            cancel: { id in page.cancel(id) },
            heartbeat: .milliseconds(30), ping: .seconds(60), retry: { _ in .milliseconds(20) })
    }

    private func dispatch(_ socket: FakeSocket, id: String, type: String = "canvas.apply", attempt: Int = 1) {
        socket.deliver(["type": "job.dispatch", "attempt": attempt, "job": [
            "id": id, "type": type, "status": "running", "payload": [:],
            "createdAt": "2026-12-04T10:00:00.000Z", "updatedAt": "2026-12-04T10:00:00.000Z",
        ]])
    }

    @Test func saysHelloWithTheCanvasTypesOnly() async throws {
        let sockets = Sockets()
        let client = make(sockets, page: FakePage())
        await client.start()
        await until { sockets.first?.frames("hello").isEmpty == false }
        let hello = try #require(sockets.first?.frames("hello").first)
        #expect(hello["capabilities"] as? [String] == ["canvas.read", "canvas.apply", "canvas.create"])
        #expect(hello["concurrency"] as? Int == 1)
        #expect(hello["protocolVersion"] as? Int == 1)
        #expect(hello["workerId"] as? String == "iphone-test")
        await client.stop()
    }

    @Test func runsAJobAndKeepsItsResultUntilTheHubAcknowledges() async throws {
        let sockets = Sockets()
        let page = FakePage()
        let client = make(sockets, page: page)
        await client.start()
        await until { sockets.count == 1 }
        let socket = try #require(sockets.first)
        socket.deliver(["type": "ping", "ts": 5])
        dispatch(socket, id: "job-1")
        await until { page.started.withLock { $0 } == ["job-1"] }
        #expect(socket.frames("job.ack").first?["jobId"] as? String == "job-1")
        #expect(socket.frames("pong").first?["ts"] as? Int == 5)
        // One at a time: a second job is handed back; another type too.
        dispatch(socket, id: "job-2")
        dispatch(socket, id: "job-3", type: "content.generate")
        await until { socket.frames("job.release").count == 2 }
        #expect(socket.frames("job.release").map { $0["reason"] as? String } == ["busy", "busy"])
        await until { !socket.frames("job.progress").isEmpty }
        #expect(socket.frames("job.progress").first?["message"] as? String == "Kareler dışa aktarılıyor")
        // Heartbeats while it runs.
        await until { !socket.frames("job.heartbeat").isEmpty }
        page.finish("job-1")
        await until { !socket.frames("job.result").isEmpty }
        let result = try #require(socket.frames("job.result").first)
        #expect(result["status"] as? String == "succeeded")
        #expect((result["output"] as? [String: Any])?["version"] as? Int == 4)
        #expect(result["attempt"] as? Int == 1)
        #expect(await client.pendingResults == 1)
        // Not acknowledged: sent again after a reconnect, then the ack drops it.
        socket.close()
        await until { sockets.count == 2 }
        let second = try #require(sockets.last)
        await until { !second.frames("job.result").isEmpty }
        #expect(second.frames("hello").first?["activeJobIds"] as? [String] == ["job-1"])
        second.deliver(["type": "job.result.ack", "jobId": "job-1"])
        await until { await client.pendingResults == 0 }
        #expect(await client.pendingResults == 0)
        await client.stop()
    }

    @Test func aFailureAndACancelAreReported() async throws {
        let sockets = Sockets()
        let page = FakePage()
        let client = make(sockets, page: page)
        await client.start()
        await until { sockets.count == 1 }
        let socket = try #require(sockets.first)
        dispatch(socket, id: "job-f")
        await until { page.started.withLock { $0 }.contains("job-f") }
        page.finish("job-f", error: "Sürüm oluşmadı: “Kare 2” gizli.")
        await until { !socket.frames("job.result").isEmpty }
        #expect(socket.frames("job.result").first?["status"] as? String == "failed")
        #expect(socket.frames("job.result").first?["error"] as? String == "Sürüm oluşmadı: “Kare 2” gizli.")
        dispatch(socket, id: "job-c")
        await until { page.started.withLock { $0 }.contains("job-c") }
        socket.deliver(["type": "job.cancel", "jobId": "job-c"])
        // (Unacknowledged results are sent again with each heartbeat: look for this job's.)
        let cancelled = { socket.frames("job.result").first { $0["jobId"] as? String == "job-c" } }
        await until { cancelled() != nil }
        #expect(cancelled()?["status"] as? String == "cancelled")
        #expect(page.cancelled.withLock { $0 } == ["job-c"])
        await client.stop()
    }

    @Test func leavingTheForegroundHandsARunningJobBack() async throws {
        let sockets = Sockets()
        let page = FakePage()
        let client = make(sockets, page: page)
        await client.start()
        await until { sockets.count == 1 }
        let socket = try #require(sockets.first)
        dispatch(socket, id: "job-bg", attempt: 2)
        await until { page.started.withLock { $0 }.contains("job-bg") }
        #expect(await client.finishRunning(timeout: .milliseconds(50)) == false)
        await client.stop(reason: "app background")
        let release = try #require(socket.frames("job.release").first)
        #expect(release["jobId"] as? String == "job-bg")
        #expect(release["reason"] as? String == "app background")
        #expect(release["attempt"] as? Int == 2)
        // Handed back: no result of its own (the hub runs it again).
        try await Task.sleep(for: .milliseconds(50))
        #expect(socket.frames("job.result").isEmpty)
        #expect(await client.state == .stopped)
        #expect(await client.runningJob == nil)
    }
}
