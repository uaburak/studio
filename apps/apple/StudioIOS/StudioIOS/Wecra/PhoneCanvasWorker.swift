import StudioKit
import UIKit

/// The phone as a canvas worker (Aşama 4): while the app is in the foreground, signed in to the
/// cloud as the owner or an Admin, and the build carries Wecra, the phone connects to the hub
/// (`GET /api/hub/canvas`, CanvasWorkerClient) and runs the canvas jobs the hub gives it — only
/// while no Mac canvas runner is connected ("Mac first", the hub's rule) — in a hidden Wecra page
/// (WecraWeb jobs.ts: the Mac's own canvas runner code).
///
/// Leaving the foreground: the running job gets the few seconds iOS gives (a background task) to
/// finish; when it can't, it is handed back (`job.release`) and the hub queues it again at once —
/// nothing is half saved (a version is only created at the job's very end). The canvas editor
/// pauses it (one Wecra engine at a time on the phone). Ayarlar → Hakkında turns it off.
@MainActor
final class PhoneCanvasWorker {
    static let shared = PhoneCanvasWorker()
    static let enabledKey = "studio.wecra.canvasWorker"
    /// How long a job may still run after the app left the foreground before it is handed back.
    static let backgroundGrace: Duration = .seconds(20)
    /// The hidden page goes this long after the last job (its engine holds memory).
    static let idleTeardown: Duration = .seconds(120)

    private(set) var client: CanvasWorkerClient?
    private(set) var state: CanvasWorkerClient.State = .stopped
    private weak var app: IOSAppModel?
    private var host: WecraWebHost?
    private var progress: [String: @Sendable (Double, String?) -> Void] = [:]
    private var editorOpen = false
    private var idleTask: Task<Void, Never>?
    private var background: UIBackgroundTaskIdentifier = .invalid

    var isEnabled: Bool {
        get { UserDefaults.standard.object(forKey: Self.enabledKey) as? Bool ?? true }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.enabledKey)
            if let app { appActive(app) }
        }
    }

    /// Whether this phone may be a canvas worker now (see the top).
    func mayRun(_ app: IOSAppModel) -> Bool {
        WecraWebHost.isAvailable && isEnabled && !editorOpen && app.isCloud && !app.isSample
            && !app.surface.isClient && app.settings.accountSession != nil
            && UIApplication.shared.applicationState != .background
    }

    /// The app is in the foreground (again), or the account changed: connect or stay off.
    func appActive(_ app: IOSAppModel) {
        self.app = app
        if mayRun(app) {
            start(app)
        } else if let client {
            Task { await stop(client, reason: "not eligible") }
        }
    }

    /// The app leaves the foreground (see the top).
    func appBackground() {
        guard let client else { return }
        background = UIApplication.shared.beginBackgroundTask(withName: "Wecra tuval işi") { [weak self] in
            Task { @MainActor in await self?.stop(client, reason: "app background") }
        }
        Task {
            _ = await client.finishRunning(timeout: Self.backgroundGrace)
            await stop(client, reason: "app background")
        }
    }

    /// The canvas editor opens: the running job finishes, then the worker stops until it closes.
    func editorWillOpen() {
        editorOpen = true
        guard let client else { return }
        Task {
            _ = await client.finishRunning(timeout: .seconds(60))
            await stop(client, reason: "editor open")
        }
    }

    func editorDidClose() {
        editorOpen = false
        if let app { appActive(app) }
    }

    private func start(_ app: IOSAppModel) {
        guard client == nil else { return }
        let api = app.client
        let id = UIDevice.current.identifierForVendor?.uuidString.prefix(8).lowercased() ?? "phone"
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let client = CanvasWorkerClient(
            workerId: "iphone-\(id)",
            version: "ios-\(version)+wecra-\(WecraWebHost.builtVersion ?? "?")",
            connect: { try await api.canvasWorkerSocket() },
            run: { [weak self] job, progress in
                guard let self else { throw WecraWebHost.HostError.unavailable }
                return try await self.run(job, progress: progress)
            },
            cancel: { [weak self] id in await self?.cancel(id) }
        )
        self.client = client
        Task {
            await client.observe { state in Task { @MainActor in PhoneCanvasWorker.shared.state = state } }
            await client.start()
        }
    }

    /// Stops `which` (only: a newer client started meanwhile keeps running).
    private func stop(_ which: CanvasWorkerClient, reason: String) async {
        if client === which { client = nil }
        await which.stop(reason: reason)
        if client == nil { tearDownHost() }
        if background != .invalid {
            UIApplication.shared.endBackgroundTask(background)
            background = .invalid
        }
    }

    // MARK: The hidden page

    private func page() async throws -> WecraWebHost {
        if let host { return host }
        guard let app else { throw WecraWebHost.HostError.unavailable }
        let host = try WecraWebHost(client: app.client)
        host.onEvent = { [weak self] type, payload in
            guard type == "job.progress", let id = payload["jobId"] as? String else { return }
            self?.progress[id]?(payload["value"] as? Double ?? 0, payload["message"] as? String)
        }
        if let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first {
            host.attachHidden(to: window)
        }
        self.host = host
        try await host.load()
        return host
    }

    private func tearDownHost() {
        idleTask?.cancel()
        idleTask = nil
        host?.tearDown()
        host = nil
    }

    /// One job in the page: its output (JSON), or its error.
    private func run(_ job: Data, progress: @escaping @Sendable (Double, String?) -> Void) async throws -> Data {
        idleTask?.cancel()
        let object = try JSONSerialization.jsonObject(with: job)
        let id = (object as? [String: Any])?["id"] as? String ?? ""
        self.progress[id] = progress
        defer {
            self.progress[id] = nil
            scheduleTeardown()
        }
        let host = try await page()
        let answer = try await host.call("job.run", ["job": object]) as? [String: Any]
        guard answer?["ok"] as? Bool == true else {
            throw WecraWebHost.HostError.call(answer?["error"] as? String ?? "Tuval işi yapılamadı.")
        }
        let output = answer?["output"] ?? [String: Any]()
        return try JSONSerialization.data(withJSONObject: output)
    }

    private func cancel(_ id: String) async {
        _ = try? await host?.call("job.cancel", ["jobId": id])
    }

    private func scheduleTeardown() {
        idleTask?.cancel()
        idleTask = Task { [weak self] in
            try? await Task.sleep(for: PhoneCanvasWorker.idleTeardown)
            guard !Task.isCancelled else { return }
            self?.tearDownHost()
        }
    }
}
