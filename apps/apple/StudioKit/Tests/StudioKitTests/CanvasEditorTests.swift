import Foundation
import Testing
@testable import StudioKit

/// The phone canvas editor's rules outside the page: drafts kept on the phone, the Mac's lock
/// rule (edit-lock.ts), the page's state as the chrome reads it.
@Suite("Canvas editor (iPhone)")
struct CanvasEditorTests {
    private func store() -> CanvasDraftStore {
        CanvasDraftStore(directory: FileManager.default.temporaryDirectory.appending(path: "drafts-\(UUID().uuidString)"))
    }

    @Test func keepsOneDraftPerPostAndReadsItBack() throws {
        let drafts = store()
        let meta = CanvasDraftStore.Meta(contentId: "content_01", baseVersion: 3, baseVersionId: "v3", savedAt: 1_796_000_000_000,
                                         baseHash: "a", docHash: "b")
        try drafts.save(meta, bundle: Data([1, 2, 3]))
        let loaded = try #require(try drafts.load("content_01"))
        #expect(loaded.meta == meta)
        #expect(loaded.bundle == Data([1, 2, 3]))
        // Replaced, not added.
        var newer = meta
        newer.savedAt += 1
        try drafts.save(newer, bundle: Data([9]))
        #expect(drafts.list().count == 1)
        #expect(drafts.meta("content_01")?.savedAt == newer.savedAt)
        try drafts.remove("content_01")
        #expect(try drafts.load("content_01") == nil)
        #expect(drafts.list().isEmpty)
    }

    @Test func refusesIdsThatLeaveTheFolder() {
        let drafts = store()
        #expect(CanvasDraftStore.isValidId("01JABC-de_f"))
        #expect(!CanvasDraftStore.isValidId("../x"))
        #expect(!CanvasDraftStore.isValidId("a/b"))
        #expect(!CanvasDraftStore.isValidId(""))
        #expect(!CanvasDraftStore.isValidId("ç"))
        #expect(throws: CanvasDraftStore.StoreError.badId) {
            try drafts.save(.init(contentId: "../../etc", baseVersion: 1, baseVersionId: nil, savedAt: 0, baseHash: nil, docHash: nil),
                            bundle: Data())
        }
    }

    @Test func aHalfWrittenDraftIsNone() throws {
        let drafts = store()
        try FileManager.default.createDirectory(at: drafts.directory, withIntermediateDirectories: true)
        try Data([1]).write(to: drafts.directory.appending(path: "c1.wecra"))
        #expect(try drafts.load("c1") == nil)
        #expect(drafts.meta("c1") == nil)
    }

    @Test func locksAsTheMacDoes() {
        func lock(_ status: ContentStatus, shown: Int? = 2, current: Int? = 2, busy: Bool = false, unlocked: Bool = false) -> CanvasEditLock.Kind? {
            CanvasEditLock.of(status: status, shownVersion: shown, currentVersion: current, busy: busy, unlocked: unlocked)?.kind
        }
        #expect(lock(.draft) == nil)
        #expect(lock(.inReview) == nil)
        #expect(lock(.failed) == nil)
        #expect(lock(.published) == .published)
        #expect(lock(.published, unlocked: true) == .published)
        #expect(lock(.publishing) == .publishing)
        #expect(lock(.draft, busy: true) == .busy)
        #expect(lock(.draft, shown: 1, current: 2) == .oldVersion)
        #expect(lock(.approved) == .approval)
        #expect(lock(.scheduled) == .approval)
        #expect(lock(.approved, unlocked: true) == nil)
        #expect(CanvasEditLock.of(status: .approved, shownVersion: 2, currentVersion: 2, busy: false, unlocked: false)?.canUnlock == true)
        #expect(CanvasEditLock.of(status: .published, shownVersion: 2, currentVersion: 2, busy: false, unlocked: false)?.canUnlock == false)
        #expect(CanvasEditLock.unlockWarning(status: .scheduled, schedules: ["Instagram · 4 Aralık 10:00"]).contains("iptal edilir"))
    }

    @Test func readsThePagesState() throws {
        let object: [String: Any] = [
            "phase": "ready", "version": 3, "dirty": true, "saving": false, "readOnly": false,
            "draftSavedAt": 1_796_340_856_187.0, "warnings": [], "missingFonts": ["Montserrat"],
            "missingFontMessage": "Eksik font: Montserrat", "draft": ["kind": "restored", "savedAt": 1.0, "baseVersion": 3],
            "incoming": ["version": 4], "error": NSNull(), "saveError": NSNull(),
        ]
        let state = try #require(CanvasEditorState(object: object))
        #expect(state.isReady)
        #expect(state.dirty)
        #expect(state.draft?.kind == "restored")
        #expect(state.incoming?.version == 4)
        #expect(state.missingFonts == ["Montserrat"])
        #expect(state.statusLine().hasPrefix("Kaydedilmedi · taslak "))
        #expect(CanvasEditorState(phase: "loading").statusLine() == "Tasarım açılıyor…")
        #expect(CanvasEditorState(phase: "ready", version: 2, readOnly: true).statusLine() == "v2 · salt okunur")

        let layers = CanvasLayer.list([
            ["id": "1:2", "name": "Kare 1", "type": "FRAME", "visible": true, "locked": false, "depth": 0, "slide": 1],
            ["id": "1:3", "name": "Başlık", "type": "TEXT", "visible": true, "locked": false, "characters": "Merhaba", "depth": 1, "slide": 1],
        ])
        #expect(layers.count == 2)
        #expect(layers[0].isSlide)
        #expect(layers[1].isText)
        #expect(layers[1].symbol == "textformat")
    }
}
