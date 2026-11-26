import CryptoKit
import Foundation

/// `computeContentHash` from packages/contract/src/content.ts, bit for bit:
/// SHA-256 over `JSON.stringify(slides.map(s => ({ width, height, html })))`.
///
/// The apps recompute it from the slides they show before approving, so an
/// approval always names the exact design the user looked at.
public enum ContentHash {
    /// `compute`, kept per exact slide content: the posts grid and feed ask a card's
    /// `approvableHash` several times per cell (approve, schedule, the menu), and each compute
    /// escapes and hashes every slide's document on the main thread. The key holds every
    /// slide's size and full-text hash, so different slides never share a result.
    public static func cached(_ slides: [Slide]) -> String {
        let key = slides.map { CachedKey.Part(width: $0.width, height: $0.height, bytes: $0.html.utf8.count, hash: byteHash($0.html)) }
        if let hit = cache.value(for: key) { return hit }
        let value = compute(slides)
        cache.store(value, for: key)
        return value
    }

    private enum CachedKey {
        struct Part: Hashable {
            var width: Int
            var height: Int
            var bytes: Int
            var hash: Int
        }
    }

    private static let cache = BoundedCache<[CachedKey.Part], String>(limit: 512)

    /// A hash of the text's bytes (no Unicode normalization, unlike `String.hashValue`).
    private static func byteHash(_ text: String) -> Int {
        var hasher = Hasher()
        var copy = text
        copy.withUTF8 { hasher.combine(bytes: UnsafeRawBufferPointer($0)) }
        return hasher.finalize()
    }

    public static func compute(_ slides: [Slide]) -> String {
        var json = "["
        for (index, slide) in slides.enumerated() {
            if index > 0 { json += "," }
            json += "{\"width\":\(slide.width),\"height\":\(slide.height),\"html\":"
            json += jsonString(slide.html)
            json += "}"
        }
        json += "]"
        let digest = SHA256.hash(data: Data(json.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// A string literal exactly as `JSON.stringify` writes it (ECMA-262 QuoteJSONString).
    static func jsonString(_ value: String) -> String {
        var out = "\""
        out.reserveCapacity(value.utf8.count + 2)
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out += "\""
        return out
    }
}
