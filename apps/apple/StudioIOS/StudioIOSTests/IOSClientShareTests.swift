import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// "Müşteriye gönder" on the iPhone (2026-11-29): who sees the menus, what sending, a verbal
/// approval and a withdrawal do to the card, the bulk send's result, the live refresh on
/// `client-shares`, the tile labels, the schedule sheet's warning, and the customer's side
/// ("Onay bekleyenler" only for approval, "Onaylandı (sözlü)").

@MainActor
private func ownerApp() async -> (IOSAppModel, SampleBackend) {
    let backend = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
    let defaults = UserDefaults(suiteName: "studio.ios.share.\(UUID().uuidString)")!
    let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(), useSampleData: true)
    let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend, notifier: IOSNotifier(delivering: .silent))
    app.autoRetry = false
    await app.load()
    await app.posts.load()
    ClientTestKit.retained.append(app)
    return (app, backend)
}

@MainActor
private func waitUntil(_ condition: () -> Bool, timeout: Double = 3) async {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() && Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
}

private func titles(_ menu: UIMenu?) -> [String] {
    menu?.children.compactMap { ($0 as? UIAction)?.title } ?? []
}

private func card(brand: EntityID, share: ContentClientShare? = nil, version: Bool = true) -> PostCard {
    PostCard(content: Content(
        id: "p-\(brand)", brandId: brand, type: .post, title: "Kasım", status: .draft, targetPlatforms: [.instagram], caption: "",
        currentVersion: version ? ContentVersionRef(id: "v", version: 1, contentHash: String(repeating: "a", count: 64)) : nil,
        createdAt: Date(), updatedAt: Date(), clientShare: share))
}

@MainActor
@Suite("Müşteriye gönder (iPhone)", .serialized)
struct IOSClientShareTests {
    // MARK: Who sees the menus

    @Test func theOwnerSeesTheCustomerEntries() async {
        let (app, _) = await ownerApp()
        let actions = PostActions(app: app, host: UIViewController())
        #expect(titles(actions.clientShareSection(for: card(brand: "any"))) == ["Müşteriye gönder…", "Sözlü onay kaydet…"])
        let sent = card(brand: "any", share: ContentClientShare(mode: .approval, state: .pending, unansweredNotes: 1))
        #expect(titles(actions.clientShareSection(for: sent)) == ["Müşteriye tekrar gönder…", "Sözlü onay kaydet…", "Müşteri notları (1)", "Müşteriden geri çek…"])
        // The "…" menu of the opened post carries them too.
        let menu = actions.menu(for: sent, source: nil)
        let all = menu.children.flatMap { ($0 as? UIMenu)?.children ?? [] }.compactMap { ($0 as? UIAction)?.title }
        #expect(all.contains("Müşteriye tekrar gönder…") && all.contains("Müşteriden geri çek…"))
    }

