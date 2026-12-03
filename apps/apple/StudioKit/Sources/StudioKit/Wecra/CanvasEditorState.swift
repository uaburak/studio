import Foundation

/// The phone canvas editor's state as the Wecra page tells it (`editor.state`, apps/apple/WecraWeb
/// editor.tsx — the Mac's WecraPostSession state): what the native chrome shows.
public struct CanvasEditorState: Decodable, Equatable, Sendable {
    public struct DraftNotice: Decodable, Equatable, Sendable {
        /// `restored` (put back on the canvas, "Vazgeç" drops it) or `offer` (kept, not applied).
        public var kind: String
        public var savedAt: Double
        public var baseVersion: Int
        /// `older`, `locked` or `engine` (an offer's reason).
        public var reason: String?
    }

    public struct Incoming: Decodable, Equatable, Sendable {
        public var version: Int
    }

    /// `loading`, `importing`, `ready`, `error`, `fallback`.
    public var phase: String
    public var error: String?
    public var version: Int?
    public var dirty: Bool
    public var saving: Bool
    public var saveError: String?
    public var lastSavedAt: Double?
    public var draftSavedAt: Double?
    public var warnings: [String]
    public var readOnly: Bool
    public var blocker: String?
    public var draft: DraftNotice?
    public var incoming: Incoming?
    public var missingFonts: [String]
    public var missingFontMessage: String?

    public init(phase: String = "loading", error: String? = nil, version: Int? = nil, dirty: Bool = false,
                saving: Bool = false, saveError: String? = nil, lastSavedAt: Double? = nil,
                draftSavedAt: Double? = nil, warnings: [String] = [], readOnly: Bool = false,
                blocker: String? = nil, draft: DraftNotice? = nil, incoming: Incoming? = nil,
                missingFonts: [String] = [], missingFontMessage: String? = nil) {
        self.phase = phase
        self.error = error
        self.version = version
        self.dirty = dirty
        self.saving = saving
        self.saveError = saveError
        self.lastSavedAt = lastSavedAt
        self.draftSavedAt = draftSavedAt
        self.warnings = warnings
        self.readOnly = readOnly
        self.blocker = blocker
        self.draft = draft
        self.incoming = incoming
        self.missingFonts = missingFonts
        self.missingFontMessage = missingFontMessage
    }

    enum CodingKeys: String, CodingKey {
        case phase, error, version, dirty, saving, saveError, lastSavedAt, draftSavedAt, warnings, readOnly
        case blocker, draft, incoming, missingFonts, missingFontMessage
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        phase = try c.decodeIfPresent(String.self, forKey: .phase) ?? "loading"
        error = try c.decodeIfPresent(String.self, forKey: .error)
        version = try c.decodeIfPresent(Int.self, forKey: .version)
        dirty = try c.decodeIfPresent(Bool.self, forKey: .dirty) ?? false
        saving = try c.decodeIfPresent(Bool.self, forKey: .saving) ?? false
        saveError = try c.decodeIfPresent(String.self, forKey: .saveError)
        lastSavedAt = try c.decodeIfPresent(Double.self, forKey: .lastSavedAt)
        draftSavedAt = try c.decodeIfPresent(Double.self, forKey: .draftSavedAt)
        warnings = try c.decodeIfPresent([String].self, forKey: .warnings) ?? []
        readOnly = try c.decodeIfPresent(Bool.self, forKey: .readOnly) ?? false
        blocker = try c.decodeIfPresent(String.self, forKey: .blocker)
        draft = try c.decodeIfPresent(DraftNotice.self, forKey: .draft)
        incoming = try c.decodeIfPresent(Incoming.self, forKey: .incoming)
        missingFonts = try c.decodeIfPresent([String].self, forKey: .missingFonts) ?? []
        missingFontMessage = try c.decodeIfPresent(String.self, forKey: .missingFontMessage)
    }

    /// From the page's JSON object (a script message's body, a call's answer).
    public init?(object: Any?) {
        guard let object, JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              let state = try? JSONDecoder().decode(CanvasEditorState.self, from: data) else { return nil }
        self = state
    }

    public var isReady: Bool { phase == "ready" }

    /// `14:05` (the page's milliseconds since the epoch).
    static func clock(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    /// The line under the title: what the canvas is now (Turkish).
    public func statusLine(now: Date = Date()) -> String {
        if phase == "error" { return "Açılamadı" }
        if !isReady { return "Tasarım açılıyor…" }
        if saving { return "Kaydediliyor…" }
        if readOnly { return version.map { "v\($0) · salt okunur" } ?? "Salt okunur" }
        if dirty {
            if let at = draftSavedAt {
                return "Kaydedilmedi · taslak \(Self.clock(Date(timeIntervalSince1970: at / 1000)))"
            }
            return "Kaydedilmedi"
        }
        if let at = lastSavedAt {
            return "v\(version ?? 0) kaydedildi · \(Self.clock(Date(timeIntervalSince1970: at / 1000)))"
        }
        return version.map { "v\($0)" } ?? ""
    }
}

/// A layer of the canvas (`editor.layers` / `editor.selection`).
public struct CanvasLayer: Decodable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var type: String
    public var visible: Bool
    public var locked: Bool
    public var characters: String?
    public var width: Int?
    public var height: Int?
    /// 0 for a slide (a top-level frame).
    public var depth: Int?
    /// The slide it is on (1…).
    public var slide: Int?

    public var isText: Bool { type == "TEXT" }
    public var isSlide: Bool { depth == 0 }

    /// The layer list's symbol for its kind.
    public var symbol: String {
        switch type {
        case "FRAME", "SECTION": isSlide ? "rectangle.portrait" : "number.square"
        case "TEXT": "textformat"
        case "RECTANGLE": "rectangle"
        case "ELLIPSE": "circle"
        case "GROUP": "square.on.square.dashed"
        case "VECTOR", "BOOLEAN_OPERATION", "LINE", "STAR", "REGULAR_POLYGON": "scribble.variable"
        case "INSTANCE": "diamond"
        case "SYMBOL", "COMPONENT", "COMPONENT_SET": "diamond.fill"
        default: "square"
        }
    }

    public static func list(_ object: Any?) -> [CanvasLayer] {
        guard let object, JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              let layers = try? JSONDecoder().decode([CanvasLayer].self, from: data) else { return [] }
        return layers
    }
}
