import Foundation

// The brand's series profile (packages/contract/src/series-profile.ts, Faz S): what Studio
// learned from the brand's posts — style families, the rhythm of the feed and where the next post
// falls. Read-only on the iPhone (edited on the Mac). Every field but the brand id is optional so
// an older or newer API never breaks decoding; times stay strings (ISO) here.

public struct BrandSeriesProfile: Codable, Sendable, Hashable {
    public var brandId: EntityID
    public var profile: SeriesProfileData?
    public var settings: SeriesSettings?
    public var next: SeriesSlot?
    public var updatedAt: String?

    public init(brandId: EntityID, profile: SeriesProfileData? = nil, settings: SeriesSettings? = nil, next: SeriesSlot? = nil, updatedAt: String? = nil) {
        self.brandId = brandId
        self.profile = profile
        self.settings = settings
        self.next = next
        self.updatedAt = updatedAt
    }

    /// Families the owner switched off on the Mac.
    public var disabledFamilies: Set<String> { Set(settings?.disabledFamilies ?? []) }
}

public struct SeriesProfileData: Codable, Sendable, Hashable {
    public var computedAt: String?
    public var posts: [SeriesPostFeatures]?
    public var families: [SeriesFamily]?
    public var rhythm: [SeriesRhythmRule]?
    public var stats: SeriesStats?
}

public struct SeriesStats: Codable, Sendable, Hashable {
    public var posts: Int?
    public var measured: Int?
    public var vision: Int?
    public var unknown: Int?
}

public struct SeriesPostFeatures: Codable, Sendable, Hashable, Identifiable {
    public var contentId: EntityID
    public var title: String?
    public var type: String?
    public var at: String?
    /// dark / light / colour / photo (nil: not known).
    public var ground: String?
    public var groundColor: String?
    public var device: SeriesDevice?
    public var category: String?
    public var family: String?
    public var thumbnailAssetId: EntityID?

    public var id: EntityID { contentId }
}

public struct SeriesDevice: Codable, Sendable, Hashable {
    public var present: Bool
    public var model: String?
}

public struct SeriesFamily: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    /// device / photo / graphic.
    public var kind: String?
    public var count: Int?
    public var share: Double?
    public var examples: [SeriesFamilyExample]?
    public var rules: [String]?
}

public struct SeriesFamilyExample: Codable, Sendable, Hashable {
    public var contentId: EntityID
    public var title: String?
    public var thumbnailAssetId: EntityID?
}

public struct SeriesRhythmRule: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    /// alternate / cycle / category.
    public var kind: String?
    /// ground / family / device.
    public var attribute: String?
    public var sequence: [String]?
    public var category: String?
    public var confidence: Double?
    /// For the owner (Turkish).
    public var text: String?
}

public struct SeriesSettings: Codable, Sendable, Hashable {
    public var disabledFamilies: [String]?
    /// auto / off / custom.
    public var rhythm: String?
    public var customGrounds: [String]?
}

public struct SeriesSlot: Codable, Sendable, Hashable {
    public var position: Int?
    public var at: String?
    public var category: String?
    public var ground: SeriesSlotGround?
    public var family: SeriesSlotFamily?
    public var previous: SeriesSlotNeighbour?
}

public struct SeriesSlotGround: Codable, Sendable, Hashable {
    public var value: String
    public var color: String?
    public var confidence: Double?
    public var reason: String?
}

public struct SeriesSlotFamily: Codable, Sendable, Hashable {
    public var id: String
    public var name: String
    public var device: Bool?
    public var confidence: Double?
    public var reason: String?
}

public struct SeriesSlotNeighbour: Codable, Sendable, Hashable {
    public var contentId: EntityID
    public var title: String?
    public var ground: String?
}

/// Turkish text of the series for the brand page (the same words as the Mac's Seri tab).
public enum SeriesText {
    public static func ground(_ value: String?) -> String {
        switch value {
        case "dark": "koyu"
        case "light": "açık"
        case "colour": "renkli"
        case "photo": "fotoğraf"
        default: "bilinmiyor"
        }
    }

    /// "Sıradaki post #29: açık zemin, “Telefon çerçeveli · Özellik” ailesi, telefon çerçeveli."
    public static func nextSentence(_ slot: SeriesSlot?) -> String {
        guard let slot, let position = slot.position else {
            return "Sıradaki post için güvenilir bir kural yok; tasarım serbest."
        }
        var bits: [String] = []
        if let ground = slot.ground { bits.append("\(Self.ground(ground.value)) zemin") }
        if let family = slot.family { bits.append("“\(family.name)” ailesi") }
        if slot.family?.device == true { bits.append("telefon çerçeveli") }
        return "Sıradaki post #\(position): \(bits.isEmpty ? "serbest" : bits.joined(separator: ", "))."
    }

    /// "8 post · %29"
    public static func familyLine(_ family: SeriesFamily) -> String {
        let count = family.count.map { "\($0) post" } ?? ""
        let share = family.share.map { " · %\(Int(($0 * 100).rounded()))" } ?? ""
        return count + share
    }
}
