import Foundation

/// An image slot declared in a slide's HTML by the design contract
/// (packages/design-kit: `data-type="slot"`, `data-slot-state`,
/// `data-slot-ratio`, `data-slot-label`). Read with a plain attribute scan:
/// the apps never render or execute slide HTML.
public struct ImageSlot: Sendable, Hashable {
    public enum State: String, Sendable { case empty, filled, unknown }

    public var slideIndex: Int
    public var layerId: String?
    public var state: State
    /// `"4:5"` as declared.
    public var ratio: String?
    public var label: String?

    public var isEmpty: Bool { state == .empty }

    /// Width / height from `ratio`, if it parses.
    public var aspect: Double? {
        guard let ratio else { return nil }
        let parts = ratio.split(separator: ":").compactMap { Double($0) }
        guard parts.count == 2, parts[1] > 0 else { return nil }
        return parts[0] / parts[1]
    }
}

public enum SlotScanner {
    private struct CodeRecord: Decodable {
        struct SlotEntry: Decodable {
            var id: String?
            var label: String?
            var ratio: String?
            var filled: Bool?
        }
        var slots: [SlotEntry]?
    }

    /// The slots of a loaded version, scanned once per version. Scanning decodes every slide's
    /// document; the posts grid asks for it several times per cell while scrolling (`needsImage`,
    /// `state`, `placeholderTone`), which cost ~280 ms of main-thread time per batch of cells.
    /// The key covers the version, its hash and edit time and the slides' sizes, so a version
    /// whose slides changed in memory is scanned again.
    public static func slots(of version: ContentVersion) -> [ImageSlot] {
        let key = VersionSlotsCache.Key(
            id: version.id, contentHash: version.contentHash, updatedAt: version.updatedAt,
            sizes: version.slides.map(\.html.utf8.count))
        if let hit = VersionSlotsCache.shared.value(for: key) { return hit }
        let found = slots(in: version.slides)
        VersionSlotsCache.shared.store(found, for: key)
        return found
    }

    /// Every slot in `slides`, in document order.
    public static func slots(in slides: [Slide]) -> [ImageSlot] {
        slides.enumerated().flatMap { index, slide in slots(inHTML: slide.html, slideIndex: index) }
    }