    @Test func anAdminOnlyOnItsOwnBrand() async {
        let (app, _, _) = await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                                                 me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess))
        #expect(app.surface.isAdmin)
        let actions = PostActions(app: app, host: UIViewController())
        #expect(actions.clientShareSection(for: card(brand: "b1")) != nil)
        #expect(actions.clientShareSection(for: card(brand: "b2")) == nil, "another brand's post")
    }

    @Test func aCustomerNeverSeesThem() async {
        let (app, _, _) = await ClientTestKit.app()
        await app.load()
        #expect(app.surface.isClient)
        let actions = PostActions(app: app, host: UIViewController())
        #expect(actions.clientShareSection(for: card(brand: "b1")) == nil)
        #expect(!app.posts.canShareWithClients)
    }

    // MARK: Calls and the card

    @Test func sendingVerbalApprovalAndWithdrawalChangeTheCard() async throws {
        let (app, backend) = await ownerApp()
        let post = try #require(app.posts.board.cards.first { $0.content.currentVersion != nil })
        #expect(app.posts.canShareWithClients)

        let (sent, failed) = await app.posts.sendToClient([post], ClientShareCreate(mode: .approval, title: "Kampanya"))
        #expect(sent == [post.id] && failed.isEmpty)
        #expect(app.posts.card(post.id)?.clientShare?.state == .pending)
        #expect(ClientShareRules.label(app.posts.card(post.id)?.clientShare)?.text == "Müşteri onayı bekliyor")

        let fresh = try #require(app.posts.card(post.id))
        #expect(await app.posts.recordVerbalApproval(fresh, note: "telefonda onayladı"))
        #expect(ClientShareRules.label(app.posts.card(post.id)?.clientShare)?.text == "Müşteri onayladı (sözlü)")

        #expect(await app.posts.withdrawClientShare(try #require(app.posts.card(post.id))))
        #expect(app.posts.card(post.id)?.clientShare == nil)
        #expect(await backend.clientShareLog == ["send-\(post.id)-approval", "verbal-\(post.id)", "withdraw-\(post.id)"])
    }

    @Test func aBulkSendSaysWhatWentAndWhatWasLeftOut() async throws {
        let (app, backend) = await ownerApp()
        let ready = Array(app.posts.board.cards.filter { $0.content.currentVersion != nil }.prefix(2))
        #expect(ready.count == 2)
        let draft = card(brand: app.currentBrandId ?? "", version: false)
        // What the bar takes: posts without a version are left out with the reason.
        let (take, skip) = ClientShareRules.bulkSendable(ready + [draft]) { app.posts.isGenerating($0) }
        #expect(take.map(\.id) == ready.map(\.id))
        #expect(skip.map(\.reason) == ["Postun henüz bir sürümü yok; önce üret."])
        // A post the server refuses ends up in the result too.
        let missing = card(brand: app.currentBrandId ?? "")
        let (sent, failed) = await app.posts.sendToClient(take + [missing], ClientShareCreate(mode: .info))
        #expect(sent.count == 2)
        #expect(failed.map(\.id) == [missing.id])
        let result = ClientBulkSendResult(mode: .info, sent: sent.count, skipped: skip + failed)
        #expect(result.headline == "2 post müşteriye bilgi için gönderildi.")
        #expect(result.skipped.count == 2)
        #expect(ClientShareResultAlert.make(result).message?.contains("Atlananlar (2):") == true)
        for post in ready { #expect(app.posts.card(post.id)?.clientShare?.mode == .info) }
        #expect(await backend.clientShareLog.filter { $0.hasSuffix("-info") }.count == 2)
    }

    @Test func theSendSheetSendsTheTitleOnlyForOnePost() async throws {
        let (app, _) = await ownerApp()
        let posts = Array(app.posts.board.cards.filter { $0.content.currentVersion != nil }.prefix(2))
        let single = ClientShareSendViewController(app: app, cards: [posts[0]])
        _ = ClientTestKit.host(UINavigationController(rootViewController: single))
        single.titleField.text = "  Kampanya  "
        single.noteView.text = ""
        #expect(single.input == ClientShareCreate(mode: .approval, title: "Kampanya"))
        let bulk = ClientShareSendViewController(app: app, cards: posts, mode: .info, bulk: true)
        _ = ClientTestKit.host(UINavigationController(rootViewController: bulk))
        bulk.titleField.text = "Gitmemeli"
        bulk.noteView.text = "Cuma"
        #expect(bulk.input == ClientShareCreate(mode: .info, message: "Cuma"))
        #expect(bulk.titleField.superview == nil, "no title field for many posts")
        #expect(single.noClientsLabel.isHidden, "the sample has no brand users to check")
    }

    // MARK: Live refresh

    @Test func clientSharesNoticeRefreshesTheCards() async throws {
        let (app, backend) = await ownerApp()
        app.changeCoalesceDelay = .milliseconds(20)
        let post = try #require(app.posts.board.cards.first { $0.content.currentVersion != nil })
        // The customer asked for changes in their app; the server announces it.
        await backend.setClientShare(ContentClientShare(mode: .approval, state: .changesRequested, decisionSource: .client, unansweredNotes: 1), for: post.id)
        app.studioChanged(StudioChange([.clientShares], brandId: app.currentBrandId))
        await waitUntil { app.posts.card(post.id)?.clientShare != nil }
        #expect(app.posts.card(post.id)?.clientShare?.state == .changesRequested)
        #expect(app.changeRefreshes.contains(.clientShares))
        // Withdrawn elsewhere (the row is gone on the server): the next notice clears it.
        await backend.setClientShare(nil, for: post.id)
        app.studioChanged(StudioChange([.clientShares], brandId: app.currentBrandId))
        await waitUntil { app.posts.card(post.id)?.clientShare == nil }
        #expect(app.posts.card(post.id)?.clientShare == nil)
        // Another brand's notice leaves this brand alone.
        let before = app.changeRefreshes.count
        app.studioChanged(StudioChange([.clientShares], brandId: "another-brand"))
        await waitUntil { app.changeRefreshes.count > before }
        #expect(app.posts.card(post.id)?.clientShare == nil)
    }

    @Test func anActionAnswerKeepsTheCustomerLabel() {
        let previous = card(brand: "b", share: ContentClientShare(mode: .approval, state: .pending)).content
        var answer = previous
        answer.clientShare = nil
        answer.status = .approved
        let merged = IOSPostsModel.keepingShare(answer, from: previous)
        #expect(merged.status == .approved && merged.clientShare?.state == .pending)
    }

    // MARK: Tiles and the schedule sheet

    @Test func tilesShowTheCustomersDecision() async {
        let (app, _) = await ownerApp()
        let cell = PostGridCell(frame: CGRect(x: 0, y: 0, width: 130, height: 173))
        cell.configure(card: card(brand: "b", share: ContentClientShare(mode: .approval, state: .pending, stale: true, unansweredNotes: 2)), images: app.images, job: nil, upload: nil)
        #expect(cell.clientLabels == ["Müşteri onayı bekliyor · 2 not", "Yeni sürüm müşteriye gitmedi"])
        #expect(cell.accessibilityLabel?.contains("Müşteri onayı bekliyor") == true)
        cell.configure(card: card(brand: "b", share: ContentClientShare(mode: .info, state: .pending, automatic: true)), images: app.images, job: nil, upload: nil)
        #expect(cell.clientLabels.isEmpty, "automatic shares carry no label on the tile")
        cell.configure(card: card(brand: "b", share: ContentClientShare(mode: .approval, state: .approved, decisionSource: .agency)), images: app.images, job: nil, upload: nil)
        #expect(cell.clientLabels == ["Müşteri onayladı (sözlü)"])
        cell.configure(card: card(brand: "b"), images: app.images, job: nil, upload: nil)
        #expect(cell.clientLabels.isEmpty)
    }

    @Test func theScheduleSheetWarnsButDoesNotBlock() async throws {
        let (app, backend) = await ownerApp()
        let post = try #require(app.posts.board.cards.first { $0.content.currentVersion != nil })
        _ = await app.posts.sendToClient([post], ClientShareCreate(mode: .approval))
        let waiting = try #require(app.posts.card(post.id))
        let sheet = ScheduleSheetViewController(app: app, session: app.posts.session(for: waiting))
        _ = ClientTestKit.host(UINavigationController(rootViewController: sheet))
        #expect(sheet.clientWarning == "Müşteri henüz onaylamadı; yine de devam edebilirsin.")
        // A verbal approval: no warning any more.
        #expect(await app.posts.recordVerbalApproval(waiting, note: nil))
        let approved = try #require(app.posts.card(post.id))
        let calm = ScheduleSheetViewController(app: app, session: app.posts.session(for: approved))
        _ = ClientTestKit.host(UINavigationController(rootViewController: calm))
        #expect(calm.clientWarning == nil)
        _ = backend
    }

    // MARK: The customer's side

    @Test func theCustomersApprovalsListOnlyApprovalsAndShowsVerbal() async {
        let fake = FakeClientBackend()
        var info = FakeClientBackend.summary("info")
        info.mode = .info
        var verbal = FakeClientBackend.summary("verbal", state: .approved)
        verbal.decisionSource = .agency
        fake.posts["b1"] = (fake.posts["b1"] ?? []) + [info, verbal]
        let model = await ClientTestKit.model(fake)
        #expect(model.awaiting.map(\.id) == ["c1"], "posts sent for information never wait")
        #expect(model.changesRequested.map(\.id) == ["c2"])
        #expect(model.post("verbal")?.stateLabel == "Onaylandı (sözlü)")
        #expect(ClientPostMapping.card(verbal).statusLabel == "Onaylandı (sözlü)")
        let chip = StateChip()
        chip.set(verbal.state, decisionSource: verbal.decisionSource)
        #expect(chip.accessibilityLabel == "Onaylandı (sözlü)")
        let row = FeedbackRow(note: ClientFeedback(id: "f", contentId: "verbal", version: 2, author: .init(kind: .agency, name: "Deniz"), kind: .approved,
                                                   body: "", mine: false, createdAt: Date()), number: nil, currentVersion: 2)
        #expect(row.accessibilityLabel?.contains("Ajans, sözlü onayı kaydetti") == true)
    }
}
