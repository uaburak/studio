import Foundation
import Synchronization

/// What a job feed emits: connection state changes and stream frames.
public enum JobFeedEvent: Sendable, Equatable {
    case state(LiveState)
    case message(JobStreamMessage)
}

/// Live job updates over `GET /api/jobs/stream` with automatic reconnect and
/// an HTTP polling fallback.
///
/// Every (re)connect starts with a `jobs.snapshot` that replaces local state,
/// so nothing is lost across drops. After `pollAfterFailures` consecutive
/// failed connects, the waiting time between attempts is used to poll
/// `GET /api/jobs` + `GET /api/workers/presence`; the result is emitted as a
/// synthetic snapshot and the state becomes `.polling`.
public struct JobStream: Sendable {
    public typealias Poll = @Sendable () async throws -> (jobs: [Job], presence: WorkerPresence)

    public var deps: StreamDependencies
    public var pollAfterFailures: Int
    public var pollInterval: Duration
    private let target: @Sendable () async throws -> (URL, [String: String])
    private let poll: Poll?

    /// `pollInterval` nil: `deps.jobPollInterval` (10 s against the Mac, 30 s against the cloud).
    public init(
        deps: StreamDependencies = StreamDependencies(),
        pollAfterFailures: Int = 2,
        pollInterval: Duration? = nil,
        target: @escaping @Sendable () async throws -> (URL, [String: String]),
        poll: Poll?
    ) {
        self.deps = deps
        self.pollAfterFailures = pollAfterFailures
        self.pollInterval = pollInterval ?? deps.jobPollInterval
        self.target = target
        self.poll = poll
    }

    /// Stream for `client`: every job (or one brand's jobs).
    public init(client: APIClient, brandId: EntityID? = nil, deps: StreamDependencies = StreamDependencies()) {
        self.init(
            deps: deps,
            target: {
                let url = try client.jobStreamURL(brandId: brandId)
                return (url, try await client.authHeaders())
            },
            poll: {
                async let jobs = client.jobs(brandId: brandId, limit: 50)
                async let presence = client.presence()
                return (try await jobs, try await presence)
            })
    }

    /// Runs until the consumer stops iterating.
    public func events() -> AsyncStream<JobFeedEvent> {
        AsyncStream(bufferingPolicy: .bufferingNewest(256)) { continuation in
            let task = Task {
                await run { continuation.yield($0) }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    func run(emit: @escaping @Sendable (JobFeedEvent) -> Void) async {
        let deps = self.deps
        let poll = self.poll
        let threshold = pollAfterFailures
        let interval = pollInterval
        // The last HTTP refresh: a new waiting period (another failed reconnect) does not poll
        // again sooner than `interval`. Polling ends as soon as the socket is back (the loop
        // only waits between failed connects).
        let lastPoll = Mutex<Date?>(nil)
        await SocketLoop.run(
            deps: deps,
            target: target,
            onState: { emit(.state($0)) },
            onFrame: { text in
                if let message = try? JobStreamMessage.decode(text) { emit(.message(message)) }
                return .keepReading
            },
            whileWaiting: { failures, delay in
                guard let poll, failures >= threshold else {
                    try? await deps.sleep(delay)
                    return
                }
                var remaining = delay
                repeat {
                    if Task.isCancelled { return }
                    let now = deps.now()
                    let due = lastPoll.withLock { last in last.map { now.timeIntervalSince($0) >= interval.seconds - 0.001 } ?? true }
                    if due {
                        lastPoll.withLock { $0 = now }
                        if let result = try? await poll() {
                            emit(.state(.polling))
                            emit(.message(.snapshot(jobs: result.jobs, presence: result.presence)))
                        }
                    }
                    let step = remaining < interval ? remaining : interval
                    do { try await deps.sleep(step) } catch { return }
                    remaining -= step
                } while remaining > .zero
            })
    }
}

/// Local job list state built from feed frames (snapshot replaces, updates upsert).
public struct JobBoard: Sendable, Equatable {
    /// Newest first.
    public private(set) var jobs: [Job] = []
    public private(set) var presence: WorkerPresence?
    public private(set) var state: LiveState = .connecting(attempt: 1)

    public init(jobs: [Job] = [], presence: WorkerPresence? = nil) {
        self.jobs = jobs
        self.presence = presence
    }

    public mutating func apply(_ event: JobFeedEvent) {
        switch event {
        case .state(let state):
            self.state = state
        case .message(.snapshot(let jobs, let presence)):
            self.jobs = jobs.sorted { $0.createdAt > $1.createdAt }
            self.presence = presence
        case .message(.jobUpdated(let job)):
            if let index = jobs.firstIndex(where: { $0.id == job.id }) {
                jobs[index] = job
            } else {
                jobs.insert(job, at: 0)
            }
        case .message(.presence(let presence)):
            self.presence = presence
        case .message(.pong), .message(.unknown), .message(.approvalUpdated), .message(.studioChanged):
            break
        }
    }

    public var active: [Job] { jobs.filter { $0.status.isActive } }
    public func finished(since: Date) -> [Job] {
        jobs.filter { $0.status.isTerminal && ($0.finishedAt ?? $0.updatedAt) >= since }
    }

    /// What a snapshot changed against the list before it, oldest first: jobs whose status moved,
    /// and jobs not seen before that are newer than the oldest job the list held (an older job
    /// coming into view is not news). Snapshots arrive after a reconnect and, while the socket
    /// is down, every poll; each changed job is handled like a `jobs.updated` frame. An empty
    /// earlier list (the first snapshot) changes nothing: it is the baseline.
    public static func changes(from previous: [Job], to snapshot: [Job]) -> [Job] {
        guard let oldest = previous.map(\.createdAt).min() else { return [] }
        let before = Dictionary(previous.map { ($0.id, $0.status) }, uniquingKeysWith: { first, _ in first })
        return snapshot
            .filter { job in
                if let status = before[job.id] { return status != job.status }
                return job.createdAt >= oldest
            }
            .sorted { $0.createdAt < $1.createdAt }
    }
}
