import Foundation
import Observation

/// Where the login page of a connect flow opens (the app: `ASWebAuthenticationSession` with the
/// callback scheme `studio`; tests: a stand-in). `onEnd` runs once when the page ends by itself:
/// with the URL it came back to the app with (`studio://oauth-done?flow=…&status=…`), or nil when
/// the person closed it — never after `close()`.
@MainActor
public protocol OAuthBrowser: AnyObject {
    func open(_ url: URL, onEnd: @escaping @MainActor (URL?) -> Void)
    func close()
}

/// Ayarlar → Hesaplar → "Bağla" in cloud mode (the owner): the login runs in the browser and
/// comes back to the cloud API, which holds every token (contract social-account.ts, "Cloud
/// connect flow"). The flow is started on the API with `returnTo: .app` (step-up: the password
/// prompt comes from the client's session hooks) and its login page opens. When the redirect is
/// done the API sends the browser on to `studio://oauth-done?flow=…&status=…`: the page closes by
/// itself, and — only when that id is the flow this app started — the flow is read once and
/// settles. Looking at the flow every few seconds stays as the fallback, ONLY while the page is
/// open: nothing polls once it closes. Meta then lists the Pages to pick; LinkedIn is connected at
/// the redirect. Closing the page early, "Vazgeç", a failure or the 5 minute limit cancel the
/// flow on the API (it wipes what it held).
@MainActor
@Observable
public final class SocialConnectFlow {
    public struct MetaPick: Sendable, Hashable {
        public var flowId: EntityID
        public var brandId: EntityID
        public var pages: [MetaDiscoveredPage]
        public var missingScopes: [String]
        public var longLived: Bool
        /// Pre-ticked: publishable Pages already connected to the brand (or the only Page).
        public var initial: [MetaPageSelection]
    }

    public enum Phase: Sendable, Hashable {
        case idle
        /// The flow is being started on the API.
        case starting(OAuthPlatform)
        /// The login page is open; the flow is followed.
        case waiting(OAuthPlatform)
        /// Meta: the Pages wait for the owner's pick.
        case picking(MetaPick)
        /// The pick is being connected.
        case connecting
        case finished(String)
        case failed(String)

        public var isBusy: Bool {
            switch self {
            case .starting, .waiting, .picking, .connecting: true
            case .idle, .finished, .failed: false
            }
        }
    }

    public private(set) var phase: Phase = .idle

    @ObservationIgnored private let service: any StudioDataService
    @ObservationIgnored private let browser: any OAuthBrowser
    @ObservationIgnored private let pollInterval: Duration
    @ObservationIgnored private let followFor: Duration
    @ObservationIgnored private var flowId: EntityID?
    @ObservationIgnored private var followTask: Task<Void, Never>?
    /// Accounts of the brand when the flow started (for the pre-ticked Pages).
    @ObservationIgnored private var existing: [SocialAccount] = []

    /// LinkedIn member tokens last this long (`LINKEDIN_TOKEN_DAYS`).
    public static let linkedInTokenDays = 60

    public init(service: any StudioDataService, browser: any OAuthBrowser, pollInterval: Duration = .seconds(2), followFor: Duration = .seconds(300)) {
        self.service = service
        self.browser = browser
        self.pollInterval = pollInterval
        self.followFor = followFor
    }

    /// The API refused to start because the App / Client Secret is needed (it has none of its
    /// own for this App ID): ask for it and start again.
    public static func needsSecret(_ error: any Error) -> Bool {
        guard case .server(400, .validationError, _, let issues) = error as? StudioAPIError else { return false }
        return issues.contains { $0.path == "clientSecret" }
    }

