import Foundation
import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// One app for every role (2026-11-27): what Süper admin, Admin and Müşteri see; the sign-in
/// screen's two tabs and the invite; a brand's users tab; the agency's answers to customers;
/// starting over (and forgetting the disk copies) when the account's role changes.

/// A stand-in for the brand users and cap endpoints.
private final class FakeBrandUsers: BrandUsersService, @unchecked Sendable {
    private let lock = NSLock()
    var users: [BrandUser] = [
        BrandUser(id: "u-admin", email: "ece@ajans.com", name: "Ece", role: .member, status: .active, brandIds: ["b1"]),
        BrandUser(id: "u-client", email: "can@musteri.com", name: "Can", role: .client, status: .invited, brandIds: ["b1"]),
    ]
    var spend = BrandAiSpend(brandId: "b1", today: AISpendTotals(costUsd: 1), month: AISpendTotals(costUsd: 45), monthlyCapUsd: 50, remainingUsd: 5,
                             usedPercent: 90, warning: true, exhausted: false, dayStart: Date(), monthStart: Date())
    private(set) var calls: [String] = []
    static let invite = InviteIssued(token: "sui_" + String(repeating: "i", count: 43), expiresAt: Date().addingTimeInterval(72 * 3600))

    private func note(_ call: String) { lock.withLock { calls.append(call) } }

    func brandUsers(brandId: EntityID) async throws -> [BrandUser] { note("list"); return users }
    func addBrandUser(brandId: EntityID, _ input: BrandUserCreate) async throws -> BrandUserCreated {
        note("add-\(input.role.rawValue)\(input.password == nil ? "" : "-password")")
        let user = BrandUser(id: "u-new", email: input.email, username: input.username, name: input.name, role: input.role == .member ? .member : .client,
                             status: input.password == nil ? .invited : .active, brandIds: [brandId])
        return BrandUserCreated(user: user, invite: input.password == nil ? Self.invite : nil)
    }
    func setBrandUserPassword(brandId: EntityID, userId: EntityID, password: String) async throws -> BrandUser {
        note("password-\(userId)")
        var user = users.first { $0.id == userId }!
        user.status = .active
        return user
    }
    func changeBrandUserRole(brandId: EntityID, userId: EntityID, role: BrandUserRole) async throws -> BrandUser {
        note("role-\(role.rawValue)")
        var user = users.first { $0.id == userId }!
        user.role = role == .member ? .member : .client
        user.roleLabel = user.role.label
        return user
    }
    func reinviteBrandUser(brandId: EntityID, userId: EntityID) async throws -> BrandUserWithInvite {
        note("invite")
        return BrandUserWithInvite(user: users.first { $0.id == userId }!, invite: Self.invite)
    }
    func removeBrandUser(brandId: EntityID, userId: EntityID) async throws { note("remove") }
    func brandAiSpend(brandId: EntityID) async throws -> BrandAiSpend { note("spend"); return spend }
    func setBrandAiCap(brandId: EntityID, monthlyUsd: Double?) async throws -> BrandAiSpend {
        note("cap-\(monthlyUsd.map { String($0) } ?? "nil")")
        var copy = spend
        copy.monthlyCapUsd = monthlyUsd
        return copy
    }
}

/// A stand-in for every account (`/api/users`): Murat is a customer of two brands.
private final class FakeRoles: RolesService, @unchecked Sendable {
    private let lock = NSLock()
    var roles: [Role] = [
        Role(id: "role-admin", name: "Admin", kind: .member, system: true,
             permissions: ["posts": PermissionAction.allCases, "plans": PermissionAction.allCases], createdAt: .now, updatedAt: .now),
        Role(id: "role-client", name: "Müşteri", kind: .client, system: true,
             permissions: ["posts": [.view, .edit, .publish]], createdAt: .now, updatedAt: .now),
    ]
    private(set) var saved: [EntityID: RolePermissions] = [:]

