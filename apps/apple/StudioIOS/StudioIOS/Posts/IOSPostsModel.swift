import Foundation
import Observation
import os
import StudioKit
import UIKit

/// The posts screen: one brand's month of posts (same board and filters as the Mac).
@MainActor
@Observable
final class IOSPostsModel {
    weak var app: IOSAppModel?
    var month = MonthKey(Date())
    var filter: PostListFilter = .all
    private(set) var board = PostBoard(cards: [])
    private(set) var loadedBrandId: EntityID?
    private(set) var isLoading = false
    private(set) var hasLoaded = false
    private(set) var isApproving = false
    /// Slot uploads started from the grid, by content id (0...1).
    private(set) var slotUploads: [EntityID: Double] = [:]
    var error: String?
    /// Posts whose current version could not be read (network or decoding): the grid says so
    /// instead of a silent placeholder, and the next load tries again.
    private(set) var versionFailures: Set<EntityID> = []
    @ObservationIgnored private var versions: [EntityID: ContentVersion] = [:]
    @ObservationIgnored private var jobs: [Job] = []
    @ObservationIgnored private var plans: [Plan] = []
    @ObservationIgnored private var schedules: [Schedule] = []
    @ObservationIgnored private var loadGeneration = 0
    /// Open post screens, so board changes reach them.
    @ObservationIgnored private var sessions: [EntityID: WeakSession] = [:]

    private struct WeakSession { weak var session: PostEditSession? }

    var brandId: EntityID? { app?.currentBrandId }

    func reset() {
        board = PostBoard(cards: [])
        versions = [:]
        jobs = []
        plans = []
        schedules = []
        loadedBrandId = nil
        hasLoaded = false
        error = nil
        versionFailures = []
    }

    /// The brand's last posts from disk (lists and versions the phone kept), before any request:
    /// the grid opens at once, also offline. The server's changes follow with `load()`.
    func fillFromDisk() async {
        if let client = app?.clientModel {
            guard let brandId, board.cards.isEmpty || loadedBrandId != brandId,
                  let cards = await client.gallery.cachedCards(brandId: brandId), !cards.isEmpty, brandId == self.brandId else { return }
            adoptGallery(cards, brandId: brandId)
            return
        }
        guard let sync = app?.localSync, let brandId, board.cards.isEmpty || loadedBrandId != brandId else { return }
        guard let contents = await sync.cached(SyncSpecs.contents(brandId: brandId)), !contents.isEmpty else { return }
        plans = await sync.cached(SyncSpecs.plans(brandId: brandId)) ?? []
        schedules = await sync.cached(SyncSpecs.schedules(brandId: brandId)) ?? []
        for content in contents {
            if let ref = content.currentVersion, let kept = await sync.cachedVersion(for: ref) { versions[content.id] = kept }
        }
        guard brandId == self.brandId, board.cards.isEmpty || loadedBrandId != brandId else { return }
        rebuild(contents: contents)
        loadedBrandId = brandId
        let months = board.months()
        if !months.contains(month), let nearest = months.min(by: { abs($0.distance(to: month)) < abs($1.distance(to: month)) }) {
            month = nearest
        }
    }

    /// Pull to refresh: every kept list is asked for in full this once (reconciles what a delta
    /// cannot tell), then the usual load.
    func refreshFully() async {
        if let client = app?.clientModel {
            await client.refreshContents(force: true)
            await load()
            return
        }
        await app?.dataService.requestFullRefresh()
        await load()
    }

    // MARK: The customer's posts (the same board, `ClientPostGallery`)

    /// What the profile's pages may do with these cards (no edits, deletes or schedules for a
    /// customer: "Onayla", "Revize iste" and notes instead).
    var permissions: PostGalleryPermissions {
        guard let app, app.clientModel == nil else { return .client }
        // The owner, Admins; on the "Mac kapalı" surface without production.
        return .for(app.surface)
    }