    /// Start the flow on the API and open its login page. Throws the API's refusal for the
    /// caller to show (`needsSecret`: ask for the secret); the phase goes back to idle then.
    /// `beforeOpening` runs once the API accepted, just before the page opens (the form that
    /// asked for the IDs closes there).
    public func start(_ input: OAuthFlowStart, beforeOpening: (@MainActor () async -> Void)? = nil) async throws {
        guard !phase.isBusy else { return }
        // The redirect comes back to this app (the login page then closes by itself).
        var input = input
        if input.returnTo == nil { input.returnTo = .app }
        phase = .starting(input.platform)
        let started: OAuthFlowStarted
        do {
            started = try await service.startOAuthFlow(input)
        } catch {
            phase = .idle
            throw error
        }
        existing = input.platform == .meta ? ((try? await service.socialAccounts(brandId: input.brandId)) ?? []) : []
        await beforeOpening?()
        guard case .starting = phase else {
            // Cancelled meanwhile.
            forget(started.flow.id)
            return
        }
        flowId = started.flow.id
        phase = .waiting(input.platform)
        browser.open(started.authorizeUrl) { [weak self] back in self?.browserEnded(back) }
        followTask = Task { [weak self] in await self?.follow(started.flow) }
    }

    /// Follow the flow while the login page is open (the fallback: the page normally comes back
    /// to the app by itself, `browserEnded`).
    private func follow(_ first: OAuthFlow) async {
        var flow = first
        var misses = 0
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: followFor)
        while flow.status.isFollowing {
            if clock.now >= deadline {
                end(failure: "Tarayıcıdaki giriş 5 dakika içinde tamamlanmadı.")
                return
            }
            do { try await Task.sleep(for: pollInterval) } catch { return }
            do {
                let latest = try await service.oauthFlow(first.id)
                guard !Task.isCancelled else { return }
                flow = latest
                misses = 0
            } catch {
                guard !Task.isCancelled else { return }
                // A dropped request or two does not end the login; a lasting failure does.
                misses += 1
                if misses >= 3 {
                    end(failure: Self.describe(error))
                    return
                }
            }
        }
        browser.close()
        await settle(flow)
    }

    /// The login page ended by itself. Back to the app with this flow's id: the redirect is done,
    /// the flow is read once. Anything else (the person closed it, a link of another flow): one
    /// last look at this app's own flow.
    private func browserEnded(_ back: URL?) {
        guard case .waiting = phase, let id = flowId else { return }
        if let back, let link = OAuthAppReturn(url: back), link.flowId == id {
            returned(id)
        } else {
            browserClosed()
        }
    }

    /// The redirect came back to the app for this flow: stop following and read it once (a
    /// dropped request is tried again a couple of times, the page stays closed).
    private func returned(_ id: EntityID) {
        followTask?.cancel()
        followTask = Task { [weak self] in
            guard let self else { return }
            var latest: OAuthFlow?
            for attempt in 0..<3 {
                if attempt > 0 { do { try await Task.sleep(for: self.pollInterval) } catch { return } }
                if let flow = try? await self.service.oauthFlow(id), !flow.status.isFollowing {
                    latest = flow
                    break
                }
                guard !Task.isCancelled else { return }
            }
            guard !Task.isCancelled, case .waiting = self.phase, self.flowId == id else { return }
            if let latest {
                await self.settle(latest)
            } else {
                self.end(failure: "Giriş tamamlanamadı; yeniden dene.")
            }
        }
    }

    /// The person closed the login page: one last look (the redirect may just have come), else
    /// the flow is given up.
    private func browserClosed() {
        guard case .waiting = phase, let id = flowId else { return }
        followTask?.cancel()
        followTask = Task { [weak self] in
            guard let self else { return }
            let latest = try? await self.service.oauthFlow(id)
            guard !Task.isCancelled, case .waiting = self.phase else { return }
            if let latest, !latest.status.isFollowing {
                await self.settle(latest)
            } else {
                self.forget(id)
                self.phase = .idle
            }
        }
    }

    /// The flow left `pending` / `exchanging`.
    private func settle(_ flow: OAuthFlow) async {
        switch (flow.platform, flow.status) {
        case (.meta, .ready):
            guard !flow.pages.isEmpty else {
                forget(flow.id)
                phase = .failed("Bu Facebook hesabının yönettiği bir Sayfa bulunamadı. Instagram hesabı bir Sayfaya bağlı olmalı ve girişte Sayfalara izin verilmeli.")
                return
            }
            phase = .picking(MetaPick(
                flowId: flow.id, brandId: flow.brandId, pages: flow.pages, missingScopes: flow.missingScopes,
                longLived: flow.longLived, initial: Self.initialSelections(flow.pages, existing: existing)))
        case (_, .connected):
            flowId = nil
            phase = .finished(Self.connectedMessage(flow))
        case (_, .cancelled):
            flowId = nil
            phase = .idle
        case (_, .expired):
            flowId = nil
            phase = .failed("Giriş süresi doldu; yeniden dene.")
        default:
            flowId = nil
            phase = .failed(flow.error ?? "Giriş tamamlanamadı; yeniden dene.")
        }
    }

    /// Meta: connect the picked Pages / Instagram accounts. A failure ends the flow, as on the Mac
    /// (the owner logs in again).
    public func confirm(_ selections: [MetaPageSelection]) async {
        guard case .picking(let pick) = phase else { return }
        let picked = selections.filter { $0.facebook || $0.instagram }.sorted { $0.pageId < $1.pageId }
        guard !picked.isEmpty else { return }
        phase = .connecting
        do {
            let flow = try await service.confirmOAuthFlow(pick.flowId, selections: picked)
            flowId = nil
            phase = .finished(Self.connectedMessage(flow))
        } catch {
            forget(pick.flowId)
            phase = .failed(Self.describe(error))
        }
    }

    /// "Vazgeç": close the page, stop following and drop the flow on the API.
    public func cancel() {
        followTask?.cancel()
        followTask = nil
        browser.close()
        if let flowId { forget(flowId) }
        phase = .idle
    }

    /// The result was shown: back to idle.
    public func acknowledge() {
        switch phase {
        case .finished, .failed: phase = .idle
        default: break
        }
    }

    private func end(failure: String) {
        browser.close()
        if let flowId { forget(flowId) }
        phase = .failed(failure)
    }

    /// Tell the API to drop the flow; never fails.
    private func forget(_ id: EntityID) {
        if flowId == id { flowId = nil }
        let service = service
        Task { _ = try? await service.cancelOAuthFlow(id) }
    }

    // MARK: Texts

    static func describe(_ error: any Error) -> String {
        (error as? StudioAPIError)?.errorDescription ?? error.localizedDescription
    }

    /// "Bağlandı: Instagram · @mtm, Facebook · MTM." / the LinkedIn line with its token life.
    public static func connectedMessage(_ flow: OAuthFlow) -> String {
        if flow.platform == .linkedin, let account = flow.connectedAccounts.first {
            return "LinkedIn bağlandı: \(account.handle). Anahtar \(linkedInTokenDays) gün geçerli; bitmeden hatırlatılır."
        }
        let names = flow.connectedAccounts.map { "\($0.platform.displayName) · \($0.handle)" }
        return names.isEmpty ? "Bağlandı." : "Bağlandı: \(names.joined(separator: ", "))."
    }

    /// As on the Mac: publishable Pages only; a Page (or its Instagram account) already connected
    /// to the brand stays ticked, and with a single Page both are.
    public static func initialSelections(_ pages: [MetaDiscoveredPage], existing: [SocialAccount]) -> [MetaPageSelection] {
        let connected = Set(existing.compactMap(\.externalId))
        let single = pages.count == 1
        return pages.filter(\.canPublish).map { page in
            MetaPageSelection(
                pageId: page.pageId,
                facebook: connected.contains(page.pageId) || single,
                instagram: page.instagram.map { connected.contains($0.igUserId) || single } ?? false)
        }
    }
}