    public static func slots(inHTML html: String, slideIndex: Int = 0) -> [ImageSlot] {
        var result: [ImageSlot] = []
        var seenLayerIds: Set<String> = []
        func appendSlot(_ slot: ImageSlot) {
            if let id = slot.layerId, !id.isEmpty {
                guard seenLayerIds.insert(id).inserted else { return }
            }
            result.append(slot)
        }

        var searchStart = html.startIndex
        while let open = html[searchStart...].firstIndex(of: "<") {
            // Skip HTML comments so tags inside `<!-- ... -->` are never scanned.
            if html[open...].hasPrefix("<!--") {
                if let commentEnd = html[open...].range(of: "-->") {
                    searchStart = commentEnd.upperBound
                    continue
                } else {
                    break
                }
            }
            guard let close = findTagEnd(in: html, from: open) else { break }
            let tag = String(html[open...close])
            searchStart = html.index(after: close)
            guard let tagName = parseTagName(tag) else { continue }
            let attributes = parseAttributes(tag)

            // 1. Code engine: `<meta name="studio:code-record" content="...">`
            if tagName == "meta",
               attributes["name"]?.lowercased() == "studio:code-record",
               let rawContent = attributes["content"],
               let data = rawContent.data(using: .utf8),
               let record = try? JSONDecoder().decode(CodeRecord.self, from: data),
               let codeSlots = record.slots {
                for entry in codeSlots {
                    guard let rawId = entry.id?.trimmingCharacters(in: .whitespacesAndNewlines), !rawId.isEmpty else {
                        continue
                    }
                    let label = entry.label?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let ratio = entry.ratio?.trimmingCharacters(in: .whitespacesAndNewlines)
                    appendSlot(ImageSlot(
                        slideIndex: slideIndex,
                        layerId: rawId,
                        state: entry.filled == true ? .filled : .empty,
                        ratio: (ratio?.isEmpty == false) ? ratio : nil,
                        label: (label?.isEmpty == false) ? label : nil))
                }
                continue
            }

            // 2. HTML engine: `data-type="slot"`
            if attributes["data-type"]?.lowercased() == "slot" {
                appendSlot(ImageSlot(
                    slideIndex: slideIndex,
                    layerId: attributes["data-layer"],
                    state: ImageSlot.State(rawValue: attributes["data-slot-state"]?.lowercased() ?? "") ?? .unknown,
                    ratio: attributes["data-slot-ratio"],
                    label: attributes["data-slot-label"]))
                continue
            }

            // 3. SVG engine: `data-slot="..."`
            if let rawSlot = attributes["data-slot"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawSlot.isEmpty {
                let explicitState = attributes["data-slot-state"]
                    .flatMap { ImageSlot.State(rawValue: $0.lowercased()) }
                let inferredState: ImageSlot.State
                if let explicitState {
                    inferredState = explicitState
                } else {
                    switch tagName {
                    case "rect":
                        inferredState = .empty
                    case "g", "image":
                        inferredState = .filled
                    default:
                        inferredState = .unknown
                    }
                }
                appendSlot(ImageSlot(
                    slideIndex: slideIndex,
                    layerId: rawSlot,
                    state: inferredState,
                    ratio: attributes["data-slot-ratio"],
                    label: attributes["data-slot-label"]))
            }
        }
        return result
    }

    /// Finds the closing `>` of a tag starting at `open`, ignoring `>` inside single or double quotes.
    private static func findTagEnd(in html: String, from open: String.Index) -> String.Index? {
        var i = html.index(after: open)
        var quote: Character?
        while i < html.endIndex {
            let ch = html[i]
            if let activeQuote = quote {
                if ch == activeQuote { quote = nil }
            } else if ch == "\"" || ch == "'" {
                quote = ch
            } else if ch == ">" {
                return i
            }
            i = html.index(after: i)
        }
        return nil
    }

    private static func parseTagName(_ tag: String) -> String? {
        let scalars = Array(tag.unicodeScalars)
        guard scalars.count > 2 else { return nil }
        let first = scalars[1]
        guard CharacterSet.letters.contains(first) else { return nil }
        var i = 1
        var name = ""
        while i < scalars.count,
              !CharacterSet.whitespacesAndNewlines.contains(scalars[i]),
              scalars[i] != "/", scalars[i] != ">" {
            name.unicodeScalars.append(scalars[i])
            i += 1
        }
        return name.isEmpty ? nil : name.lowercased()
    }

    /// `name="value"` / `name='value'` / `name=value` pairs of one tag, lowercased names.
    static func parseAttributes(_ tag: String) -> [String: String] {
        var attributes: [String: String] = [:]
        let scalars = Array(tag.unicodeScalars)
        var i = 1
        // Skip the tag name.
        while i < scalars.count, !CharacterSet.whitespacesAndNewlines.contains(scalars[i]), scalars[i] != "/", scalars[i] != ">" { i += 1 }
        func isSpace(_ s: Unicode.Scalar) -> Bool { CharacterSet.whitespacesAndNewlines.contains(s) }
        while i < scalars.count {
            while i < scalars.count, isSpace(scalars[i]) || scalars[i] == "/" { i += 1 }
            guard i < scalars.count, scalars[i] != ">" else { break }
            var name = ""
            while i < scalars.count, !isSpace(scalars[i]), scalars[i] != "=", scalars[i] != "/", scalars[i] != ">" {
                name.unicodeScalars.append(scalars[i])
                i += 1
            }
            while i < scalars.count, isSpace(scalars[i]) { i += 1 }
            var value = ""
            if i < scalars.count, scalars[i] == "=" {
                i += 1
                while i < scalars.count, isSpace(scalars[i]) { i += 1 }
                if i < scalars.count, scalars[i] == "\"" || scalars[i] == "'" {
                    let quote = scalars[i]
                    i += 1
                    while i < scalars.count, scalars[i] != quote {
                        value.unicodeScalars.append(scalars[i])
                        i += 1
                    }
                    if i < scalars.count { i += 1 }
                } else {
                    while i < scalars.count, !isSpace(scalars[i]), scalars[i] != ">" {
                        value.unicodeScalars.append(scalars[i])
                        i += 1
                    }
                }
            }
            if !name.isEmpty { attributes[name.lowercased()] = decodeEntities(value) }
        }
        return attributes
    }

    static func decodeEntities(_ value: String) -> String {
        guard value.contains("&") else { return value }
        let scalars = Array(value.unicodeScalars)
        var out = String.UnicodeScalarView()
        out.reserveCapacity(scalars.count)
        var i = 0
        while i < scalars.count {
            if scalars[i] == "&" {
                var semi = i + 1
                while semi < scalars.count, semi - i <= 12, scalars[semi] != ";", scalars[semi] != "&" {
                    semi += 1
                }
                if semi < scalars.count, scalars[semi] == ";", semi > i + 1 {
                    let token = String(String.UnicodeScalarView(scalars[(i + 1)..<semi]))
                    if let decoded = resolveEntity(token) {
                        out.append(contentsOf: decoded.unicodeScalars)
                        i = semi + 1
                        continue
                    }
                }
            }
            out.append(scalars[i])
            i += 1
        }
        return String(out)
    }

    private static func resolveEntity(_ token: String) -> String? {
        switch token.lowercased() {
        case "quot": return "\""
        case "amp": return "&"
        case "lt": return "<"
        case "gt": return ">"
        case "apos": return "'"
        default:
            guard token.hasPrefix("#") else { return nil }
            let digits = token.dropFirst()
            let codePoint: UInt32?
            if digits.hasPrefix("x") || digits.hasPrefix("X") {
                codePoint = UInt32(digits.dropFirst(), radix: 16)
            } else {
                codePoint = UInt32(digits, radix: 10)
            }
            guard let codePoint, let scalar = Unicode.Scalar(codePoint) else { return nil }
            return String(scalar)
        }
    }

    /// Sample backend helper: applies a `slotAssignments` entry across HTML, SVG, and Code slides.
    static func applySlotAssignment(slotId: String, src: String, toHTML html: String) -> String {
        let htmlPatched = SlideLayerScanner.apply(
            designPatch: DesignPatch(slide: 0, .fillSlot(layer: slotId, src: src)),
            toHTML: html)
        if htmlPatched != html { return htmlPatched }

        // SVG `data-slot="<slotId>"`
        let escapedSlot = NSRegularExpression.escapedPattern(for: slotId)
        if let svgRegex = try? NSRegularExpression(
            pattern: "<(rect|g|image)\\b([^>]*\\bdata-slot\\s*=\\s*(?:\"\(escapedSlot)\"|'\(escapedSlot)'))([^>]*)>",
            options: [.caseInsensitive]
        ) {
            let ns = html as NSString
            if let match = svgRegex.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)) {
                let fullTag = ns.substring(with: match.range)
                var updatedTag = fullTag
                if updatedTag.range(of: "data-slot-state", options: .caseInsensitive) != nil {
                    updatedTag = updatedTag.replacingOccurrences(
                        of: "data-slot-state\\s*=\\s*(?:\"[^\"]*\"|'[^']*')",
                        with: "data-slot-state=\"filled\"",
                        options: [.regularExpression, .caseInsensitive])
                } else if updatedTag.hasSuffix("/>") {
                    updatedTag = String(updatedTag.dropLast(2)) + " data-slot-state=\"filled\" data-filled-src=\"\(src)\"/>"
                } else if updatedTag.hasSuffix(">") {
                    updatedTag = String(updatedTag.dropLast()) + " data-slot-state=\"filled\" data-filled-src=\"\(src)\">"
                }
                if updatedTag != fullTag {
                    return ns.replacingCharacters(in: match.range, with: updatedTag)
                }
            }
        }

