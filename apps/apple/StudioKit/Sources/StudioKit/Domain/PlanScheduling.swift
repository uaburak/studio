import Foundation
import Observation

/// "Onaylananları plana göre zamanla" (as on the Mac's Planlar): the plan's APPROVED posts on its
/// dates at the brand's best times. The sheet picks the accounts, shows the server's preflight
/// (`dryRun`: each post's day and time, the checks' problems, the unapproved posts left out) and
/// only then schedules. The approval gate stays on the server.
public enum PlanScheduling {
    /// The plan's approved posts that wait for a schedule (the button's count). `status` gives a
    /// post's status when the phone knows it.
    public static func approvedUnscheduled(_ plan: Plan, status: (EntityID) -> ContentStatus?) -> Int {
        guard plan.status == .accepted else { return 0 }
        return plan.items.filter { item in
            guard item.status == .accepted, let id = item.contentId else { return false }
            return status(id) == .approved
        }.count
    }

    /// Accounts offered: the brand's connected ones on the platforms of the plan's accepted items.
    public static func accounts(for plan: Plan, among accounts: [SocialAccount]) -> [SocialAccount] {
        let platforms = Set(plan.items.filter { $0.status == .accepted }.flatMap(\.platforms))
        return accounts.filter { $0.brandId == plan.brandId && $0.status == .connected && platforms.contains($0.platform) }
    }

    /// The text under the sheet's title.
    public static let explanation = "Planın onaylanmış postları kendi günlerine, markanın o gün için en iyi saatine konur; aynı güne düşenler 2 saat arayla. Onaylanmamış postlar zamanlanmaz."

    public static let noAccounts = "Bu markanın planın platformlarında bağlı hesabı yok; önce bir hesap bağla."
}

/// The schedule sheet's state: chosen accounts, the preflight for them, scheduling.
@MainActor
@Observable
public final class PlanScheduleModel {
    public let plan: Plan
    public let offered: [SocialAccount]
    public private(set) var selected: Set<EntityID>
    /// The server's preflight for the chosen accounts (nil until it answers, or with none chosen).
    public private(set) var preview: PlanScheduleResult?
    public private(set) var isChecking = false
    public private(set) var isScheduling = false
    /// The preflight's refusal (Turkish).
    public private(set) var previewError: String?
    /// What scheduling did.
    public private(set) var result: PlanScheduleResult?
    public var error: String?

    @ObservationIgnored private let service: any StudioDataService
    @ObservationIgnored private var previewTask: Task<Void, Never>?
    @ObservationIgnored private var generation = 0

    public init(plan: Plan, accounts: [SocialAccount], service: any StudioDataService) {
        self.plan = plan
        self.service = service
        offered = PlanScheduling.accounts(for: plan, among: accounts)
        selected = Set(offered.map(\.id))
    }

    /// Posts that would go with the chosen accounts.
    public var going: Int { preview?.counts.posts ?? 0 }

    public var canSchedule: Bool { !selected.isEmpty && going > 0 && !isChecking && !isScheduling && previewError == nil }

    /// "5 postu zamanla".
    public var scheduleTitle: String { isScheduling ? "Zamanlanıyor…" : "\(going) postu zamanla" }

    /// The chosen accounts in the order offered.
    public var chosenIds: [EntityID] { offered.map(\.id).filter(selected.contains) }

    public func setAccount(_ id: EntityID, on: Bool) {
        guard offered.contains(where: { $0.id == id }), !isScheduling else { return }
        if on { selected.insert(id) } else { selected.remove(id) }
        refreshPreview()
    }

    /// Ask for the preflight of the chosen accounts (the last ask wins).
    public func refreshPreview() {
        previewTask?.cancel()
        generation += 1
        let current = generation
        let ids = chosenIds
        guard !ids.isEmpty else {
            preview = nil
            previewError = nil
            isChecking = false
            return
        }
        isChecking = true
        previewError = nil
        let service = service
        let planId = plan.id
        previewTask = Task { [weak self] in
            let answer: Result<PlanScheduleResult, any Error>
            do {
                answer = .success(try await service.schedulePlan(planId, PlanScheduleInput(socialAccountIds: ids, dryRun: true)))
            } catch {
                answer = .failure(error)
            }
            guard let self, !Task.isCancelled, current == self.generation else { return }
            self.isChecking = false
            switch answer {
            case .success(let result):
                self.preview = result
            case .failure(let error):
                self.preview = nil
                self.previewError = PostEditSession.describe(error)
            }
        }
    }

    /// Wait for the preflight asked last (tests).
    public func waitForPreview() async { await previewTask?.value }

    /// Schedule for real; nil on a refusal (`error`).
    @discardableResult
    public func schedule() async -> PlanScheduleResult? {
        guard canSchedule else { return nil }
        isScheduling = true
        defer { isScheduling = false }
        do {
            let done = try await service.schedulePlan(plan.id, PlanScheduleInput(socialAccountIds: chosenIds))
            result = done
            error = nil
            return done
        } catch {
            self.error = PostEditSession.describe(error)
            return nil
        }
    }

    /// The right-hand text of an entry: its day and time, or why it is left out.
    nonisolated public static func entryDetail(_ entry: PlanScheduleEntry) -> String {
        if let skipped = entry.skipped { return skipped.label }
        guard let at = entry.scheduledAt else { return "" }
        return TurkishFormat.dayAndTime(at) + (entry.problem != nil ? " · sorun var" : "")
    }
}
