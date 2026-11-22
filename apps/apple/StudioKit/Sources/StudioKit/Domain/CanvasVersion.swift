import Foundation

/// Engine that produced a `ContentVersion` (`data-studio-engine` on `<html>`, Wecra meta /
/// `editorDocument`, or `<meta name="studio:code-record">`).
public enum StudioEngine: String, Sendable, Equatable, Hashable, CaseIterable {
    case wecra
    case html
    case svg
    case code

    public static let svgEditNote = "Bu sürüm SVG motoruyla üretildi; değişiklikler sohbetten yapılır."
    public static let codeEditNote = "Bu sürüm kod motoruyla üretildi; değişiklikler sohbetten yapılır."

    public var chatMissingNote: String {
        switch self {
        case .wecra:
            CanvasOrigin.chatMissingNote
        case .svg:
            "Bu sürüm SVG motoruyla üretildi; AI isteği sohbet üzerinden gider ama sohbet bağlantısı yok."
        case .code:
            "Bu sürüm kod motoruyla üretildi; AI isteği sohbet üzerinden gider ama sohbet bağlantısı yok."
        case .html:
            ""
        }
    }

    public static func detect(in html: String) -> StudioEngine {
        if CanvasOrigin(html: html) != nil { return .wecra }
        if let attr = htmlEngineAttribute(in: html) { return attr }
        if CanvasOrigin.metaTags(in: html)["studio:code-record"] != nil { return .code }
        return .html
    }

    public static func detect(in version: ContentVersion) -> StudioEngine {
        if version.hasEditorDocument { return .wecra }
        for slide in version.slides {
            let engine = detect(in: slide.html)
            if engine != .html { return engine }
        }
        return .html
    }

    public static func chatOnlyEngine(in version: ContentVersion) -> StudioEngine? {
        let engine = detect(in: version)
        return (engine == .svg || engine == .code) ? engine : nil
    }

    private static let htmlTagPattern = try! NSRegularExpression(
        pattern: "<html\\b[^>]*>", options: [.caseInsensitive])
    private static let engineAttrPattern = try! NSRegularExpression(
        pattern: "\\bdata-studio-engine\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+))",
        options: [.caseInsensitive])

    static func htmlEngineAttribute(in html: String) -> StudioEngine? {
        let prefix = String(html.prefix(2048))
        let ns = prefix as NSString
        guard let tagMatch = htmlTagPattern.firstMatch(in: prefix, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        let tag = ns.substring(with: tagMatch.range)
        let tagNS = tag as NSString
        guard let attrMatch = engineAttrPattern.firstMatch(in: tag, range: NSRange(location: 0, length: tagNS.length)) else {
            return nil
        }
        let raw = (1...3).lazy
            .map { attrMatch.range(at: $0) }
            .first { $0.location != NSNotFound }
            .map { tagNS.substring(with: $0) }?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return raw.flatMap(StudioEngine.init(rawValue:))
    }
}

/// Returns `.svg` or `.code` when `version` was produced by a chat-only engine; nil otherwise.
public func chatOnlyEngine(in version: ContentVersion) -> StudioEngine? {
    StudioEngine.chatOnlyEngine(in: version)
}

/// A version saved from the Mac's design canvas (Wecra): its slides carry
/// `<meta name="studio:editor" content="wecra">` (or `version.editorDocument != nil`) and, when
/// the canvas document was imported from an HTML version, `<meta name="studio:source-version" content="N">`
/// (`canvasOrigin` in apps/desktop/src/renderer/features/post-editor/wecra/slide-html.ts).
///
/// The real design lives in a `.wecra` document (S1): the slide HTML is the canvas render (plus
/// transparent layers that only describe it). The phone does not edit such a version layer by
/// layer, and an AI request about it goes the Mac's way — a message to the post's conversation,
/// where the agent edits the Wecra document with the canvas tools (`canvas_outline`,
/// `canvas_edit`) and the hand edits made on the canvas stay — never a `content.generate`
/// revision of its HTML.
public struct CanvasOrigin: Sendable, Hashable {
    /// The HTML version the canvas document was imported from (the AI edits from there).
    public var sourceVersion: Int?

    public init(sourceVersion: Int?) {
        self.sourceVersion = sourceVersion
    }