    /// The customer's posts of the brand as cards: the list the customer model keeps (disk
    /// first, the server when stale), with the slides of carousels and Reels.
    private func loadClient(_ client: IOSClientModel, brandId: EntityID) async {
        loadGeneration += 1
        let generation = loadGeneration
        if loadedBrandId != brandId { hasLoaded = false }
        isLoading = true
        defer { if generation == loadGeneration { isLoading = false } }
        await client.refreshContents(force: false)
        let summaries = client.contentsByBrand[brandId] ?? []
        let cards = await client.gallery.cards(for: summaries)
        guard generation == loadGeneration, brandId == self.brandId else { return }
        adoptGallery(cards, brandId: brandId)
        error = board.cards.isEmpty ? client.refreshError : nil
        hasLoaded = true
    }

    private func adoptGallery(_ cards: [PostCard], brandId: EntityID) {
        board = PostBoard(cards: cards)
        board.sort()
        for card in board.cards { sessions[card.id]?.session?.replaceCard(card) }
        loadedBrandId = brandId
        applyFocus()
    }

    /// An action's answer (an approval, a revision request): the card changes at once.
    func clientContentChanged(_ content: ClientContent) {
        guard content.brandId == loadedBrandId else { return }
        let card = ClientPostMapping.card(content.summary, detail: content)
        var cards = board.cards
        if let index = cards.firstIndex(where: { $0.id == card.id }) { cards[index] = card } else { cards.append(card) }
        board = PostBoard(cards: cards)
        board.sort()
    }

    /// `full`: the post list is read whole (the `client-shares` notice: a withdrawn share's row
    /// is deleted on the server, which a delta cannot tell).
    func load(full: Bool = false) async {
        guard let app, let brandId else { return }
        if let client = app.clientModel {
            await loadClient(client, brandId: brandId)
            return
        }
        loadGeneration += 1
        let generation = loadGeneration
        if loadedBrandId != brandId { hasLoaded = false }
        isLoading = true
        defer { if generation == loadGeneration { isLoading = false } }
        let service = app.dataService
        do {
            async let contents = full ? service.contentsFully(brandId: brandId) : service.contents(brandId: brandId)
            async let plans = service.plans(brandId: brandId)
            async let schedules = service.schedules(brandId: brandId)
            async let jobs = service.jobs(brandId: brandId)
            let loaded = try await contents
            let loadedPlans = (try? await plans) ?? []
            let loadedSchedules = (try? await schedules) ?? []
            let loadedJobs = (try? await jobs) ?? []
            guard generation == loadGeneration, brandId == self.brandId else { return }
            self.plans = loadedPlans
            self.schedules = loadedSchedules
            self.jobs = loadedJobs
            await loadVersions(for: loaded)
            guard generation == loadGeneration else { return }
            rebuild(contents: loaded)
            if loadedBrandId != brandId {
                loadedBrandId = brandId
                let months = board.months()
                if !months.contains(month), let nearest = months.min(by: { abs($0.distance(to: month)) < abs($1.distance(to: month)) }) {
                    month = nearest
                }
            }
            applyFocus()
            error = nil
        } catch {
            guard generation == loadGeneration else { return }
            // Offline with posts from disk: they stay on screen (read only; a write says why it
            // failed); the connection state tells the rest.
            if !board.cards.isEmpty, loadedBrandId == brandId {
                Self.log.notice("posts: showing the kept list, the server did not answer: \(String(describing: error), privacy: .public)")
            } else {
                self.error = IOSAppModel.describe(error)
            }
        }
        hasLoaded = true
    }

    /// Whether the version in memory is still the one the post names (its renders included).
    static func isCurrent(_ version: ContentVersion?, for ref: ContentVersionRef) -> Bool {
        guard let version, version.id == ref.id else { return false }
        if let updatedAt = ref.updatedAt { return version.updatedAt >= updatedAt }
        return version.slides.allSatisfy { $0.renderedAssetId != nil }
    }

    /// The current versions the board lacks: from disk when fresh, the rest in one batch request
    /// (never one request per post; an older server: per post, then kept on disk).
    private func loadVersions(for contents: [Content]) async {
        guard let service = app?.dataService else { return }
        let needed = contents.filter { content in
            guard let ref = content.currentVersion else { return false }
            return !Self.isCurrent(versions[content.id], for: ref)
        }
        guard !needed.isEmpty else { return }
        let answer = await service.currentVersions(of: needed)
        for (contentId, version) in answer.versions {
            versions[contentId] = version
            versionFailures.remove(contentId)
        }
        for (contentId, reason) in answer.failed {
            // Never silent: a version the phone cannot read (a model out of step with the API)
            // once left every canvas post as a bare placeholder.
            Self.log.error("post \(contentId, privacy: .public): version could not be loaded: \(reason, privacy: .public)")
            if versions[contentId] == nil { versionFailures.insert(contentId) }
        }
    }