        // Code `<meta name="studio:code-record" content="...">`
        var searchStart = html.startIndex
        while let open = html[searchStart...].firstIndex(of: "<") {
            guard let close = findTagEnd(in: html, from: open) else { break }
            let tag = String(html[open...close])
            searchStart = html.index(after: close)
            guard parseTagName(tag) == "meta" else { continue }
            let attrs = parseAttributes(tag)
            guard attrs["name"]?.lowercased() == "studio:code-record",
                  let rawContent = attrs["content"],
                  let data = rawContent.data(using: .utf8),
                  var obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  var slots = obj["slots"] as? [[String: Any]] else { continue }
            var changed = false
            for idx in slots.indices where (slots[idx]["id"] as? String) == slotId {
                if (slots[idx]["filled"] as? Bool) != true || (slots[idx]["src"] as? String) != src {
                    slots[idx]["filled"] = true
                    slots[idx]["src"] = src
                    changed = true
                }
            }
            guard changed else { continue }
            obj["slots"] = slots
            guard let newData = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
                  let newJSON = String(data: newData, encoding: .utf8) else { continue }
            let encoded = newJSON
                .replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "\"", with: "&quot;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
            let replacement = "<meta name=\"studio:code-record\" content=\"\(encoded)\">"
            return html.replacingCharacters(in: open...close, with: replacement)
        }

