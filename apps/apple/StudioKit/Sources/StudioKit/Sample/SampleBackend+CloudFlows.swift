import Foundation

/// Plan → takvim, the cloud's account connect flow and the music library in memory, as the API
/// answers them (apps/api/src/routes/schedules.ts, oauth-flows.ts, music.ts).
extension SampleBackend {
    private static let istanbul = TimeZone(identifier: "Europe/Istanbul") ?? .current

    // MARK: Plan → calendar

    public func schedulePlan(_ planId: EntityID, _ input: PlanScheduleInput) async throws -> PlanScheduleResult {
        cloudFlowLog.append("schedule-\(planId)\(input.dryRun ? "-dry" : "")")
        guard let plan = data.plans.first(where: { $0.id == planId }) else {
            throw StudioAPIError.server(status: 404, code: .notFound, message: "plan \(planId) not found", issues: [])
        }
        guard plan.status == .accepted else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Yalnızca onaylanmış bir plan zamanlanabilir.", issues: [])
        }
        let brandAccounts = data.accounts.filter { $0.brandId == plan.brandId && $0.status == .connected }
        let chosen = input.socialAccountIds.map { ids in brandAccounts.filter { ids.contains($0.id) } } ?? brandAccounts
        let today = CalendarDay(data.now, in: Self.istanbul)
        var counts = PlanScheduleResult.Counts()
        var entries: [PlanScheduleEntry] = []
        var hoursTaken: [CalendarDay: Int] = [:]
        for item in plan.items where item.status == .accepted && (input.itemIds?.contains(item.id) ?? true) {
            var entry = PlanScheduleEntry(itemId: item.id, contentId: item.contentId, title: item.title, date: item.date)
            let content = item.contentId.flatMap { id in data.contents.first { $0.id == id && $0.deletedAt == nil } }
            let skip: PlanScheduleSkipReason? = {
                guard let content else { return .noContent }
                if content.status == .published || content.status == .publishing { return .published }
                guard content.status == .approved || content.status == .scheduled, let approval = content.approval,
                      approval.contentHash == content.currentVersion?.contentHash else { return .notApproved }
                guard let date = item.date else { return .noDate }
                if date < today { return .past }
                if !chosen.contains(where: { item.platforms.contains($0.platform) }) { return .noAccount }
                return nil
            }()
            if let skip {
                entry.skipped = skip
                entry.note = skip.label
                if skip == .notApproved { counts.notApproved += 1 } else { counts.skipped += 1 }
                entries.append(entry)
                continue
            }
            guard let content, let date = item.date, let approval = content.approval else { continue }
            // The brand's best hour (19:00 in the sample), posts of one day two hours apart.
            let hour = 19 - 2 * hoursTaken[date, default: 0]
            hoursTaken[date, default: 0] += 1
            let at = date.date(in: Self.istanbul).addingTimeInterval(TimeInterval(hour * 3600))
            entry.scheduledAt = at
            for account in chosen where item.platforms.contains(account.platform) {
                if let existing = data.schedules.first(where: { $0.contentId == content.id && $0.socialAccountId == account.id && $0.status == .pending }) {
                    entry.targets.append(PlanScheduleTarget(socialAccountId: account.id, platform: account.platform, handle: account.handle, status: .already, scheduleId: existing.id))
                    continue
                }
                var target = PlanScheduleTarget(socialAccountId: account.id, platform: account.platform, handle: account.handle, status: .ready)
                if !input.dryRun {
                    let schedule = Schedule(
                        id: nextId("sch"), contentId: content.id, brandId: content.brandId, platform: account.platform, socialAccountId: account.id,
                        versionId: approval.versionId, contentHash: approval.contentHash, scheduledAt: at, status: .pending,
                        createdAt: now, updatedAt: now)
                    data.schedules.append(schedule)
                    target.status = .scheduled
                    target.scheduleId = schedule.id
                }
                entry.targets.append(target)
            }
            let fresh = entry.targets.filter { $0.status == .ready || $0.status == .scheduled }.count
            if fresh == 0 {
                entry.scheduledAt = nil
                entry.skipped = .alreadyScheduled
                entry.note = PlanScheduleSkipReason.alreadyScheduled.label
                counts.skipped += 1
            } else {
                counts.posts += 1
                counts.schedules += fresh
                if !input.dryRun, let index = data.contents.firstIndex(where: { $0.id == content.id }) {
                    data.contents[index].status = .scheduled
                    data.contents[index].updatedAt = now
                }
            }
            entries.append(entry)
        }
        return PlanScheduleResult(
            planId: planId, dryRun: input.dryRun, basis: .general,
            basisNote: "Markanın yeterli geçmişi yok; Türkiye için genel iyi saatler kullanıldı.",
            entries: entries, counts: counts)
    }

    // MARK: Account connect flow

    public func oauthAppConfig() async throws -> OAuthAppConfig {
        cloudFlowLog.append("config")
        return oauthConfig
    }

    /// Tests: the cloud's app settings as another setup has them.
    public func setOAuthConfig(_ config: OAuthAppConfig) {
        oauthConfig = config
    }

    public func startOAuthFlow(_ input: OAuthFlowStart) async throws -> OAuthFlowStarted {
        cloudFlowLog.append("start-\(input.platform.rawValue)")
        lastOAuthStart = input
        guard data.brands.contains(where: { $0.id == input.brandId }) else {
            throw StudioAPIError.server(status: 404, code: .notFound, message: "brand not found", issues: [])
        }
        // As the API: without its own secret for this very ID, the app must send one.
        guard input.clientSecret != nil || oauthConfig.hasSecret(for: input.platform, clientId: input.clientId) else {
            let message = input.platform == .meta
                ? "Bulutta Facebook girişi için Meta uygulamasının App Secret değeri gerekir."
                : "LinkedIn girişi için uygulamanın Client Secret değeri gerekir."
            throw StudioAPIError.server(status: 400, code: .validationError, message: message,
                                        issues: [APIErrorBody.Issue(path: "clientSecret", message: "required for the code exchange")])
        }
        // Only the latest login of the owner can finish.
        for (id, flow) in oauthFlows where !flow.status.isFinished {
            oauthFlows[id]?.status = .cancelled
        }
        let flow = OAuthFlow(id: nextId("oauth"), platform: input.platform, brandId: input.brandId, status: .pending, expiresAt: now.addingTimeInterval(30 * 60))
        oauthFlows[flow.id] = flow
        let path = input.platform == .linkedin ? "https://www.linkedin.com/oauth/v2/authorization" : "https://www.facebook.com/v21.0/dialog/oauth"
        return OAuthFlowStarted(
            flow: flow, authorizeUrl: URL(string: "\(path)?client_id=\(input.clientId)&state=sample")!,
            redirectUri: "https://studio-api.example.com/api/oauth/\(input.platform.rawValue)/callback")
    }

    /// The next `looks` looks at a flow answer `pending` (the person is still on the login page).
    public func holdOAuthRedirect(looks: Int) {
        oauthPendingLooks = looks
    }

    /// The sample login finishes at the first look: Meta lists two Pages, LinkedIn connects.
    public func oauthFlow(_ id: EntityID) async throws -> OAuthFlow {
        cloudFlowLog.append("follow-\(id)")
        guard var flow = oauthFlows[id] else {
            throw StudioAPIError.server(status: 404, code: .notFound, message: "connect flow \(id) not found", issues: [])
        }
        if flow.status == .pending, oauthPendingLooks > 0 {
            oauthPendingLooks -= 1
            return flow
        }
        if flow.status == .pending {
            switch flow.platform {
            case .meta:
                flow.status = .ready
                flow.longLived = true
                flow.pages = [
                    MetaDiscoveredPage(pageId: "1022", pageName: "MTM Agro", canPublish: true, instagram: .init(igUserId: "1784", username: "mtmagro")),
                    MetaDiscoveredPage(pageId: "2044", pageName: "MTM Bayi", canPublish: true),
                    MetaDiscoveredPage(pageId: "3055", pageName: "Eski Sayfa", canPublish: false),
                ]
            case .linkedin, .unknown:
                let account = connectSampleAccount(brandId: flow.brandId, platform: .linkedin, handle: "MTM Agro", externalId: "urn:li:person:sample")
                flow.status = .connected
                flow.connectedAccounts = [account]
            }
            oauthFlows[id] = flow
        }
        return flow
    }

    public func confirmOAuthFlow(_ id: EntityID, selections: [MetaPageSelection]) async throws -> OAuthFlow {
        cloudFlowLog.append("confirm-\(id)")
        guard var flow = oauthFlows[id] else {
            throw StudioAPIError.server(status: 404, code: .notFound, message: "connect flow \(id) not found", issues: [])
        }
        guard flow.platform == .meta, flow.status == .ready else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Bu bağlantı Sayfa seçimi beklemiyor.", issues: [])
        }
        var connected: [SocialAccount] = []
        for selection in selections {
            guard let page = flow.pages.first(where: { $0.pageId == selection.pageId }), page.canPublish else { continue }
            if selection.facebook {
                connected.append(connectSampleAccount(brandId: flow.brandId, platform: .facebook, handle: page.pageName, externalId: page.pageId))
            }
            if selection.instagram, let ig = page.instagram {
                connected.append(connectSampleAccount(brandId: flow.brandId, platform: .instagram, handle: ig.username, externalId: ig.igUserId))
            }
        }
        guard !connected.isEmpty else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Seçilen hesaplar bağlanamadı: başka bir markaya bağlı ya da Sayfada yayın yetkiniz yok.", issues: [])
        }
        flow.status = .connected
        flow.connectedAccounts = connected
        flow.pages = []
        oauthFlows[id] = flow
        return flow
    }

    public func cancelOAuthFlow(_ id: EntityID) async throws -> OAuthFlow {
        cloudFlowLog.append("cancel-\(id)")
        guard var flow = oauthFlows[id] else {
            throw StudioAPIError.server(status: 404, code: .notFound, message: "connect flow \(id) not found", issues: [])
        }
        if !flow.status.isFinished {
            flow.status = .cancelled
            flow.pages = []
            oauthFlows[id] = flow
        }
        return flow
    }

    /// The brand's account for `externalId`, connected again (or a new one).
    private func connectSampleAccount(brandId: EntityID, platform: Platform, handle: String, externalId: String) -> SocialAccount {
        let expires = now.addingTimeInterval(60 * 86_400)
        if let index = data.accounts.firstIndex(where: { $0.brandId == brandId && $0.platform == platform && ($0.externalId == externalId || $0.externalId == nil) }) {
            data.accounts[index].externalId = externalId
            data.accounts[index].handle = handle
            data.accounts[index].status = .connected
            data.accounts[index].hasToken = true
            data.accounts[index].tokenExpiresAt = expires
            data.accounts[index].tokenHealth = .valid
            data.accounts[index].updatedAt = now
            return data.accounts[index]
        }
        let account = SocialAccount(
            id: nextId("sa"), brandId: brandId, platform: platform, handle: handle, externalId: externalId, status: .connected,
            createdAt: now, updatedAt: now, hasToken: true, tokenExpiresAt: expires, tokenHealth: .valid)
        data.accounts.append(account)
        return account
    }

    // MARK: Music library

    public func musicTracks(brandId: EntityID) async throws -> MusicTrackList {
        let created = data.now.addingTimeInterval(-7 * 86_400)
        func track(_ id: String, _ brand: EntityID?, _ title: String, moods: [String], tempo: MusicTempo, bpm: Double, seconds: Int) -> MusicTrack {
            MusicTrack(
                id: id, brandId: brand, assetId: "asset-\(id)", assetBrandId: brand ?? brandId, title: title, moods: moods, tempo: tempo,
                bpm: bpm, durationMs: seconds * 1000, license: "Örnek parça", origin: .upload, mimeType: "audio/mpeg", bytes: 1_200_000,
                sha256: String(repeating: "c", count: 64), originalFilename: "\(id).mp3", canManage: true, createdAt: created, updatedAt: created)
        }
        return MusicTrackList(items: [
            track("mt-sabah", brandId, "Tarlada sabah", moods: ["sıcak", "akustik"], tempo: .medium, bpm: 104, seconds: 125),
            track("mt-hasat", brandId, "Hasat", moods: ["enerjik"], tempo: .fast, bpm: 124, seconds: 92),
            track("mt-genel", nil, "Sakin gitar", moods: ["sakin"], tempo: .slow, bpm: 84, seconds: 140),
        ], generationEnabled: false, canManageGlobal: true)
    }
}