    static let log = Logger(subsystem: "net.burakkoc.studio", category: "posts")

    /// The post has a design the phone could not load.
    func designFailed(_ card: PostCard) -> Bool {
        card.version == nil && card.content.currentVersion != nil && versionFailures.contains(card.id)
    }

    private func rebuild(contents: [Content]) {
        board = PostBoard(contents: contents, versions: versions, plans: plans, schedules: schedules, jobs: jobs)
        for card in board.cards {
            sessions[card.id]?.session?.replaceCard(card)
        }
        sessions = sessions.filter { $0.value.session != nil }
        applyFocus()
        // Approvals and schedules changed: the widget asks again (throttled).
        if app?.isSample == false { IOSWidgets.reload() }
    }

    // MARK: Opening with a filter (the widget)

    @ObservationIgnored private var pendingFocus: PostListFilter?

    /// Show `filter`, on the month nearest to today that has such posts (the widget's
    /// "onay bekliyor" may be in another month).
    func focus(_ filter: PostListFilter) {
        self.filter = filter
        pendingFocus = filter
        applyFocus()
    }

    private func applyFocus() {
        guard let filter = pendingFocus, hasLoaded || !board.cards.isEmpty, loadedBrandId == brandId else { return }
        pendingFocus = nil
        let matching = months.filter { month in board.cards(in: month).contains { filter.matches($0.state) } }
        guard !matching.contains(month) else { return }
        let today = MonthKey(Date())
        if let nearest = matching.min(by: { abs($0.distance(to: today)) < abs($1.distance(to: today)) }) { month = nearest }
    }

    // MARK: Derived

    var monthCards: [PostCard] { board.cards(in: month) }
    var visibleCards: [PostCard] { board.cards.filter { filter.matches($0.state) } }
    var counts: [PostListFilter: Int] { PostBoard.listCounts(board.cards) }
    var approvable: [PostCard] { PostBoard.approvable(board.cards) }
    var months: [MonthKey] { board.months() }

    /// Posts of the brand that wait on the user (approve or add an image): the tab badge.
    var attentionCount: Int {
        board.cards.filter { $0.state == .ready || $0.state == .imageNeeded }.count
    }

    func card(_ id: EntityID) -> PostCard? { board.cards.first { $0.id == id } }

    /// The running render / generation / canvas edit of a post (the card's badge).
    func activeJob(for contentId: EntityID) -> Job? {
        jobs.filter {
            $0.contentId == contentId && $0.status.isActive
                && ($0.type == .contentRender || $0.type == .contentGenerate || $0.type == .canvasCreate || $0.type == .canvasApply)
        }
            .max { $0.createdAt < $1.createdAt }
    }

    // MARK: Updates

    func jobChanged(_ job: Job) {
        guard job.brandId == loadedBrandId || job.contentId.map({ card($0) != nil }) == true else { return }
        if let index = jobs.firstIndex(where: { $0.id == job.id }) { jobs[index] = job } else { jobs.append(job) }
        if let contentId = job.contentId { sessions[contentId]?.session?.noteJob(job) }
        rebuild(contents: board.cards.map(\.content))
        // M6: a finished job refreshes only the post it touched (debounced); a chat answer or a
        // brand job refreshes nothing here (the posts screen reloads when it appears).
        if job.status.isTerminal, let contentId = PostRefreshPlanner.affectedContent(of: job) {
            scheduleRefresh(contentId, schedules: job.type == .schedulePublish)
        }
    }

    /// Posts waiting for a refresh, gathered for `refreshDelay` so a burst of jobs costs one round.
    @ObservationIgnored private var pendingRefresh: Set<EntityID> = []
    @ObservationIgnored private var pendingSchedules = false
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored var refreshDelay: Duration = .milliseconds(700)

