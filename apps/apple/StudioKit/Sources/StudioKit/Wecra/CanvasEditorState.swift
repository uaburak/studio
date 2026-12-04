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
    /// The safe-area bands are shown over the slides (a view aid, never saved).
    public var safeAreas: Bool

    public init(phase: String = "loading", error: String? = nil, version: Int? = nil, dirty: Bool = false,
                saving: Bool = false, saveError: String? = nil, lastSavedAt: Double? = nil,
                draftSavedAt: Double? = nil, warnings: [String] = [], readOnly: Bool = false,
                blocker: String? = nil, draft: DraftNotice? = nil, incoming: Incoming? = nil,
                missingFonts: [String] = [], missingFontMessage: String? = nil, safeAreas: Bool = false) {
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
        self.safeAreas = safeAreas
    }

    enum CodingKeys: String, CodingKey {
        case phase, error, version, dirty, saving, saveError, lastSavedAt, draftSavedAt, warnings, readOnly
        case blocker, draft, incoming, missingFonts, missingFontMessage, safeAreas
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
        safeAreas = try c.decodeIfPresent(Bool.self, forKey: .safeAreas) ?? false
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
    // The selection's layers carry what the Biçim menu shows:
    /// A text's size (px) and alignment (`LEFT`, `CENTER`, `RIGHT`, `JUSTIFIED`).
    public var fontSize: Double?
    public var textAlign: String?
    /// Its one solid fill (`#RRGGBB`), nil for none, several, a gradient or a picture.
    public var fill: String?
    /// A picture fills it.
    public var hasImage: Bool?
    /// It is a slide itself (a top-level frame of the page).
    public var top: Bool?

    public init(id: String, name: String = "", type: String, visible: Bool = true, locked: Bool = false,
                characters: String? = nil, width: Int? = nil, height: Int? = nil, depth: Int? = nil, slide: Int? = nil,
                fontSize: Double? = nil, textAlign: String? = nil, fill: String? = nil, hasImage: Bool? = nil, top: Bool? = nil) {
        self.id = id
        self.name = name
        self.type = type
        self.visible = visible
        self.locked = locked
        self.characters = characters
        self.width = width
        self.height = height
        self.depth = depth
        self.slide = slide
        self.fontSize = fontSize
        self.textAlign = textAlign
        self.fill = fill
        self.hasImage = hasImage
        self.top = top
    }

    public var isText: Bool { type == "TEXT" }
    public var isSlide: Bool { depth == 0 || top == true }

    /// Layers a colour fills (a text: its colour; a slide: its background).
    public var takesFill: Bool { CanvasFormat.fillable.contains(type) }

    /// Layers a picture fills ("Görseli değiştir"): shapes and frames inside a slide.
    public var takesImage: Bool { CanvasFormat.imageFillable.contains(type) && !isSlide }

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

/// A colour of the brand kit the canvas offers (`editor.kit`): its token, value and use, and the
/// document's brand style for it ("Marka/<token>", the Mac's brand-styles.ts) when there is one.
public struct CanvasKitColor: Decodable, Equatable, Hashable, Sendable {
    public var token: String
    /// `#RRGGBB`.
    public var hex: String
    public var use: String?
    public var styleId: String?

    public init(token: String, hex: String, use: String? = nil, styleId: String? = nil) {
        self.token = token
        self.hex = hex
        self.use = use
        self.styleId = styleId
    }

    /// `editor.kit`'s answer (`{colors: […]}`).
    public static func list(_ object: Any?) -> [CanvasKitColor] {
        struct Answer: Decodable { var colors: [CanvasKitColor] }
        guard let object, JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              let answer = try? JSONDecoder().decode(Answer.self, from: data) else { return [] }
        return answer.colors.filter { CanvasFormat.isHex($0.hex) }
    }

    /// The RGB components (0…1).
    public var rgb: (red: Double, green: Double, blue: Double)? { CanvasFormat.rgb(hex) }
}

/// A text's horizontal alignment (Wecra's `textAlignHorizontal`).
public enum CanvasTextAlign: String, CaseIterable, Sendable {
    case left = "LEFT", center = "CENTER", right = "RIGHT", justified = "JUSTIFIED"

    public var label: String {
        switch self {
        case .left: "Sola"
        case .center: "Ortaya"
        case .right: "Sağa"
        case .justified: "İki yana"
        }
    }

    public var symbol: String {
        switch self {
        case .left: "text.alignleft"
        case .center: "text.aligncenter"
        case .right: "text.alignright"
        case .justified: "text.justify"
        }
    }
}

/// The phone canvas's Biçim menu: which layers take what, the text sizes it offers.
public enum CanvasFormat {
    /// Layers a colour fills (Wecra's fills; a text's fill is its colour).
    public static let fillable: Set<String> = [
        "TEXT", "RECTANGLE", "ROUNDED_RECTANGLE", "ELLIPSE", "FRAME", "REGULAR_POLYGON", "STAR", "VECTOR",
        "BOOLEAN_OPERATION",
    ]
    /// Layers a picture fills (Wecra's `place_image` on a layer).
    public static let imageFillable: Set<String> = [
        "RECTANGLE", "ROUNDED_RECTANGLE", "ELLIPSE", "FRAME", "REGULAR_POLYGON", "STAR", "VECTOR", "BOOLEAN_OPERATION",
    ]

    /// Sizes for posts drawn at 1080 px wide: captions to display lines.
    public static let sizes: [Double] = [16, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 96, 112, 128, 144, 160, 192]

    /// One step up ("Büyüt"): about 10 %, at least 1 px, whole pixels.
    public static func bigger(_ size: Double) -> Double {
        min(2000, max(size + 1, (size * 1.1).rounded()))
    }

    /// One step down ("Küçült"), never below 1 px.
    public static func smaller(_ size: Double) -> Double {
        max(1, min(size - 1, (size / 1.1).rounded()))
    }

    /// `72`, `72,5` (Turkish decimal comma).
    public static func sizeText(_ size: Double) -> String {
        size.rounded() == size ? String(Int(size)) : String(format: "%.1f", size).replacingOccurrences(of: ".", with: ",")
    }

    /// A typed size ("72", "72,5", " 64 px"): 1…2000, else nil.
    public static func parseSize(_ text: String) -> Double? {
        let cleaned = text.lowercased().replacingOccurrences(of: "px", with: "")
            .replacingOccurrences(of: ",", with: ".").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let value = Double(cleaned), value.isFinite, value >= 1, value <= 2000 else { return nil }
        return (value * 10).rounded() / 10
    }

    public static func isHex(_ text: String) -> Bool { rgb(text) != nil }

    public static func rgb(_ hex: String) -> (red: Double, green: Double, blue: Double)? {
        let raw = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        guard raw.count == 6, let value = UInt32(raw, radix: 16) else { return nil }
        return (Double((value >> 16) & 0xFF) / 255, Double((value >> 8) & 0xFF) / 255, Double(value & 0xFF) / 255)
    }

    /// The color the selection shares ("#RRGGBB"), nil when they differ or have none.
    public static func sharedFill(_ layers: [CanvasLayer]) -> String? {
        let fills = Set(layers.map { $0.fill?.uppercased() })
        guard fills.count == 1, let only = fills.first else { return nil }
        return only
    }

    /// The size the selected texts share, nil when they differ.
    public static func sharedSize(_ layers: [CanvasLayer]) -> Double? {
        let sizes = Set(layers.filter(\.isText).map(\.fontSize))
        guard sizes.count == 1, let only = sizes.first else { return nil }
        return only
    }

    /// The alignment the selected texts share.
    public static func sharedAlign(_ layers: [CanvasLayer]) -> CanvasTextAlign? {
        let aligns = Set(layers.filter(\.isText).map { $0.textAlign ?? "LEFT" })
        guard aligns.count == 1, let only = aligns.first else { return nil }
        return CanvasTextAlign(rawValue: only)
    }
}