    func roles() async throws -> [Role] { roles }
    func updateRole(id: EntityID, permissions: RolePermissions) async throws -> Role {
        lock.withLock { saved[id] = permissions }
        guard let index = roles.firstIndex(where: { $0.id == id }) else { throw StudioAPIError.invalidConfiguration("yok") }
        roles[index].permissions = permissions
        return roles[index]
    }
}

private final class FakeUsers: UsersService, @unchecked Sendable {
    private let lock = NSLock()
    var users: [AccountUser] = [
        AccountUser(id: "ece", tenantId: "t", email: nil, username: "ece", name: "Ece", role: .member, brandIds: ["mtm"], createdAt: .now, updatedAt: .now),
        AccountUser(id: "murat", tenantId: "t", email: "murat@ornek.com", name: "Murat", role: .client, brandIds: ["mtm", "partner"], createdAt: .now, updatedAt: .now),
        AccountUser(id: "pelin", tenantId: "t", email: nil, username: "pelin", name: "Pelin", role: .client, brandIds: ["partner"], createdAt: .now, updatedAt: .now),
        AccountUser(id: "sahip", tenantId: "t", email: "sahip@ornek.com", name: "Sahip", role: .owner, createdAt: .now, updatedAt: .now),
    ]
    private(set) var calls: [String] = []

    private func note(_ call: String) { lock.withLock { calls.append(call) } }

    func users() async throws -> [AccountUser] { note("list"); return users }
    func createUser(_ input: UserCreate) async throws -> UserCreated {
        note("create-\(input.role.rawValue)-\(input.password == nil ? "invite" : "password")")
        let user = AccountUser(id: "new", tenantId: "t", email: input.email, username: input.username, name: input.name, role: input.role,
                               status: input.password == nil ? .invited : .active, brandIds: input.brandIds, createdAt: .now, updatedAt: .now)
        return UserCreated(user: user, invite: input.password == nil ? FakeBrandUsers.invite : nil)
    }
    func updateUser(id: EntityID, _ input: UserUpdate) async throws -> AccountUser {
        if let role = input.role { note("update-role-\(role.rawValue)") }
        if let brandIds = input.brandIds { note("update-brands-\(brandIds.joined(separator: ","))") }
        guard let index = users.firstIndex(where: { $0.id == id }) else { throw StudioAPIError.invalidConfiguration("yok") }
        if let role = input.role { users[index].role = role }
        if let brandIds = input.brandIds { users[index].brandIds = brandIds }
        if let disabled = input.disabled { users[index].status = disabled ? .disabled : .active }
        if let username = input.username { users[index].username = username }
        return users[index]
    }
    func setUserPassword(id: EntityID, password: String) async throws -> AccountUser {
        note("password-\(id)")
        return users.first { $0.id == id }!
    }
    func inviteUser(id: EntityID) async throws -> UserWithInvite {
        note("invite-\(id)")
        return UserWithInvite(user: users.first { $0.id == id }!, invite: FakeBrandUsers.invite)
    }
    func deleteUser(id: EntityID) async throws {
        note("delete-\(id)")
        users.removeAll { $0.id == id }
    }
}

/// A stand-in for the agency's side of customer conversations.
private final class FakeAgencyChat: AgencyClientChatService, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var replies: [(EntityID, String)] = []
    private(set) var reads: [EntityID] = []
    let waitingSince = Date().addingTimeInterval(-600)

    var conversation: Conversation {
        Conversation(id: "c-client", brandId: "b1", title: "", audience: .client, clientWaitingSince: waitingSince,
                     lastActivityAt: Date(), createdAt: Date(), updatedAt: Date())
    }

    func clientConversationList() async throws -> [Conversation] { [conversation] }
    func clientConversationSummary() async throws -> ClientConversationSummary {
        ClientConversationSummary(waitingCount: 1, waiting: [.init(conversationId: "c-client", brandId: "b1", title: "", since: waitingSince)])
    }
    func agencyReply(conversationId: EntityID, text: String) async throws -> Message {
        lock.withLock { replies.append((conversationId, text)) }
        return Message(id: "m-agency", conversationId: conversationId, role: .user, parts: [.text(text)], authorKind: .agency, createdAt: Date(), updatedAt: Date())
    }
    func markClientConversationRead(_ conversationId: EntityID) async throws -> Conversation {
        lock.withLock { reads.append(conversationId) }
        var read = conversation
        read.clientWaitingSince = nil
        return read
    }
}