    private func scheduleRefresh(_ contentId: EntityID, schedules: Bool) {
        pendingRefresh.insert(contentId)
        pendingSchedules = pendingSchedules || schedules
        guard refreshTask == nil else { return }
        refreshTask = Task { [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: self.refreshDelay)
            let ids = self.pendingRefresh
            let withSchedules = self.pendingSchedules
            self.pendingRefresh = []
            self.pendingSchedules = false
            self.refreshTask = nil
            await self.refresh(contentIds: ids, schedules: withSchedules)
        }
    }

    /// Reload one post (content, its current version) and the open post screen.
    func refresh(contentId: EntityID) async {
        await refresh(contentIds: [contentId], schedules: false)
    }

    private func refresh(contentIds: Set<EntityID>, schedules withSchedules: Bool) async {
        guard let app, let brandId = loadedBrandId, !contentIds.isEmpty else { return }
        let service = app.dataService
        var fresh: [EntityID: Content] = [:]
        var gone: Set<EntityID> = []
        await withTaskGroup(of: (EntityID, Content?, Bool).self) { group in
            for id in contentIds {
                group.addTask {
                    do { return (id, try await service.content(id), false) } catch {
                        let missing = (error as? StudioAPIError)?.code == .notFound
                        return (id, nil, missing)
                    }
                }
            }
            for await (id, content, missing) in group {
                if let content { fresh[id] = content } else if missing { gone.insert(id) }
            }
        }
        if withSchedules, let loaded = try? await service.schedules(brandId: brandId) { schedules = loaded }
        guard brandId == loadedBrandId else { return }
        await loadVersions(for: Array(fresh.values))
        var contents = board.cards.map(\.content).filter { !gone.contains($0.id) }
        for content in fresh.values {
            contents.removeAll { $0.id == content.id }
            if content.deletedAt == nil, content.brandId == brandId { contents.append(content) }
        }
        rebuild(contents: contents)
        for id in fresh.keys {
            if let session = sessions[id]?.session { await session.reloadContent() }
        }
    }

    /// A post screen changed its card (edit, approve, caption, schedule).
    func cardChanged(_ card: PostCard) {
        if let version = card.version { versions[card.id] = version }
        var contents = board.cards.map(\.content)
        // Moved to the trash elsewhere (the Mac): it leaves the board.
        if card.content.deletedAt != nil {
            rebuild(contents: contents.filter { $0.id != card.id })
            return
        }
        if let index = contents.firstIndex(where: { $0.id == card.id }) { contents[index] = Self.keepingShare(card.content, from: contents[index]) } else if card.content.brandId == loadedBrandId { contents.append(card.content) }
        rebuild(contents: contents)
    }

    func schedulesCreated(_ created: [Schedule]) {
        schedules += created
        rebuild(contents: board.cards.map(\.content))
    }

    /// The editing session for a post screen, wired to the board and the image cache.
    func session(for card: PostCard) -> PostEditSession {
        let session = PostEditSession(service: app!.dataService, card: card)
        session.onCardChange = { [weak self] card in self?.cardChanged(card) }
        session.onSchedulesCreated = { [weak self] created in
            self?.schedulesCreated(created)
            Task { await self?.app?.calendar.load() }
        }
        session.onAssetUploaded = { [weak self] asset, file in
            if let image = UIImage(data: file.data) { self?.app?.images.seed(IOSImageImport.thumbnail(image, side: 600), for: asset.id) }
        }
        session.workerOnline = { [weak self] in self?.app?.isOnline ?? false || self?.app?.isSample == true }
        // A canvas post's AI request goes to the post's conversation, as on the Mac (S1).
        session.chat = app?.conversationService
        // Checks (or the generation that stores them) may already be running.
        for job in jobs where job.contentId == card.id && job.status.isActive { session.noteJob(job) }
        sessions[card.id] = WeakSession(session: session)
        return session
    }

    // MARK: Customers ("Müşteriye gönder", 2026-11-29)

    /// An action's answer (approve, caption, a session's reload) carries no customer share: the
    /// card keeps the one the list gave it until the list is read again.
    static func keepingShare(_ updated: Content, from previous: Content?) -> Content {
        guard updated.clientShare == nil, let share = previous?.clientShare else { return updated }
        var copy = updated
        copy.clientShare = share
        return copy
    }

