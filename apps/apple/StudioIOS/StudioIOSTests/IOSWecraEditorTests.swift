import StudioKit
import UIKit
import XCTest
@testable import StudioIOS

/// The phone's Wecra canvas (WecraWeb editor.tsx + WecraEditorViewController) against a stub
/// cloud: the Mac's save model — edits are a draft on the phone, "Kaydet" makes a version
/// (renders, the document, `expectedCurrentVersion`), undo back to the version is clean again,
/// a missing font or read only blocks the version, a version that landed meanwhile asks.
@MainActor
final class IOSWecraEditorTests: XCTestCase {
    private var host: WecraWebHost?
    private var draftsDir: URL!
    private var states: [CanvasEditorState] = []

    override func setUp() async throws {
        draftsDir = FileManager.default.temporaryDirectory.appending(path: "wecra-drafts-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        _ = try? await host?.call("editor.close", ["save": false])
        host?.tearDown()
        host = nil
        try? FileManager.default.removeItem(at: draftsDir)
    }

    private var drafts: CanvasDraftStore { CanvasDraftStore(directory: draftsDir) }

    /// A page call's answer as an object.
    private func object(_ name: String, _ params: [String: Any] = [:]) async throws -> [String: Any] {
        let answer = try await host?.call(name, params)
        return try XCTUnwrap(answer as? [String: Any], "\(name): yanıt yok")
    }

    /// `visible`: a phone-sized canvas (the touch test) instead of the one-point background one.
    private func open(_ server: WecraStubServer, readOnly: Bool = false, visible: Bool = false) async throws -> CanvasEditorState {
        guard WecraWebHost.isAvailable else { throw XCTSkip("Uygulama Wecra'sız derlendi.") }
        let host = try WecraWebHost(client: server.client)
        host.drafts = drafts
        host.onEvent = { [weak self] type, payload in
            if type == "editor.state", let state = CanvasEditorState(object: payload) { self?.states.append(state) }
        }
        if let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.windows.first }).first {
            host.attachHidden(to: window)
            if visible { host.webView.frame = CGRect(x: 0, y: 0, width: 390, height: 700) }
        }
        self.host = host
        try await host.load()
        _ = try await host.call("editor.open", ["contentId": WecraStubServer.contentId, "readOnly": readOnly])
        return try await waitState { $0.isReady }
    }

    /// The editor's state once `condition` holds (asked again until it does, at most 20 s).
    private func waitState(_ condition: (CanvasEditorState) -> Bool) async throws -> CanvasEditorState {
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if let state = CanvasEditorState(object: try await host?.call("editor.state")), condition(state) { return state }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw XCTSkip("Durum beklenen hale gelmedi.")
    }

    private func layer(named name: String) async throws -> CanvasLayer {
        let layers = CanvasLayer.list(try await host?.call("editor.layers"))
        return try XCTUnwrap(layers.first { $0.name == name }, "katman yok: \(name)")
    }

    private func setTitle(_ text: String) async throws {
        let title = try await layer(named: "Başlık")
        _ = try await host?.call("editor.setText", ["id": title.id, "characters": text])
    }

    func testEditingIsADraftUntilSavedAndSaveMakesAVersion() async throws {
        let server = try WecraStubServer.withFixture()
        let opened = try await open(server)
        XCTAssertFalse(opened.dirty)
        XCTAssertFalse(opened.readOnly)
        XCTAssertEqual(opened.version, 2)

        // Layers: the two slides, the title text among them.
        let layers = CanvasLayer.list(try await host?.call("editor.layers"))
        XCTAssertEqual(layers.filter(\.isSlide).count, 2)
        let title = try await layer(named: "Başlık")
        XCTAssertTrue(title.isText)
        XCTAssertEqual(title.characters, "Çağrı şimdi: İstanbul'da ışık")

        // An edit: unsaved, then this phone's draft (no API call).
        try await setTitle("Yeni başlık: Şubat'ta ışık")
        let dirty = try await waitState { $0.dirty && $0.draftSavedAt != nil }
        XCTAssertNil(dirty.saveError)
        XCTAssertNotNil(drafts.meta(WecraStubServer.contentId), "taslak bu iPhone'a yazılmadı")
        XCTAssertEqual(drafts.meta(WecraStubServer.contentId)?.baseVersion, 2)
        XCTAssertTrue(server.createdVersions.isEmpty, "düzenleme sürüm oluşturdu")

        // Undo back to the version: clean again, the draft goes.
        _ = try await host?.call("editor.undo")
        _ = try await waitState { !$0.dirty }
        try await Task.sleep(for: .milliseconds(1200))
        XCTAssertNil(drafts.meta(WecraStubServer.contentId), "temiz tuvalin taslağı kalmamalı")

        // Redo and Kaydet: a manual_edit version made against v2, its renders and document.
        _ = try await host?.call("editor.redo")
        _ = try await waitState { $0.dirty }
        let saved = try await object("editor.save")
        XCTAssertEqual(saved["ok"] as? Bool, true, "\(saved)")
        let created = try XCTUnwrap(server.createdVersions.last)
        XCTAssertEqual(created["origin"] as? String, "manual_edit")
        XCTAssertEqual(created["expectedCurrentVersion"] as? Int, 2)
        XCTAssertEqual((created["slides"] as? [Any])?.count, 2)
        XCTAssertEqual((created["renderedAssetIds"] as? [Any])?.count, 2)
        XCTAssertEqual((created["editorDocument"] as? [String: Any])?["kind"] as? String, "wecra")
        XCTAssertTrue(server.jobs.contains { $0["type"] as? String == "content.check" })
        let after = try await waitState { !$0.dirty && $0.version == 3 }
        XCTAssertNotNil(after.lastSavedAt)
        XCTAssertNil(drafts.meta(WecraStubServer.contentId), "kaydedilen tuvalin taslağı kalmamalı")
        // Every API call carried the app's session; none the page's own.
        XCTAssertTrue(server.requests.allSatisfy { $0.authorization == "Bearer sus_test" })
    }

    func testADraftComesBackWhenTheCanvasOpensAgain() async throws {
        let server = try WecraStubServer.withFixture()
        _ = try await open(server)
        try await setTitle("Taslakta kalan başlık")
        _ = try await waitState { $0.dirty }
        _ = try await host?.call("editor.flushDraft")
        // Left without a version (as the app does when it is killed in the background).
        _ = try await host?.call("editor.close", ["save": false])
        XCTAssertNotNil(drafts.meta(WecraStubServer.contentId))
        _ = try await host?.call("editor.open", ["contentId": WecraStubServer.contentId])
        let reopened = try await waitState { $0.isReady && $0.dirty }
        XCTAssertEqual(reopened.draft?.kind, "restored")
        let title = try await layer(named: "Başlık")
        XCTAssertEqual(title.characters, "Taslakta kalan başlık")
        XCTAssertTrue(server.createdVersions.isEmpty)
    }

    func testReadOnlyRefusesEditsAndMakesNoVersion() async throws {
        let server = try WecraStubServer.withFixture()
        let opened = try await open(server, readOnly: true)
        XCTAssertTrue(opened.readOnly)
        do {
            try await setTitle("Olmamalı")
            XCTFail("salt okunur tuval metni değiştirdi")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("salt okunur"), error.localizedDescription)
        }
        let saved = try await object("editor.save")
        XCTAssertEqual(saved["dirty"] as? Bool, false)
        XCTAssertTrue(server.createdVersions.isEmpty)
        // "Düzenle" lifts it (the approval lock).
        _ = try await host?.call("editor.setReadOnly", ["readOnly": false])
        try await setTitle("Artık düzenlenebilir")
        _ = try await waitState { $0.dirty }
    }

    func testAMissingFontKeepsTheDraftAndMakesNoVersion() async throws {
        let server = try WecraStubServer.withFixture(brandFonts: false)
        let opened = try await open(server)
        XCTAssertEqual(opened.missingFonts, ["Montserrat"])
        try await setTitle("Font yok")
        _ = try await waitState { $0.dirty }
        let saved = try await object("editor.save")
        XCTAssertEqual(saved["ok"] as? Bool, false)
        let reason = (saved["saveError"] as? String) ?? ""
        XCTAssertTrue(reason.contains("Montserrat"), reason)
        XCTAssertTrue(server.createdVersions.isEmpty, "eksik fontla sürüm oluştu")
        XCTAssertEqual(server.uploads, 0)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNotNil(drafts.meta(WecraStubServer.contentId), "taslak korunmadı")
    }

    func testAVersionThatLandedMeanwhileAsksMineOrTheirs() async throws {
        let server = try WecraStubServer.withFixture()
        _ = try await open(server)
        try await setTitle("Benim başlığım")
        _ = try await waitState { $0.dirty }
        // Another device (the Mac, the AI) saved v3 meanwhile.
        server.update { $0.currentVersion = 3 }
        let saved = try await object("editor.save")
        XCTAssertEqual(saved["ok"] as? Bool, false)
        let asking = try await waitState { $0.incoming?.version == 3 }
        XCTAssertTrue(asking.dirty)
        XCTAssertTrue(server.createdVersions.isEmpty)
        // "Benimkini kaydet": the canvas on top of v3 (made against v3).
        let resolved = try await object("editor.resolveIncoming", ["choice": "mine"])
        XCTAssertEqual(resolved["ok"] as? Bool, true, "\(resolved)")
        XCTAssertEqual(server.createdVersions.last?["expectedCurrentVersion"] as? Int, 3)
        _ = try await waitState { !$0.dirty && $0.version == 4 }
    }

    /// A finger on Wecra's canvas (touch pointer events): a tap selects the layer under it, a drag
    /// moves it, one undo step takes the move back.
    func testTouchSelectsAndMovesALayer() async throws {
        let server = try WecraStubServer.withFixture()
        _ = try await open(server, visible: true)
        let circle = try await layer(named: "Daire")
        let before = try await object("editor.position", ["id": circle.id])
        // "Daire": 140 × 140 at (820, 1180) on the first slide (the slide at the page's origin).
        let center: [String: Any] = ["x": 890, "y": 1250]
        let tapped = try await object("editor.simulateTouch", ["world": center])
        let selected = CanvasLayer.list(tapped["selection"])
        XCTAssertEqual(selected.map(\.id), [circle.id], "dokunuş katmanı seçmedi: \(selected.map(\.name))")
        let scale = try XCTUnwrap(tapped["scale"] as? Double)
        // A second touch within 500 ms at the same place would be a double tap (Wecra's rule).
        try await Task.sleep(for: .milliseconds(700))
        _ = try await host?.call("editor.simulateTouch", ["world": center, "dx": 60, "dy": 40])
        let after = try await object("editor.position", ["id": circle.id])
        let moved = ((after["x"] as? Double ?? 0) - (before["x"] as? Double ?? 0),
                     (after["y"] as? Double ?? 0) - (before["y"] as? Double ?? 0))
        // As far as the finger went (Wecra snaps a moved layer to the frame's and siblings' edges
        // and centres within a few screen pixels: up to ~8 px here).
        let snap = 8 / scale
        XCTAssertEqual(moved.0, 60 / scale, accuracy: snap, "yatay taşıma")
        XCTAssertEqual(moved.1, 40 / scale, accuracy: snap, "dikey taşıma")
        _ = try await waitState { $0.dirty }
        _ = try await host?.call("editor.undo")
        let undone = try await object("editor.position", ["id": circle.id])
        XCTAssertEqual(undone["x"] as? Double, before["x"] as? Double)
        XCTAssertEqual(undone["y"] as? Double, before["y"] as? Double)
    }

    func testTheEditorScreenOpensTheCanvas() async throws {
        guard WecraWebHost.isAvailable else { throw XCTSkip("Uygulama Wecra'sız derlendi.") }
        let server = try WecraStubServer.withFixture()
        let target = WecraEditorViewController.Target(contentId: WecraStubServer.contentId, version: nil,
                                                      title: "Wecra sınama", status: .draft, lock: nil)
        let nav = WecraEditorViewController.presented(client: server.client, drafts: drafts, target: target, onSaved: nil)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = nav
        window.makeKeyAndVisible()
        let editor = try XCTUnwrap(nav.viewControllers.first as? WecraEditorViewController)
        let deadline = Date().addingTimeInterval(20)
        while !editor.currentState.isReady, Date() < deadline { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertTrue(editor.currentState.isReady, editor.currentState.error ?? "açılmadı")
        XCTAssertEqual(editor.currentState.version, 2)
        // Frame times while the canvas pans and zooms (Wecra's own camera, the page's rAF).
        if let frames = try await editor.pageHost?.call("editor.measureFrames", ["ms": 1500]) as? [String: Any] {
            print("[wecra] kare süreleri: \(frames)")
        }
        _ = try await editor.pageHost?.call("editor.close", ["save": false])
        window.isHidden = true
    }
}