private let ownerAccess = AccessInfo.fallback(role: .owner)

@MainActor
private func ownerApp() async -> IOSAppModel {
    await ClientTestKit.app(session: ClientTestKit.account(role: .owner, access: ownerAccess, userId: "user-owner"),
                            me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), ownerAccess)).0
}

/// The owner on the Mac (sample data: the Mac's own services), every page.
@MainActor
private func ownerOnTheMacApp() async -> IOSAppModel {
    let settings = IOSAppSettings(defaults: ClientTestKit.defaults(), tokenStore: InMemoryDeviceTokenStore(nil), useSampleData: true)
    let app = IOSAppModel(settings: settings, notifier: IOSNotifier(delivering: .silent))
    ClientTestKit.retained.append(app)
    return app
}

@MainActor
private func adminApp() async -> IOSAppModel {
    await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                            me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess)).0
}

/// Every label's text in a view tree (screens build their rows from labels).
@MainActor
private func texts(in view: UIView) -> [String] {
    var found: [String] = []
    if let label = view as? UILabel, let text = label.text { found.append(text) }
    if let button = view as? UIButton, let title = button.configuration?.title ?? button.title(for: .normal) { found.append(title) }
    for sub in view.subviews { found += texts(in: sub) }
    return found
}

@MainActor
@Suite("Roles: one app, three surfaces", .serialized)
struct IOSRoleTests {
    // MARK: Menus and pages per role

    @Test func eachRoleGetsItsOwnDrawer() async {
        let owner = await ownerApp()
        let admin = await adminApp()
        let client = await ClientTestKit.app().0
        #expect(owner.surface.isOwner && admin.surface.isAdmin && client.surface.isClient)
        let ownerRows = DrawerViewController(app: owner).destinationRows
        let adminRows = DrawerViewController(app: admin).destinationRows
        let clientRows = DrawerViewController(app: client).destinationRows
        // The owner on the cloud: the Mac is not connected, only the two cloud surfaces.
        #expect(ownerRows == [.cloudSchedule, .cloudChat])
        let macOwnerRows = DrawerViewController(app: await ownerOnTheMacApp()).destinationRows
        #expect(macOwnerRows == [.posts, .calendar, .media, .products, .brands, .jobs])
        #expect(adminRows == [.posts, .calendar, .media, .products, .brands], "no Mac status for an Admin")
        #expect(clientRows == [.posts, .clientApprovals, .calendar, .clientResults, .clientUploads])
        #expect(clientRows.map(\.title) == ["Profil", "Onay bekleyenler", "Takvim", "Sonuçlar", "Malzeme gönder"])
        // Pages for the customer are its own (its data is /api/client/*), Profil the same screen.
        #expect(IOSDestination.calendar.makeController(client) is ClientCalendarViewController)
        #expect(IOSDestination.settings.makeController(client) is ClientAccountViewController)
        #expect(IOSDestination.posts.makeController(client) is IOSPostsViewController)
        #expect(IOSDestination.calendar.makeController(admin) is IOSCalendarViewController)
    }

    @Test func theHomeFollowsTheRole() async {
        let owner = await ownerApp()
        let client = await ClientTestKit.app().0
        let ownerRoot = StudioRootViewController(app: await ownerOnTheMacApp())
        let clientRoot = StudioRootViewController(app: client)
        #expect(ownerRoot.mainNav.viewControllers.first is IOSChatViewController, "the owner's home is the agent chat")
        // The owner on the cloud (the Mac not connected): "Mac'e bağlı değil".
        #expect(StudioRootViewController(app: owner).mainNav.viewControllers.first is MacGateViewController)
        #expect(clientRoot.mainNav.viewControllers.first is IOSPostsViewController, "a customer has no agent chat: its home is Profil")
        clientRoot.loadViewIfNeeded()
        clientRoot.follow(.clientConversation(nil))
        #expect(clientRoot.mainNav.viewControllers.first is ClientChatViewController)
        // The owner's pages do not open for a customer.
        clientRoot.follow(.media)
        #expect(!(clientRoot.mainNav.viewControllers.first is IOSMediaViewController))
    }