    /// The card's customer share changes at once (a send, a verbal approval, a withdrawal).
    private func setShare(_ share: ContentClientShare?, for ids: [EntityID]) {
        let set = Set(ids)
        let contents = board.cards.map { card -> Content in
            guard set.contains(card.id) else { return card.content }
            var content = card.content
            content.clientShare = share
            return content
        }
        rebuild(contents: contents)
    }

    /// Whether this account may send the brand's posts to its customers (the owner; an Admin on
    /// its own brands; never a customer).
    var canShareWithClients: Bool {
        guard let app, app.clientModel == nil else { return false }
        return app.surface.canShareWithClients(brandId: loadedBrandId ?? brandId)
    }

    /// A generation or render of the post is running (its send waits).
    func isGenerating(_ card: PostCard) -> Bool {
        card.isGeneratingForClient || activeJob(for: card.id) != nil
    }

    /// Send `cards` to the customers (four at a time): what went, and what failed with why.
    func sendToClient(_ cards: [PostCard], _ input: ClientShareCreate) async -> (sent: [EntityID], failed: [ClientSkippedSend]) {
        guard let app else { return ([], []) }
        let service = app.dataService
        var sent: [EntityID] = []
        var failed: [ClientSkippedSend] = []
        var statuses: [EntityID: ClientShareStatus] = [:]
        var index = 0
        while index < cards.count {
            let batch = Array(cards[index..<min(index + 4, cards.count)])
            index += batch.count
            await withTaskGroup(of: (PostCard, Result<ClientShareStatus, any Error>).self) { group in
                for card in batch {
                    group.addTask {
                        do { return (card, .success(try await service.sendToClient(contentId: card.id, input))) } catch { return (card, .failure(error)) }
                    }
                }
                for await (card, result) in group {
                    switch result {
                    case .success(let status):
                        sent.append(card.id)
                        statuses[card.id] = status
                    case .failure(let error):
                        failed.append(ClientSkippedSend(id: card.id, title: card.title, reason: IOSAppModel.describe(error)))
                    }
                }
            }
        }
        if !statuses.isEmpty {
            let contents = board.cards.map { card -> Content in
                guard let status = statuses[card.id] else { return card.content }
                var content = card.content
                content.clientShare = ContentClientShare(status: status, unansweredNotes: card.clientShare?.unansweredNotes ?? 0)
                return content
            }
            rebuild(contents: contents)
        }
        // In the order the user picked them.
        let order = Dictionary(uniqueKeysWithValues: cards.enumerated().map { ($1.id, $0) })
        failed.sort { (order[$0.id] ?? 0) < (order[$1.id] ?? 0) }
        return (sent, failed)
    }

    /// "Sözlü onay kaydet": the customer approved the current version by phone.
    func recordVerbalApproval(_ card: PostCard, note: String?) async -> Bool {
        guard let app else { return false }
        do {
            let status = try await app.dataService.recordVerbalApproval(contentId: card.id, note: note)
            setShare(ContentClientShare(status: status, unansweredNotes: card.clientShare?.unansweredNotes ?? 0), for: [card.id])
            error = nil
            return true
        } catch {
            self.error = "\(card.title): \(IOSAppModel.describe(error))"
            return false
        }
    }

    /// "Müşteriden geri çek" / "Sözlü onay kaydını kaldır".
    func withdrawClientShare(_ card: PostCard) async -> Bool {
        guard let app else { return false }
        do {
            try await app.dataService.withdrawClientShare(contentId: card.id)
            setShare(nil, for: [card.id])
            error = nil
            return true
        } catch {
            self.error = "\(card.title): \(IOSAppModel.describe(error))"
            return false
        }
    }

    /// `studio.changed` `client-shares` for this brand: the list is read whole (a withdrawal is
    /// not in a delta), the open post screens follow. No polling of its own.
    func clientSharesChanged() async {
        guard app?.clientModel == nil, loadedBrandId != nil else { return }
        await load(full: true)
    }

    // MARK: Actions