    /// nil when the slide is not a canvas render.
    public init?(html: String) {
        let metas = Self.metaTags(in: html)
        if metas["studio:editor"]?.lowercased() == "wecra" {
            sourceVersion = metas["studio:source-version"].flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }.flatMap { $0 > 0 ? $0 : nil }
            return
        }
        if StudioEngine.htmlEngineAttribute(in: html) == .wecra {
            sourceVersion = metas["studio:source-version"].flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }.flatMap { $0 > 0 ? $0 : nil }
            return
        }
        return nil
    }

    /// nil when the version has neither `editorDocument` nor a canvas slide.
    public init?(version: ContentVersion) {
        let origins = version.slides.compactMap { CanvasOrigin(html: $0.html) }
        if let first = origins.first {
            sourceVersion = origins.lazy.compactMap(\.sourceVersion).first ?? first.sourceVersion
            return
        }
        if version.hasEditorDocument {
            sourceVersion = nil
            return
        }
        return nil
    }

    /// Shown where the phone would edit the design (layers, slots, pictures).
    public static let editNote = "Bu post Mac'teki tasarım tuvalinde düzenlendi; tasarımı Mac'te düzenleyebilirsin."

    /// Shown when the phone has no conversation to send a canvas request to.
    public static let chatMissingNote = "Bu post Mac'teki tasarım tuvalinde düzenlendi; AI isteği sohbet üzerinden gider ama sohbet bağlantısı yok."

    /// The note the Mac puts in a request about a canvas version (`canvasNote` in
    /// apps/desktop/src/renderer/features/post-editor/chat.ts), word for word.
    public static func referenceNote(version: Int) -> String {
        "(v\(version) Mac'teki tasarım tuvalinde kaydedildi: tasarım bu sürümün Wecra belgesidir, tuvalde elle yapılan değişiklikler onda. Değişikliği canvas_outline ile okuyup canvas_edit ile yap; HTML'den yeniden üretme.)"
    }

    /// Engine-specific revision instruction matching desktop `post-editor/chat.ts`.
    public static func referenceNote(version: Int, engine: StudioEngine) -> String? {
        switch engine {
        case .wecra:
            referenceNote(version: version)
        case .svg:
            "(v\(version) SVG motoruyla üretildi. Değişikliği SVG motoruyla (engine: \"svg\") yeni sürüm üreterek yap; HTML şablonuna çevirme.)"
        case .code:
            "(v\(version) kod motoruyla üretildi. Değişikliği kod motoruyla (engine: \"code\") yeni sürüm üreterek yap; HTML şablonuna çevirme.)"
        case .html:
            nil
        }
    }

    /// The post's line in every request (`postReference` in chat.ts): the post and its current
    /// version, plus engine-specific revision instructions for `.wecra`, `.svg`, and `.code`.
    public static func postReference(title: String, contentId: EntityID, version: Int?, engine: StudioEngine?) -> String {
        let head = "“\(title)” postu (id: \(contentId)\(version.map { ", güncel sürüm v\($0)" } ?? "")) için:"
        guard let version, let engine, let note = referenceNote(version: version, engine: engine) else { return head }
        return "\(head)\n\(note)"
    }

    /// Overload preserving the boolean `canvas` call signature.
    public static func postReference(title: String, contentId: EntityID, version: Int?, canvas: Bool) -> String {
        postReference(title: title, contentId: contentId, version: version, engine: canvas ? .wecra : .html)
    }

    /// The "Neyi değiştireyim?" message for `version` of `content` on a chat-routed engine.
    public static func chatRequest(content: Content, version: Int, engine: StudioEngine, instruction: String) -> String {
        "\(postReference(title: content.title, contentId: content.id, version: version, engine: engine))\n\(instruction)"
    }

    /// The "Neyi değiştireyim?" message for canvas version `version` of `content`: what the Mac's
    /// post chat sends (`postChatText`), the request after the post's line.
    public static func chatRequest(content: Content, version: Int, instruction: String) -> String {
        chatRequest(content: content, version: version, engine: .wecra, instruction: instruction)
    }

    // MARK: - Meta tags

    private static let metaPattern = try! NSRegularExpression(pattern: "<meta\\b[^>]*>", options: [.caseInsensitive])
    private static let attributePattern = try! NSRegularExpression(
        pattern: "([a-zA-Z_:][-a-zA-Z0-9_:.]*)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+))", options: [])

    /// `name -> content` of the document's `<meta name content>` tags (first one wins).
    static func metaTags(in html: String) -> [String: String] {
        guard html.range(of: "studio:", options: .caseInsensitive) != nil else { return [:] }
        // Meta tags live in the head; the body (layers, inline pictures) can be long.
        let head = html.range(of: "</head>", options: .caseInsensitive).map { String(html[..<$0.lowerBound]) } ?? html
        let ns = head as NSString
        let html = head
        var result: [String: String] = [:]
        for match in metaPattern.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            let tag = ns.substring(with: match.range)
            let tagNS = tag as NSString
            var attributes: [String: String] = [:]
            for attribute in attributePattern.matches(in: tag, range: NSRange(location: 0, length: tagNS.length)) {
                let key = tagNS.substring(with: attribute.range(at: 1)).lowercased()
                let value = (2...4).lazy
                    .map { attribute.range(at: $0) }
                    .first { $0.location != NSNotFound }
                    .map { tagNS.substring(with: $0) } ?? ""
                attributes[key] = value
            }
            if let name = attributes["name"]?.lowercased(), let content = attributes["content"], result[name] == nil {
                result[name] = content
            }
        }
        return result
    }
}

extension ContentVersion {
    /// Saved from the Mac's design canvas (see `CanvasOrigin`).
    public var canvasOrigin: CanvasOrigin? { CanvasOrigin(version: self) }
    public var isCanvasVersion: Bool { canvasOrigin != nil }
    public var studioEngine: StudioEngine { StudioEngine.detect(in: self) }
    public var chatOnlyEngine: StudioEngine? { StudioEngine.chatOnlyEngine(in: self) }
}

extension PostCard {
    /// The card's current version was saved from the Mac's design canvas.
    public var isCanvasVersion: Bool { version?.isCanvasVersion ?? false }
    public var studioEngine: StudioEngine? { version?.studioEngine }
}