        return html
    }
}

/// A caption split into its body and the trailing hashtag block.
public struct CaptionParts: Sendable, Equatable {
    public var body: String
    public var hashtags: [String]

    public init(body: String, hashtags: [String]) {
        self.body = body
        self.hashtags = hashtags
    }

    /// Trailing lines made only of `#tags` become `hashtags`.
    public init(caption: String) {
        var lines = caption.components(separatedBy: "\n")
        var tags: [String] = []
        while let last = lines.last {
            let trimmed = last.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                lines.removeLast()
                continue
            }
            let words = trimmed.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
            guard !words.isEmpty, words.allSatisfy({ $0.hasPrefix("#") && $0.count > 1 }) else { break }
            tags = words + tags
            lines.removeLast()
        }
        self.init(body: lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), hashtags: tags)
    }

    /// Normalise free text ("venta, #bor  çinko") into `#tags`.
    public static func parseHashtags(_ text: String) -> [String] {
        text.split(whereSeparator: { $0 == " " || $0 == "," || $0 == "\n" || $0 == "\t" })
            .map { word in word.hasPrefix("#") ? String(word) : "#" + word }
            .filter { $0.count > 1 }
    }

    public var caption: String {
        let tags = hashtags.joined(separator: " ")
        if body.isEmpty { return tags }
        if tags.isEmpty { return body }
        return body + "\n\n" + tags
    }
}

/// Scanned slots per version (see `SlotScanner.slots(of:)`).
enum VersionSlotsCache {
    struct Key: Hashable {
        var id: EntityID
        var contentHash: String
        var updatedAt: Date
        var sizes: [Int]
    }

    static let shared = BoundedCache<Key, [ImageSlot]>(limit: 512)
}

/// A small thread-safe cache that forgets its oldest entries past `limit`.
final class BoundedCache<Key: Hashable, Value>: @unchecked Sendable {
    private let lock = NSLock()
    private let limit: Int
    private var entries: [Key: Value] = [:]
    private var order: [Key] = []

    init(limit: Int) { self.limit = limit }

    func value(for key: Key) -> Value? {
        lock.lock(); defer { lock.unlock() }
        return entries[key]
    }

    func store(_ value: Value, for key: Key) {
        lock.lock(); defer { lock.unlock() }
        if entries.updateValue(value, forKey: key) == nil { order.append(key) }
        while order.count > limit { entries[order.removeFirst()] = nil }
    }
}