    /// What the checks say about approving each card (problems, running, never checked).
    func approvalGates(_ cards: [PostCard]) async -> [EntityID: ContentChecks.ApprovalGate] {
        guard let app else { return [:] }
        let service = app.dataService
        let running = Set(jobs.filter { $0.status.isActive && $0.type == .contentCheck }.compactMap(\.contentId))
        var gates: [EntityID: ContentChecks.ApprovalGate] = [:]
        await withTaskGroup(of: (EntityID, ContentChecks.ApprovalGate).self) { group in
            for card in cards {
                guard let version = card.content.currentVersion?.version else { continue }
                let id = card.id
                let isRunning = running.contains(id)
                group.addTask {
                    do {
                        let run = try await service.latestCheckRun(contentId: id, version: version)
                        return (id, ContentChecks.gate(run: run, version: version, running: isRunning))
                    } catch {
                        return (id, .unavailable((error as? StudioAPIError)?.errorDescription ?? error.localizedDescription))
                    }
                }
            }
            for await (id, gate) in group { gates[id] = gate }
        }
        return gates
    }

    /// Approve every ready post of the month (`only`: just these ids). `acknowledged`: posts the
    /// user chose to approve although their checks hold them back (E7; told to the API).
    func approveReady(only: Set<EntityID>? = nil, acknowledged: Set<EntityID> = []) async {
        guard let app, !isApproving else { return }
        isApproving = true
        defer { isApproving = false }
        var failures: [String] = []
        var contents = board.cards.map(\.content)
        for card in approvable where only?.contains(card.id) ?? true {
            guard let hash = card.approvableHash else { continue }
            do {
                let updated = try await app.dataService.approve(
                    contentId: card.content.id, hash: hash, acknowledgeChecks: acknowledged.contains(card.id))
                if let index = contents.firstIndex(where: { $0.id == updated.id }) { contents[index] = Self.keepingShare(updated, from: contents[index]) }
            } catch {
                failures.append("\(card.title): \(ContentChecks.approvalRefusal(error) ?? IOSAppModel.describe(error))")
            }
        }
        rebuild(contents: contents)
        error = failures.isEmpty ? nil : failures.joined(separator: "\n")
    }

    /// `acknowledgingChecks`: the user confirmed approving although its checks hold it back (E7).
    func approve(_ card: PostCard, acknowledgingChecks: Bool = false) async -> Bool {
        guard let app, let hash = card.approvableHash else { return false }
        do {
            let updated = try await app.dataService.approve(contentId: card.id, hash: hash, acknowledgeChecks: acknowledgingChecks)
            var contents = board.cards.map(\.content)
            if let index = contents.firstIndex(where: { $0.id == updated.id }) { contents[index] = Self.keepingShare(updated, from: contents[index]) }
            rebuild(contents: contents)
            return true
        } catch {
            self.error = "\(card.title): \(ContentChecks.approvalRefusal(error) ?? IOSAppModel.describe(error))"
            return false
        }
    }

    /// Takes an approval back (approved → draft). A scheduled post keeps it: its schedule is
    /// cancelled first (the API refuses otherwise).
    func revokeApproval(_ card: PostCard) async -> Bool {
        guard let app else { return false }
        do {
            let updated = try await app.dataService.revokeApproval(contentId: card.id)
            var contents = board.cards.map(\.content)
            if let index = contents.firstIndex(where: { $0.id == updated.id }) { contents[index] = Self.keepingShare(updated, from: contents[index]) }
            rebuild(contents: contents)
            return true
        } catch {
            self.error = "\(card.title): \(IOSAppModel.describe(error))"
            return false
        }
    }

    /// The slot a picture goes into: the first empty one, else the first slot.
    static func targetSlot(_ slots: [ImageSlot]) -> ImageSlot? {
        slots.first { $0.isEmpty && $0.layerId != nil } ?? slots.first { $0.layerId != nil }
    }

