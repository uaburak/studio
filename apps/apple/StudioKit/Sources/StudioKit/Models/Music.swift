import Foundation

// music.ts: the Reels music library in the cloud (Medya → Müzik). A track is an audio asset plus
// its tags; `brandId` null = the general library every brand may pick from. The phone only reads
// the list (a reel's "Müzik"); uploading and tagging are done on the Mac.

/// `MusicTempo`.
public enum MusicTempo: String, OpenEnum {
    case slow, medium, fast
    case unknown

    /// `MUSIC_TEMPO_LABEL`.
    public var label: String {
        switch self {
        case .slow: "Yavaş"
        case .medium: "Orta"
        case .fast: "Hızlı"
        case .unknown: "Bilinmeyen"
        }
    }
}

/// `MusicTrackOrigin`: an upload, or ElevenLabs Music.
public enum MusicTrackOrigin: String, OpenEnum {
    case upload, generated
    case unknown
}

/// `MusicAnalysisStatus`: the BPM / length measurement after an upload.
public enum MusicAnalysisStatus: String, OpenEnum {
    case pending, done, failed
    case unknown
}

/// `MusicTrack`.
public struct MusicTrack: Codable, Sendable, Hashable, Identifiable {
    public struct Analysis: Codable, Sendable, Hashable {
        public var status: MusicAnalysisStatus
        /// Turkish, when the measurement failed or found no steady beat.
        public var note: String?
        public var analyzedAt: Date?

        public init(status: MusicAnalysisStatus, note: String? = nil, analyzedAt: Date? = nil) {
            self.status = status
            self.note = note
            self.analyzedAt = analyzedAt
        }
    }

    public var id: EntityID
    /// nil = the general library (every brand).
    public var brandId: EntityID?
    public var assetId: EntityID
    public var assetBrandId: EntityID
    public var title: String
    public var moods: [String]
    public var tempo: MusicTempo?
    public var bpm: Double?
    public var durationMs: Int?
    public var license: String
    public var origin: MusicTrackOrigin
    public var analysis: Analysis
    public var mimeType: String
    public var bytes: Int
    public var sha256: String
    public var originalFilename: String?
    /// The caller may change or delete it.
    public var canManage: Bool
    public var createdAt: Date
    public var updatedAt: Date

    public init(
        id: EntityID, brandId: EntityID?, assetId: EntityID, assetBrandId: EntityID, title: String, moods: [String] = [],
        tempo: MusicTempo? = nil, bpm: Double? = nil, durationMs: Int? = nil, license: String = "", origin: MusicTrackOrigin = .upload,
        analysis: Analysis = Analysis(status: .done), mimeType: String = "audio/mpeg", bytes: Int = 0, sha256: String = "",
        originalFilename: String? = nil, canManage: Bool = false, createdAt: Date, updatedAt: Date
    ) {
        self.id = id
        self.brandId = brandId
        self.assetId = assetId
        self.assetBrandId = assetBrandId
        self.title = title
        self.moods = moods
        self.tempo = tempo
        self.bpm = bpm
        self.durationMs = durationMs
        self.license = license
        self.origin = origin
        self.analysis = analysis
        self.mimeType = mimeType
        self.bytes = bytes
        self.sha256 = sha256
        self.originalFilename = originalFilename
        self.canManage = canManage
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, brandId, assetId, assetBrandId, title, moods, tempo, bpm, durationMs, license, origin, analysis
        case mimeType, bytes, sha256, originalFilename, canManage, createdAt, updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(EntityID.self, forKey: .id)
        brandId = try c.decodeIfPresent(EntityID.self, forKey: .brandId)
        assetId = try c.decode(EntityID.self, forKey: .assetId)
        assetBrandId = try c.decodeIfPresent(EntityID.self, forKey: .assetBrandId) ?? brandId ?? ""
        title = try c.decode(String.self, forKey: .title)
        moods = try c.decodeIfPresent([String].self, forKey: .moods) ?? []
        tempo = try c.decodeIfPresent(MusicTempo.self, forKey: .tempo)
        bpm = try c.decodeIfPresent(Double.self, forKey: .bpm)
        durationMs = try c.decodeIfPresent(Int.self, forKey: .durationMs)
        license = try c.decodeIfPresent(String.self, forKey: .license) ?? ""
        origin = try c.decodeIfPresent(MusicTrackOrigin.self, forKey: .origin) ?? .unknown
        analysis = try c.decodeIfPresent(Analysis.self, forKey: .analysis) ?? Analysis(status: .unknown)
        mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType) ?? ""
        bytes = try c.decodeIfPresent(Int.self, forKey: .bytes) ?? 0
        sha256 = try c.decodeIfPresent(String.self, forKey: .sha256) ?? ""
        originalFilename = try c.decodeIfPresent(String.self, forKey: .originalFilename)
        canManage = try c.decodeIfPresent(Bool.self, forKey: .canManage) ?? false
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        updatedAt = try c.decode(Date.self, forKey: .updatedAt)
    }

    /// A track of the general library (every brand).
    public var isGeneral: Bool { brandId == nil }

    /// "2:05 · 104 BPM · Orta tempo" (what is known so far), as on the Mac.
    public var meta: String {
        var parts: [String] = []
        if let ms = durationMs, ms > 0 { parts.append(TurkishFormat.clock(ms: ms)) }
        if let bpm, bpm > 0 { parts.append("\(Int(bpm.rounded())) BPM") }
        if let tempo, tempo != .unknown { parts.append("\(tempo.label) tempo") }
        if analysis.status == .pending { parts.append("ölçülüyor…") }
        return parts.joined(separator: " · ")
    }
}

/// `GET /api/music/tracks`: a brand's tracks and the general ones, newest first.
public struct MusicTrackList: Codable, Sendable, Hashable {
    public var items: [MusicTrack]
    /// Music generation is switched on (Ayarlar → Yapay zekâ).
    public var generationEnabled: Bool
    /// The caller may add to the general library (the owner).
    public var canManageGlobal: Bool

    public init(items: [MusicTrack], generationEnabled: Bool = false, canManageGlobal: Bool = false) {
        self.items = items
        self.generationEnabled = generationEnabled
        self.canManageGlobal = canManageGlobal
    }

    enum CodingKeys: String, CodingKey { case items, generationEnabled, canManageGlobal }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decode([MusicTrack].self, forKey: .items)
        generationEnabled = try c.decodeIfPresent(Bool.self, forKey: .generationEnabled) ?? false
        canManageGlobal = try c.decodeIfPresent(Bool.self, forKey: .canManageGlobal) ?? false
    }

    /// The brand's own tracks (newest first).
    public var brandTracks: [MusicTrack] { items.filter { !$0.isGeneral } }
    /// The general library's tracks (newest first).
    public var generalTracks: [MusicTrack] { items.filter(\.isGeneral) }
}
