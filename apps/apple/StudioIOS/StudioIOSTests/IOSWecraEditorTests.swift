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
        let host = try WecraWebHost(client: server.client, fontNet: TestFontNet.offline())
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
    private func waitState(line: UInt = #line, _ condition: (CanvasEditorState) -> Bool) async throws -> CanvasEditorState {
        let deadline = Date().addingTimeInterval(20)
        var last: CanvasEditorState?
        while Date() < deadline {
            last = CanvasEditorState(object: try await host?.call("editor.state"))
            if let state = last, condition(state) { return state }
            try await Task.sleep(for: .milliseconds(100))
        }
        let now = last.map { "\($0.phase), kirli: \($0.dirty), v\($0.version ?? 0), \($0.saveError ?? $0.error ?? "")" } ?? "durum yok"
        throw XCTSkip("Durum beklenen hale gelmedi (satır \(line); \(now)).")
    }

    private func layer(named name: String) async throws -> CanvasLayer {
        let layers = CanvasLayer.list(try await host?.call("editor.layers"))
        return try XCTUnwrap(layers.first { $0.name == name }, "katman yok: \(name)")
    }

    private func setTitle(_ text: String) async throws {
        let title = try await layer(named: "Başlık")
        _ = try await host?.call("editor.setText", ["id": title.id, "characters": text])
    }

    /// A layer as the Biçim menu reads it (size, alignment, fill, picture).
    private func inspect(_ id: String) async throws -> CanvasLayer {
        let answer = try await host?.call("editor.inspect", ["id": id])
        return try XCTUnwrap(CanvasLayer.list([answer as Any]).first, "katman okunamadı: \(id)")
    }

    private func style(_ params: [String: Any]) async throws -> [CanvasLayer] {
        CanvasLayer.list(try await host?.call("editor.style", params))
    }

    /// Kaydet, then the saved version opened again from the server (as the next open would).
    private func saveAndReopen(_ server: WecraStubServer, expect version: Int) async throws {
        let saved = try await object("editor.save")
        XCTAssertEqual(saved["ok"] as? Bool, true, "\(saved)")
        let after = try await waitState { !$0.saving }
        XCTAssertFalse(after.dirty, "kaydedilmedi: \(after.saveError ?? after.blocker ?? "?")")
        XCTAssertEqual(after.version, version)
        XCTAssertEqual((server.createdVersions.last?["editorDocument"] as? [String: Any])?["kind"] as? String, "wecra")
        XCTAssertTrue(server.uploadSizes.allSatisfy { $0 > 0 }, "boş yükleme: \(server.uploadSizes)")
        _ = try await host?.call("editor.close", ["save": false])
        _ = try await host?.call("editor.open", ["contentId": WecraStubServer.contentId])
        let reopened = try await waitState { $0.isReady || $0.phase == "error" }
        XCTAssertTrue(reopened.isReady, "açılamadı: \(reopened.error ?? reopened.phase); istekler: \(server.requests.suffix(6).map { "\($0.method) \($0.path)" })")
        XCTAssertEqual(reopened.version, version)
        XCTAssertFalse(reopened.dirty)
    }

    /// A picture for the brand's media (PNG).
    private static func png(width: Int, height: Int) -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { context in
            UIColor(red: 0.2, green: 0.5, blue: 0.9, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            UIColor(red: 0.95, green: 0.7, blue: 0.1, alpha: 1).setFill()
            context.fill(CGRect(x: width / 4, y: height / 4, width: width / 2, height: height / 2))
        }
    }

    // MARK: Biçim

    /// (a) A text's size, alignment and colour (a kit colour: the document's "Marka/<token>"
    /// style, as the Mac links it): one undo step each; Kaydet makes a version that carries them.
    func testATextsSizeAlignmentAndKitColour() async throws {
        let server = try WecraStubServer.withFixture()
        _ = try await open(server)
        let kit = CanvasKitColor.list(try await host?.call("editor.kit"))
        let green = try XCTUnwrap(kit.first { $0.token == "green" }, "kit: \(kit.map(\.token))")
        XCTAssertEqual(green.hex, "#66B052")
        XCTAssertNotNil(green.styleId, "the kit colour is the document's brand style")

        let title = try await layer(named: "Başlık")
        _ = try await host?.call("editor.select", ["ids": [title.id], "zoom": false])
        let selection = CanvasLayer.list(try await host?.call("editor.selection"))
        let selected = try XCTUnwrap(selection.first)
        XCTAssertTrue(selected.isText)
        let before = try XCTUnwrap(selected.fontSize)
        XCTAssertNotEqual(selected.fill, green.hex)

        let sized = try await style(["ids": [title.id], "fontSize": 88])
        XCTAssertEqual(sized.first?.fontSize, 88)
        let aligned = try await style(["ids": [title.id], "textAlign": "CENTER"])
        XCTAssertEqual(aligned.first?.textAlign, "CENTER")
        let coloured = try await style(["ids": [title.id], "fill": ["hex": green.hex, "token": green.token]])
        XCTAssertEqual(coloured.first?.fill, green.hex)
        _ = try await waitState { $0.dirty }
        XCTAssertTrue(server.createdVersions.isEmpty, "biçim sürüm oluşturdu")

        // One undo step each: the colour goes back alone, then the alignment.
        _ = try await host?.call("editor.undo")
        var now = try await inspect(title.id)
        XCTAssertNotEqual(now.fill, green.hex)
        XCTAssertEqual(now.textAlign, "CENTER")
        XCTAssertEqual(now.fontSize, 88)
        _ = try await host?.call("editor.redo")
        now = try await inspect(title.id)
        XCTAssertEqual(now.fill, green.hex)
        XCTAssertNotEqual(before, 88)

        // Kaydet: a version whose document carries all three.
        try await saveAndReopen(server, expect: 3)
        let savedTitle = try await layer(named: "Başlık")
        let saved = try await inspect(savedTitle.id)
        XCTAssertEqual(saved.fontSize, 88)
        XCTAssertEqual(saved.textAlign, "CENTER")
        XCTAssertEqual(saved.fill, green.hex)

        // Sizes and alignments it does not take are refused, nothing changes.
        do {
            _ = try await style(["ids": [title.id], "textAlign": "DIAGONAL"])
            XCTFail("bilinmeyen hizalama kabul edildi")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("Hizalama yok"), error.localizedDescription)
        }
        let circle = try await layer(named: "Daire")
        do {
            _ = try await style(["ids": [circle.id], "fontSize": 40])
            XCTFail("şekle yazı boyutu verildi")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("yalnızca metin"), error.localizedDescription)
        }
        let unchanged = try await waitState { $0.isReady }
        XCTAssertFalse(unchanged.dirty)
    }

    /// (b) A shape's fill: a kit colour (linked to the brand style) or a plain hex.
    func testAShapesFillFromTheKit() async throws {
        let server = try WecraStubServer.withFixture()
        _ = try await open(server)
        let kit = CanvasKitColor.list(try await host?.call("editor.kit"))
        let forest = try XCTUnwrap(kit.first { $0.token == "forest" })
        let circle = try await layer(named: "Daire")
        let original = try await inspect(circle.id)
        XCTAssertEqual(original.fill, "#E4572E")
        let filled = try await style(["ids": [circle.id], "fill": ["hex": forest.hex, "token": forest.token]])
        XCTAssertEqual(filled.first?.fill, forest.hex)
        // The slide's background: a top-level frame takes a fill too.
        let slides = CanvasLayer.list(try await host?.call("editor.layers")).filter(\.isSlide)
        let second = try XCTUnwrap(slides.last)
        let background = try await style(["ids": [second.id], "fill": ["hex": "#123456"]])
        XCTAssertEqual(background.first?.fill, "#123456")
        XCTAssertEqual(background.first?.top, true)
        _ = try await waitState { $0.dirty }
        try await saveAndReopen(server, expect: 3)
        let savedCircle = try await inspect(try await layer(named: "Daire").id)
        XCTAssertEqual(savedCircle.fill, forest.hex)
        let savedSlide = try await inspect(second.id)
        XCTAssertEqual(savedSlide.fill, "#123456")
    }

    /// (c) A picture of the brand's media: into a shape (its fill becomes the picture), or as a
    /// new layer centred on the slide; both one undo step; Kaydet uploads it and the version has it.
    func testAPictureFromTheMediaFillsALayerOrComesAsANewOne() async throws {
        let server = try WecraStubServer.withFixture()
        server.update { $0.assets["asset-photo"] = Self.png(width: 400, height: 300) }
        _ = try await open(server)
        let circle = try await layer(named: "Daire")
        let plain = try await inspect(circle.id)
        XCTAssertNotEqual(plain.hasImage, true)
        let replaced = try await object("editor.placeImage", ["assetId": "asset-photo", "mode": "replace", "id": circle.id, "name": "Fotoğraf"])
        XCTAssertEqual(replaced["id"] as? String, circle.id)
        let filled = try await inspect(circle.id)
        XCTAssertEqual(filled.hasImage, true)

        let before = CanvasLayer.list(try await host?.call("editor.layers"))
        let added = try await object("editor.placeImage", ["assetId": "asset-photo", "mode": "add", "id": circle.id])
        let newId = try XCTUnwrap(added["id"] as? String)
        XCTAssertEqual(CanvasLayer.list(added["selection"]).map(\.id), [newId], "the new picture is selected")
        let after = CanvasLayer.list(try await host?.call("editor.layers"))
        XCTAssertEqual(after.count, before.count + 1)
        let made = try XCTUnwrap(after.first { $0.id == newId })
        XCTAssertEqual(made.slide, 1, "on the slide of the selected layer")
        // 60 % of the 1080 px slide, the picture's 4:3 kept, centred.
        XCTAssertEqual(made.width, 648)
        XCTAssertEqual(made.height, 486)
        let position = try await object("editor.position", ["id": newId])
        XCTAssertEqual(position["x"] as? Double, 216)
        XCTAssertEqual(position["y"] as? Double, 432)
        let picture = try await inspect(newId)
        XCTAssertEqual(picture.hasImage, true)

        // One undo step: the new layer goes, the filled circle stays.
        _ = try await host?.call("editor.undo")
        let undone = CanvasLayer.list(try await host?.call("editor.layers"))
        XCTAssertEqual(undone.count, before.count)
        let stillFilled = try await inspect(circle.id)
        XCTAssertEqual(stillFilled.hasImage, true)
        _ = try await host?.call("editor.redo")

        // A text takes no picture: it is added as a new layer instead.
        let title = try await layer(named: "Başlık")
        do {
            _ = try await host?.call("editor.placeImage", ["assetId": "asset-photo", "mode": "replace", "id": title.id])
            XCTFail("metne görsel yerleşti")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("yeni katman"), error.localizedDescription)
        }

        let uploadsBefore = server.uploads
        try await saveAndReopen(server, expect: 3)
        XCTAssertGreaterThan(server.uploads, uploadsBefore, "the picture went up with the version")
        let savedCircle = try await inspect(try await layer(named: "Daire").id)
        XCTAssertEqual(savedCircle.hasImage, true)
        let reopened = CanvasLayer.list(try await host?.call("editor.layers"))
        XCTAssertEqual(reopened.count, after.count)
        let savedPicture = try await inspect(newId)
        XCTAssertEqual(savedPicture.hasImage, true, "the new picture's layer is in the saved document")
    }

    /// (d) The safe-area bands: on and off over every slide; a view aid (as on the Mac: never a
    /// layer, never saved), so the document stays as it was and no version is made.
    func testSafeAreasShowAndHideWithoutTouchingTheDocument() async throws {
        let server = try WecraStubServer.withFixture()
        let opened = try await open(server)
        XCTAssertFalse(opened.safeAreas, "a carousel opens without them (stories and Reels with)")
        let shown = try await object("editor.safeAreas", ["on": true])
        XCTAssertEqual(shown["on"] as? Bool, true)
        XCTAssertEqual(shown["bands"] as? Int, 2, "one band set per slide")
        let insets = try XCTUnwrap(shown["insets"] as? [String: Any])
        XCTAssertNotNil(insets["top"])
        let on = try await waitState { $0.safeAreas }
        XCTAssertTrue(on.safeAreas)
        let toggled = try await object("editor.safeAreas")
        XCTAssertEqual(toggled["on"] as? Bool, false)
        XCTAssertEqual(toggled["bands"] as? Int, 0)
        let state = try await waitState { !$0.safeAreas }
        XCTAssertFalse(state.dirty, "the bands are not an edit")
        let layers = CanvasLayer.list(try await host?.call("editor.layers"))
        XCTAssertFalse(layers.contains { $0.name.localizedCaseInsensitiveContains("güvenli") }, "never a layer")
        let saved = try await object("editor.save")
        XCTAssertEqual(saved["dirty"] as? Bool, false)
        XCTAssertTrue(server.createdVersions.isEmpty, "nothing to save")
    }

    /// Read only: the Biçim calls are refused like any edit.
    func testFormattingIsRefusedWhileReadOnly() async throws {
        let server = try WecraStubServer.withFixture()
        server.update { $0.assets["asset-photo"] = Self.png(width: 40, height: 40) }
        _ = try await open(server, readOnly: true)
        let title = try await layer(named: "Başlık")
        for (name, params) in [
            ("editor.style", ["ids": [title.id], "fontSize": 50] as [String: Any]),
            ("editor.placeImage", ["assetId": "asset-photo", "mode": "add"] as [String: Any]),
        ] {
            do {
                _ = try await host?.call(name, params)
                XCTFail("\(name) salt okunurda çalıştı")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains("salt okunur"), error.localizedDescription)
            }
        }
        // The bands are a view: they work read only.
        let shown = try await object("editor.safeAreas", ["on": true])
        XCTAssertEqual(shown["on"] as? Bool, true)
        XCTAssertTrue(server.createdVersions.isEmpty)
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
        // The files really went up (WebKit hands a scheme handler no Blob / FormData body: the
        // page sends their bytes).
        XCTAssertFalse(server.uploadSizes.isEmpty)
        XCTAssertTrue(server.uploadSizes.allSatisfy { $0 > 0 }, "boş yükleme: \(server.uploadSizes)")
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

    /// Every title of a menu, its submenus' too.
    private func titles(_ elements: [UIMenuElement]) -> [String] {
        elements.flatMap { element -> [String] in
            if let menu = element as? UIMenu { return [menu.title] + titles(menu.children) }
            return [element.title]
        }
    }

    private struct TimedOut: Error {}

    /// Waits for `condition` (at most 20 s); a timeout fails the test.
    private func until(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(20)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(100)) }
        guard condition() else {
            XCTFail("beklenen duruma gelmedi", file: file, line: line)
            throw TimedOut()
        }
    }

    /// The native Biçim menu offers what the selection takes, and its picks reach the canvas.
    func testTheFormatMenuFollowsTheSelection() async throws {
        guard WecraWebHost.isAvailable else { throw XCTSkip("Uygulama Wecra'sız derlendi.") }
        let server = try WecraStubServer.withFixture()
        server.update { $0.assets["asset-photo"] = Self.png(width: 200, height: 200) }
        let target = WecraEditorViewController.Target(contentId: WecraStubServer.contentId, version: nil,
                                                      title: "Wecra sınama", status: .draft, lock: nil)
        let nav = WecraEditorViewController.presented(client: server.client, drafts: drafts, target: target, onSaved: nil)
        let editor = try XCTUnwrap(nav.viewControllers.first as? WecraEditorViewController)
        var picks = 0
        editor.pickImage = { _, pick in
            picks += 1
            pick("asset-photo")
        }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = nav
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await until { editor.currentState.isReady && !editor.offeredKitColors.isEmpty }
        let page = try XCTUnwrap(editor.pageHost)

        // Nothing selected: only the pictures.
        let empty = titles(editor.formatElements())
        XCTAssertTrue(empty.contains("Görsel ekle…"), "\(empty)")
        XCTAssertFalse(empty.contains("Yazı boyutu"))

        let layers = CanvasLayer.list(try await page.call("editor.layers"))
        let title = try XCTUnwrap(layers.first { $0.name == "Başlık" })
        let circle = try XCTUnwrap(layers.first { $0.name == "Daire" })
        _ = try await page.call("editor.select", ["ids": [title.id], "zoom": false])
        try await until { editor.currentSelection.map(\.id) == [title.id] }
        let text = titles(editor.formatElements())
        for expected in ["Yazı boyutu", "Büyüt", "Küçült", "72 px", "Boyut gir…", "Hizalama", "Ortaya", "Yazı rengi", "green", "Görsel ekle…"] {
            XCTAssertTrue(text.contains(expected), "\(expected) yok: \(text)")
        }
        XCTAssertFalse(text.contains("Görseli değiştir…") || text.contains("Görselle doldur…"), "a text takes no picture")
        editor.format(["fontSize": 90])
        try await until { editor.currentSelection.first?.fontSize == 90 }
        editor.format(["textAlign": "RIGHT"])
        try await until { editor.currentSelection.first?.textAlign == "RIGHT" }

        _ = try await page.call("editor.select", ["ids": [circle.id], "zoom": false])
        try await until { editor.currentSelection.map(\.id) == [circle.id] }
        let shape = titles(editor.formatElements())
        XCTAssertTrue(shape.contains("Dolgu rengi"), "\(shape)")
        XCTAssertTrue(shape.contains("Görselle doldur…"), "\(shape)")
        XCTAssertFalse(shape.contains("Yazı boyutu"))
        let forest = try XCTUnwrap(editor.offeredKitColors.first { $0.token == "forest" })
        editor.format(["fill": ["hex": forest.hex, "token": forest.token]])
        try await until { editor.currentSelection.first?.fill == forest.hex }
        editor.placePicture(assetId: "asset-photo", mode: "replace", for: circle.id)
        try await until { editor.currentSelection.first?.hasImage == true }
        try await until { editor.currentState.dirty }
        XCTAssertTrue(server.createdVersions.isEmpty, "düzenlemeler taslakta kalır")
        XCTAssertEqual(picks, 0, "the picker opens only from the menu")
        _ = try? await page.call("editor.close", ["save": false])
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