    /// Fill a card's slot from the grid (Photos / camera on the card's menu).
    func fillSlot(of card: PostCard, with image: UIImage) {
        guard let app else { return }
        guard !card.isCanvasVersion else {
            error = "\(card.title): \(CanvasOrigin.editNote)"
            return
        }
        guard let ref = card.content.currentVersion else {
            error = "\(card.title): bu postun henüz bir tasarımı yok."
            return
        }
        guard let slot = Self.targetSlot(card.slots), let layerId = slot.layerId else {
            error = "\(card.title): bu tasarımda görsel yuvası yok."
            return
        }
        let imported: IOSImageImport.Imported
        do { imported = try IOSImageImport.from(image: image, filename: "yuva.jpg") } catch {
            self.error = IOSAppModel.describe(error)
            return
        }
        let id = card.id
        slotUploads[id] = 0
        Task {
            do {
                let asset = try await app.dataService.uploadImage(imported.file, brandId: card.content.brandId) { progress in
                    Task { @MainActor in if self.slotUploads[id] != nil { self.slotUploads[id] = progress } }
                }
                app.images.seed(imported.thumbnail, for: asset.id)
                let job = try await app.dataService.render(contentId: id, ContentRenderRequest(
                    version: ref.version, format: .jpeg, slotAssignments: [layerId: asset.id]))
                slotUploads[id] = 1
                _ = try await app.dataService.waitForJob(job.id, timeout: .seconds(180))
                slotUploads[id] = nil
                await load()
                Haptics.success()
            } catch {
                slotUploads[id] = nil
                self.error = "\(card.title): \(IOSAppModel.describe(error))"
            }
        }
    }

    static let deleteMessage = "Post Silinenler'e taşınır; 30 gün içinde geri alınabilir."

    /// "Silindi · Geri al" after a delete.
    static func showUndo(for card: PostCard, model: IOSPostsModel, in view: UIView?) {
        Toast.show("“\(card.title)” silindi", in: view, action: "Geri al") { [weak model] in
            guard let model else { return }
            Task {
                if await model.restore(card.id) {
                    Haptics.success()
                    Toast.show("Post geri alındı", in: view)
                } else if let error = model.error {
                    Toast.show(error, in: view, isError: true)
                }
            }
        }
    }

    static func deletionBlocker(_ card: PostCard) -> String? {
        switch card.content.status {
        case .scheduled: "Zamanlanmış post silinemez; önce Takvim'den zamanlamayı iptal et."
        case .publishing: "Yayınlanmakta olan post silinemez."
        case .published: "Yayınlanmış post silinemez."
        default: nil
        }
    }

    func delete(_ card: PostCard) async -> Bool {
        guard let app else { return false }
        if let blocker = Self.deletionBlocker(card) {
            error = blocker
            return false
        }
        do {
            try await app.dataService.deleteContent(card.id)
            versions[card.id] = nil
            rebuild(contents: board.cards.map(\.content).filter { $0.id != card.id })
            error = nil
            return true
        } catch {
            self.error = "\(card.title): \(IOSAppModel.describe(error))"
            return false
        }
    }

    /// "Geri al" after a delete: the post comes back out of the trash.
    func restore(_ contentId: EntityID) async -> Bool {
        guard let app else { return false }
        do {
            let content = try await app.dataService.restoreContent(contentId)
            var contents = board.cards.map(\.content).filter { $0.id != content.id }
            if content.brandId == loadedBrandId { contents.append(content) }
            rebuild(contents: contents)
            await refresh(contentId: contentId)
            error = nil
            return true
        } catch {
            self.error = IOSAppModel.describe(error)
            return false
        }
    }

    /// "Yeniden dene" on a post that could not be generated: the failed job is queued again.
    func retryGeneration(_ card: PostCard) async -> Bool {
        guard let app, let failure = card.generationFailure else { return false }
        do {
            let job = try await app.dataService.retryJob(failure.jobId)
            jobs.removeAll { $0.id == job.id }
            jobs.append(job)
            rebuild(contents: board.cards.map(\.content))
            error = nil
            return true
        } catch {
            self.error = "\(card.title): \(IOSAppModel.describe(error))"
            return false
        }
    }

    @discardableResult
    func duplicate(_ card: PostCard) async -> PostCard? {
        guard let app else { return nil }
        do {
            let copy = try await app.dataService.duplicateContent(card.id)
            if let ref = copy.currentVersion, let version = try? await app.dataService.version(contentId: copy.id, version: ref.version) {
                versions[copy.id] = version
            }
            await load()
            error = nil
            return self.card(copy.id)
        } catch {
            self.error = "\(card.title): \(IOSAppModel.describe(error))"
            return nil
        }
    }
}

extension MonthKey {
    func distance(to other: MonthKey) -> Int { (other.year - year) * 12 + (other.month - month) }
}
