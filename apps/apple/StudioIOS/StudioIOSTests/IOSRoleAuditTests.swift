import Foundation
import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// The role audit of 2026-11-28: an Admin's usage sheet reads its brand's spend (never the owner's
/// `/api/ai/spend` or preferences), the background check stays quiet for customers, and a role
/// change forgets what the extensions kept for the old scope.

private final class SpendOnlyBrandUsers: BrandUsersService, @unchecked Sendable {
    private let lock = NSLock()
    private var asked: [EntityID] = []
    var spendCalls: [EntityID] { lock.withLock { asked } }
    let spend = BrandAiSpend(brandId: "b1", today: AISpendTotals(costUsd: 1), month: AISpendTotals(costUsd: 12.4), monthlyCapUsd: 50,
                             remainingUsd: 37.6, usedPercent: 24.8, warning: false, exhausted: false, dayStart: Date(), monthStart: Date())

    func brandUsers(brandId: EntityID) async throws -> [BrandUser] { [] }
    func addBrandUser(brandId: EntityID, _ input: BrandUserCreate) async throws -> BrandUserCreated { throw StudioAPIError.http(status: 500) }
    func setBrandUserPassword(brandId: EntityID, userId: EntityID, password: String) async throws -> BrandUser { throw StudioAPIError.http(status: 500) }
    func changeBrandUserRole(brandId: EntityID, userId: EntityID, role: BrandUserRole) async throws -> BrandUser { throw StudioAPIError.http(status: 500) }
    func reinviteBrandUser(brandId: EntityID, userId: EntityID) async throws -> BrandUserWithInvite { throw StudioAPIError.http(status: 500) }
    func removeBrandUser(brandId: EntityID, userId: EntityID) async throws {}
    func brandAiSpend(brandId: EntityID) async throws -> BrandAiSpend {
        lock.withLock { asked.append(brandId) }
        return spend
    }
    func setBrandAiCap(brandId: EntityID, monthlyUsd: Double?) async throws -> BrandAiSpend { throw StudioAPIError.http(status: 403) }
}

@MainActor
private func texts(in view: UIView) -> [String] {
    var found: [String] = []
    if let label = view as? UILabel, let text = label.text { found.append(text) }
    if let button = view as? UIButton, let title = button.configuration?.title ?? button.title(for: .normal) { found.append(title) }
    for sub in view.subviews { found += texts(in: sub) }
    return found
}

@MainActor
@Suite("Role audit", .serialized)
struct IOSRoleAuditTests {
    @Test func anAdminsUsageIsItsBrandsSpend() async throws {
        let (app, _, _) = await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                                                  me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess))
        let fake = SpendOnlyBrandUsers()
        app.brandUsersOverride = fake
        #expect(app.surface.isAdmin)
        #expect(app.spendBrandId == "b1")
        await app.loadAISpend()
        #expect(fake.spendCalls == ["b1"])
        #expect(app.brandSpend == fake.spend)
        #expect(app.aiSpend == nil, "the global spend is the owner's")
        #expect(app.aiPreferences == nil)
        #expect(app.aiSpendError == nil)

        let sheet = UsageSheetViewController(app: app, presence: { nil })
        let window = ClientTestKit.host(UINavigationController(rootViewController: sheet))
        await ClientTestKit.settle()
        let shown = texts(in: sheet.view)
        #expect(shown.contains { $0.hasPrefix("Yapay zekâ harcaması") })
        #expect(shown.contains(fake.spend.summary))
        #expect(!shown.contains("Durumu yenile"), "the Mac's controls are the owner's")
        #expect(!shown.contains("Claude aboneliği"))
        _ = window
    }

    @Test func theOwnerStillReadsTheGlobalSpend() async throws {
        let owner = AccessInfo.fallback(role: .owner)
        let (app, _, _) = await ClientTestKit.app(session: ClientTestKit.account(role: .owner, access: owner, userId: "user-owner"),
                                                  me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), owner))
        let fake = SpendOnlyBrandUsers()
        app.brandUsersOverride = fake
        await app.loadAISpend()
        #expect(fake.spendCalls.isEmpty)
        #expect(app.brandSpend == nil)
    }

    @Test func theBackgroundCheckSkipsCustomers() {
        #expect(BackgroundJobCheck.mayCheck(account: nil), "the Mac pairing")
        #expect(BackgroundJobCheck.mayCheck(account: ClientTestKit.account(role: .owner, access: .fallback(role: .owner))))
        #expect(BackgroundJobCheck.mayCheck(account: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess)))
        #expect(!BackgroundJobCheck.mayCheck(account: ClientTestKit.account(role: .client)))
        #expect(!BackgroundJobCheck.mayCheck(account: ClientTestKit.account(role: .client, access: nil)), "an old record falls back to its role")
    }

    @Test func comingBackToTheForegroundReadsTheAccountAgain() async throws {
        let (app, sample, _) = await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                                                       me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess))
        await app.load()
        #expect(app.surface.isAdmin)
        // The owner made the account a customer while the phone was in the background.
        await sample.setSampleAccount(ClientTestKit.user(role: .client), access: ClientTestKit.clientAccess)
        app.sceneDidEnterBackground()
        app.sceneDidBecomeActive()
        for _ in 0..<20 where !app.surface.isClient { await ClientTestKit.settle(0.1) }
        #expect(app.surface.isClient, "the new role is picked up without a restart")
    }

    @Test func aRoleChangeForgetsTheShareSheetsBrands() async throws {
        let (app, sample, _) = await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                                                       me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess))
        SharedBrand.save([SharedBrand(id: "b-old", name: "Eski marka")], to: app.settings.sharedDefaults)
        #expect(!SharedBrand.load(from: app.settings.sharedDefaults).isEmpty)
        await sample.setSampleAccount(ClientTestKit.user(role: .client), access: ClientTestKit.clientAccess)
        await app.refreshAccount()
        #expect(app.surface.isClient)
        #expect(SharedBrand.load(from: app.settings.sharedDefaults).isEmpty, "nothing the old scope saw stays for the share sheet")
    }
}