    @Test func adminSettingsHideTheOwnersSections() async {
        let admin = await adminApp()
        let settings = IOSSettingsViewController(app: admin)
        let titles = settings.buildSections().flatMap(\.rows).map(\.title)
        for hidden in ["Yapay zekâ", "Kullanım", "Yayın", "Mac durumu ve işler", "Cihazlar", "Gelişmiş", "Araçlar"] { #expect(!titles.contains(hidden)) }
        #expect(titles.contains("Markalarım"))
        #expect(titles.contains("Hesaplar"))
        #expect(titles.contains("Çıkış yap"))
        let owner = await ownerApp()
        let ownerTitles = IOSSettingsViewController(app: owner).buildSections().flatMap(\.rows).map(\.title)
        #expect(ownerTitles.contains("Yapay zekâ"))
        #expect(ownerTitles.contains("Yayın"))
    }

    @Test func adminCannotConnectSocialAccounts() async {
        let admin = await adminApp()
        let rows = SettingsAccountsViewController(app: admin).buildSections().flatMap(\.rows)
        #expect(rows.contains { $0.title == "Yeni hesap bağlama" })
        #expect(!rows.contains { $0.title == "App ID" }, "no Meta / LinkedIn app credentials for an Admin")
        #expect(RoleSurface.socialAccountOwnerNote == "Bu bağlantıyı sahibin yapması gerekiyor.")
        let owner = await ownerApp()
        #expect(SettingsAccountsViewController(app: owner).buildSections().flatMap(\.rows).contains { $0.title == "App ID" })
    }

    // MARK: Sign-in screen

    @Test func signInHasTwoTabsAndFadesItsButtonUntilValid() async {
        let (app, _, _) = await ClientTestKit.app(session: nil, me: nil)
        let screen = SignInViewController(app: app)
        screen.loadViewIfNeeded()
        #expect(screen.segmented.numberOfSegments == 2)
        #expect(screen.segmented.titleForSegment(at: 0) == "Giriş Yap")
        #expect(screen.segmented.titleForSegment(at: 1) == "Davet kodum var")
        #expect(screen.mode == .signIn)
        #expect(screen.serverField.text == CloudServer.defaultURL.absoluteString)
        screen.identifierField.text = ""
        screen.passwordField.text = ""
        screen.identifierField.sendActions(for: .editingChanged)
        #expect(!screen.canSubmit)
        #expect(!screen.primaryButton.isEnabled)
        screen.identifierField.text = "ayse@musteri.com"
        screen.passwordField.text = "parola"
        screen.passwordField.sendActions(for: .editingChanged)
        #expect(screen.canSubmit)
        #expect(screen.primaryButton.isEnabled)
        screen.setMode(.invite, animated: false)
        #expect(screen.mode == .invite)
        #expect(screen.primaryButton.configuration?.title == "Devam")
        #expect(!screen.canSubmit, "an invite code is needed first")
        // No Apple, Google, guest or sign-up anywhere.
        let words = texts(in: screen.view).joined(separator: " ")
        for missing in ["Apple", "Google", "Misafir", "Hesap Oluştur"] { #expect(!words.contains(missing)) }
        #expect(SignInForm.acceptProblem(password: "kisa", again: "kisa") != nil)
        #expect(SignInForm.acceptProblem(password: "uzun-bir-parola", again: "baska-bir-parola") == "İki şifre aynı değil.")
        #expect(SignInForm.acceptProblem(password: "uzun-bir-parola", again: "uzun-bir-parola") == nil)
    }

    @Test func anInviteIsInspectedThenAcceptedWithANewPassword() async throws {
        let backend = FakeClientBackend()
        let accounts = InMemoryAccountSessionStore(nil)
        let (app, _, _) = await ClientTestKit.app(backend, session: nil, me: nil, accounts: accounts)
        let host = "invite-\(UUID().uuidString.lowercased()).test"
        let token = "sui_" + String(repeating: "Q", count: 43)
        let user = #"{"id":"u7","tenantId":"t","email":"can@musteri.com","name":"Can","role":"client","status":"active","brandIds":["b1"],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"}"#
        let session = ClientStubProtocol.session { request in
            switch request.url?.path {
            case "/api/auth/invites/inspect": (200, Data(#"{"valid":true,"name":"Can","email":"c***@musteri.com","expiresAt":"2026-11-30T10:00:00.000Z"}"#.utf8))
            case "/api/auth/invites/accept": (200, Data(#"{"token":"sus_\#(String(repeating: "n", count: 43))","expiresAt":"2026-12-26T10:00:00.000Z","user":\#(user)}"#.utf8))
            default: (404, Data(#"{"error":{"code":"not_found","message":"yok"}}"#.utf8))
            }
        }
        // A link opened while nobody is signed in: the sign-in screen takes it.
        #expect(app.openLink(URL(string: "studio-client://invite?token=\(token)")!))
        #expect(app.pendingInviteToken == token)
        #expect(app.pendingRoute == .signIn)
        #expect(IOSAppModel.inviteToken(in: URL(string: "studio://invite?token=\(token)")!) == token)
        #expect(IOSAppModel.inviteToken(in: URL(string: "studio://pair?code=1")!) == nil)

        let screen = SignInViewController(app: app)
        screen.urlSession = session
        screen.loadViewIfNeeded()
        screen.serverField.text = "https://\(host)"
        screen.setMode(.invite, animated: false)
        screen.codeField.text = "Davet: studio-client://invite?token=\(token)"
        await screen.inspect()
        #expect(screen.codeField.text == token)
        #expect(screen.inviteStage == .password(name: "Can", email: "c***@musteri.com"))
        #expect(screen.greetingLabel.text?.contains("Merhaba Can") == true)
        #expect(screen.primaryButton.configuration?.title == "Hesabımı oluştur")
        screen.newPasswordField.text = "yeni-parola-123"
        screen.repeatField.text = "baska"
        await screen.accept()
        #expect(screen.statusText == "İki şifre aynı değil.")
        screen.repeatField.text = "yeni-parola-123"
        await screen.accept()
        let saved = try #require(try accounts.load())
        #expect(saved.role == .client)
        #expect(saved.userId == "u7")
        #expect(app.surface.isClient)
        #expect(app.clientModel != nil, "the customer surface opens right away")
        #expect(screen.newPasswordField.text?.isEmpty == true)
    }

    @Test func aBadOrUsedInviteSaysSo() async throws {
        let (app, _, _) = await ClientTestKit.app(session: nil, me: nil)
        let session = ClientStubProtocol.session { _ in (200, Data(#"{"valid":false,"name":null,"email":null,"expiresAt":null}"#.utf8)) }
        let screen = SignInViewController(app: app)
        screen.urlSession = session
        screen.loadViewIfNeeded()
        screen.serverField.text = "https://used-invite.test"
        screen.setMode(.invite, animated: false)
        screen.codeField.text = "yanlış kod"
        await screen.inspect()
        #expect(screen.statusText == SignInForm.badCode)
        screen.codeField.text = "sui_" + String(repeating: "u", count: 43)
        await screen.inspect()
        #expect(screen.statusText == SignInForm.invalidInvite)
        #expect(screen.inviteStage == .code)
    }

    // MARK: Brand users (read only) and Kullanıcılar ve Yetkiler

    @Test func ownerSeesTheBrandsPeopleAndTheCapAnAdminOnlyTheCap() async throws {
        let fake = FakeBrandUsers()
        let owner = BrandAccessModel(brandId: "b1", service: fake, surface: .owner, canCreateAccounts: true)
        await owner.load()
        #expect(owner.users.count == 2)
        #expect(owner.spend?.monthlyCapUsd == 50)
        try await owner.setCap("75,5")
        #expect(fake.calls.contains("cap-75.5"))
        try await owner.setCap("")
        #expect(fake.calls.contains("cap-nil"))
        await #expect(throws: StudioAPIError.self) { try await owner.setCap("çok") }

        let adminFake = FakeBrandUsers()
        let surface = RoleSurface(access: ClientTestKit.adminAccess)
        let admin = BrandAccessModel(brandId: "b1", service: adminFake, surface: surface, canCreateAccounts: true)
        await admin.load()
        #expect(!surface.canSeeBrandUsers)
        #expect(admin.users.isEmpty)
        #expect(!adminFake.calls.contains("list"), "an Admin does not even ask for the list")
        #expect(admin.spend != nil, "an Admin sees the cap")
        await #expect(throws: StudioAPIError.self) { try await admin.setCap("10") }
    }

    @Test func theBrandPageHasNoUsersTab() {
        #expect(!BrandTab.allCases.map(\.title).contains("Kullanıcılar"), "accounts are managed in Kullanıcılar ve Yetkiler only")
    }

    @Test func kullanicilarVeYetkilerFiltersAndCreatesForTheBrand() async throws {
        let app = await ownerOnTheMacApp()
        let fake = FakeUsers()
        app.canCreateAccountsOverride = true
        app.usersOverride = fake
        await app.load()
        let screen = SettingsUsersViewController(app: app, brandId: "partner")
        await screen.refresh()
        #expect(screen.users.count == 4)
        #expect(screen.shownUsers.map(\.id) == ["murat", "pelin", "sahip"], "Partner Agro's people and the super admin")
        #expect(screen.newAccountBrandId == "partner")
        screen.create(UserCreate(name: "Deniz", email: "deniz@ornek.com", role: .client, brandIds: ["partner"]))
        await ClientTestKit.settle(0.3)
        #expect(fake.calls.contains("create-client-invite"))
    }

    @Test func anAccountGetsMoreBrandsAnotherRoleAndIsNeverACustomerWithoutABrand() async throws {
        let app = await ownerOnTheMacApp()
        let fake = FakeUsers()
        app.canCreateAccountsOverride = true
        app.usersOverride = fake
        var changed = 0
        let murat = fake.users[1]
        let page = SettingsUserDetailViewController(app: app, user: murat) { changed += 1 }
        page.loadViewIfNeeded()
        #expect(page.rowTitles.contains("Rol"))
        #expect(page.rowTitles.contains("Yeni davet kodu"), "an e-mail account can be re-invited")
        #expect(page.rowTitles.contains("Hesabı sil…"))
        page.save(role: .client, brandIds: ["mtm"])
        await ClientTestKit.settle(0.3)
        #expect(fake.calls.contains("update-brands-mtm"))
        #expect(page.user.brandIds == ["mtm"])
        page.save(role: .client, brandIds: [])
        await ClientTestKit.settle(0.2)
        #expect(!fake.calls.contains("update-brands-"), "refused before any request")
        page.save(role: .member, brandIds: ["mtm"])
        await ClientTestKit.settle(0.3)
        #expect(fake.calls.contains("update-role-member"))
        #expect(changed >= 2)
        page.reinvite()
        await ClientTestKit.settle(0.3)
        #expect(fake.calls.contains("invite-murat"))
        // A super admin's account: read only here.
        let owner = SettingsUserDetailViewController(app: app, user: fake.users[3]) {}
        owner.loadViewIfNeeded()
        #expect(!owner.rowTitles.contains("Hesabı sil…"))
    }

    @Test func rolesPermissionsAreSwitchesOnTheSameScreenSavedAtOnce() async throws {
        let app = await ownerOnTheMacApp()
        let roles = FakeRoles()
        app.canCreateAccountsOverride = true
        app.usersOverride = FakeUsers()
        app.rolesOverride = roles
        await app.load()
        let screen = SettingsUsersViewController(app: app)
        screen.loadViewIfNeeded()
        await screen.refresh()
        #expect(screen.sections.map(\.header).contains("Admin yetkileri"))
        #expect(screen.sections.map(\.header).contains("Müşteri yetkileri"))
        let rows = screen.sections.flatMap(\.rows)
        #expect(rows.contains { $0.id == "member.brand" })
        #expect(!rows.contains { $0.id == "client.brand" }, "customers have no brand settings")
        screen.setPermission(.member, try #require(SimplePermission.all.first { $0.id == "posts.publish" }), on: false)
        await ClientTestKit.settle(0.3)
        #expect(roles.saved["role-admin"]?["posts"] == [.view, .create, .edit, .delete])
        #expect(screen.roles.first { $0.kind == .member }.map { Permissions.allows($0.permissions, "posts", .publish) } == false)
    }

    @Test func inviteSheetOffersCopyShareAndAQRCode() {
        let sheet = InviteSheetViewController(name: "Can", roleLabel: "Müşteri", invite: FakeBrandUsers.invite)
        sheet.loadViewIfNeeded()
        let words = texts(in: sheet.view)
        #expect(words.contains(FakeBrandUsers.invite.token))
        #expect(words.contains("Kodu kopyala"))
        #expect(words.contains("Paylaş"))
        #expect(InviteSheetViewController.qrImage(FakeBrandUsers.invite.link.absoluteString) != nil)
    }

    // MARK: The agency answers customers

    @Test func customerConversationsHaveTheirGroupBadgeAndAgencyReply() async throws {
        // An Admin on the cloud (the owner on the cloud sees none of the cloud's lists).
        let app = await adminApp()
        let agency = FakeAgencyChat()
        app.agencyChat = agency
        await app.refreshClientConversations()
        #expect(app.clientConversations.map(\.id) == ["c-client"])
        #expect(app.waitingClientCount == 1)
        #expect(app.isClientConversation("c-client"))
        let drawer = DrawerViewController(app: app)
        drawer.loadViewIfNeeded()
        drawer.reload()
        #expect(drawer.clientHeaderTitle == "Müşteri sohbetleri · 1 bekliyor")
        #expect(drawer.tableView.numberOfSections == 3, "the customer group is a section of its own")
        // The customer's conversation never mixes into the agency's own history.
        app.conversationUpdated(agency.conversation)
        #expect(!app.conversations.contains { $0.id == "c-client" })

        let model = IOSConversationModel(id: "c-client", app: app)
        model.refreshComposerState()
        #expect(model.isClientConversation)
        #expect(model.composer.placeholder == "Müşteriye cevap")
        #expect(model.composer.attachDisabledReason != nil)
        model.composer.text = "Hemen bakıyoruz."
        await model.send()
        #expect(agency.replies.first?.0 == "c-client")
        #expect(agency.replies.first?.1 == "Hemen bakıyoruz.")
        #expect(app.waitingClientCount == 0, "the answer settles the waiting mark")
        #expect(model.composer.text.isEmpty)
    }

    @Test func openingAWaitingCustomerConversationMarksItRead() async throws {
        let app = await ownerApp()
        let agency = FakeAgencyChat()
        app.agencyChat = agency
        await app.refreshClientConversations()
        await app.markClientConversationRead("c-client")
        #expect(agency.reads == ["c-client"])
        #expect(app.waitingClientCount == 0)
        await app.markClientConversationRead("c-client")
        #expect(agency.reads.count == 1, "only while it waits")
    }

    @Test func messagesOfACustomerConversationShowWhoWroteThem() {
        let customer = Message(id: "a", conversationId: "c", role: .user, parts: [.text("Selam")], authorKind: .client, createdAt: Date(), updatedAt: Date())
        let agency = Message(id: "b", conversationId: "c", role: .user, parts: [.text("Merhaba")], authorKind: .agency, createdAt: Date(), updatedAt: Date())
        #expect(MessageAuthorKind.client.label == "Müşteri")
        #expect(MessageAuthorKind.agency.label == "Ajans")
        #expect(customer.authorKind != agency.authorKind)
    }

    // MARK: Role change, caches, debug launch

    @Test func aRoleChangeStartsOverOnANewScope() async throws {
        let backend = FakeClientBackend()
        let (app, sample, accounts) = await ClientTestKit.app(
            backend, session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
            me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess))
        #expect(app.surface.isAdmin)
        #expect(app.clientModel == nil)
        let scopeBefore = app.settings.cacheScope
        let revision = app.surfaceRevision
        // The server now says: a customer.
        await sample.setSampleAccount(ClientTestKit.user(role: .client), access: ClientTestKit.clientAccess)
        await app.refreshAccount()
        #expect(try accounts.load()?.role == .client)
        #expect(app.surface.isClient)
        #expect(app.settings.cacheScope != scopeBefore, "another role, another disk folder")
        #expect(app.surfaceRevision > revision, "the root starts over")
        #expect(app.clientModel != nil)
    }

    @Test func otherScopesFoldersAreDeletedAndTheWidgetForgets() async throws {
        let accounts = InMemoryAccountSessionStore(ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess))
        let settings = IOSAppSettings(defaults: ClientTestKit.defaults(), tokenStore: InMemoryDeviceTokenStore(nil), accountStore: accounts, useSampleData: false)
        let client = APIClient(baseURL: ClientTestKit.server)
        let adminScope = try #require(settings.cacheScope)
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let adminFolder = LocalStore.directory(in: support, scope: adminScope)
        try FileManager.default.createDirectory(at: adminFolder, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: adminFolder.appendingPathComponent("brands.json"))
        // Made a customer: the next caches are another folder, the admin's goes.
        try accounts.save(ClientTestKit.account(role: .client))
        settings.credentialChanged()
        let clientScope = try #require(settings.cacheScope)
        #expect(clientScope != adminScope)
        _ = settings.makeCaches(client: client)
        try? await Task.sleep(for: .milliseconds(500))
        #expect(!FileManager.default.fileExists(atPath: adminFolder.path))

        let widget = WidgetSnapshotCache.standard()
        try widget.save(WidgetSnapshot(fetchedAt: Date(), approvalCount: 2), thumbnails: [:])
        #expect(widget.load() != nil)
        settings.forgetAccountSession()
        #expect(widget.load() == nil, "sign-out leaves no other account's snapshot")
    }

    #if DEBUG
    @Test func debugLaunchWorksForCustomerAndAdminSessions() async throws {
        for (role, access) in [(UserRole.client, ClientTestKit.clientAccess), (.member, ClientTestKit.adminAccess)] {
            let token = "sus_" + String(repeating: role == .client ? "c" : "a", count: 43)
            let accessJSON = String(decoding: try JSONEncoder().encode(access), as: UTF8.self)
            let me = #"{"user":{"id":"u5","tenantId":"t","email":"kisi@ornek.com","name":"Kişi","role":"\#(role.rawValue)","status":"active","brandIds":["b1"],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"},"session":{"id":"s1","deviceName":"iPhone","platform":"ios","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-26T10:00:00.000Z","expiresAt":"2026-12-26T10:00:00.000Z","current":true},"access":\#(accessJSON)}"#
            let urlSession = ClientStubProtocol.session { request in
                request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)" && request.url?.path == "/api/auth/me"
                    ? (200, Data(me.utf8)) : (401, Data(#"{"error":{"code":"unauthorized","message":"no"}}"#.utf8))
            }
            let request = try #require(DebugSessionLaunch.parse(
                arguments: ["Studio", "-StudioDebugServerURL", "http://127.0.0.1:8790", "-StudioDebugSessionToken", token], environment: [:]))
            let accounts = InMemoryAccountSessionStore(nil)
            let (app, _, _) = await ClientTestKit.app(session: nil, me: nil, accounts: accounts)
            try await app.applyDebugLaunch(request, urlSession: urlSession)
            let saved = try #require(try accounts.load())
            #expect(saved.role == role)
            #expect(saved.userId == "u5")
            #expect(saved.access?.brands.map(\.id) == access.brands.map(\.id))
            #expect(app.surface.kind == (role == .client ? .client : .admin))
        }
    }
    #endif
}
