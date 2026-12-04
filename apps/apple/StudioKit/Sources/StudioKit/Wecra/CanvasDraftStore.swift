import Foundation

/// The canvas's working drafts on this iPhone: one per post, as the Mac keeps them
/// (apps/desktop/src/shared/drafts.ts — the page's `DraftsBridge`): the canvas document as a Wecra
/// bundle plus what it was made on. Writing one never touches the API; versions are made only by
/// "Kaydet" and by leaving the editor with changes (WecraPostSession on the page).
///
/// Files: `<directory>/<contentId>.json` (the meta) and `<contentId>.wecra` (the bundle), each
/// written atomically, the bundle first, protected until the first unlock (the drafts are
/// written while the app goes to the background). `directory` is per server + account + role
/// (`StudioCacheScope`), so another account never sees them.
public struct CanvasDraftStore: Sendable {
    /// What a draft is of (everything but the document's bytes); the page's `DraftMeta`.
    public struct Meta: Codable, Equatable, Sendable {
        public var contentId: String
        public var baseVersion: Int
        public var baseVersionId: String?
        /// Milliseconds since the epoch (the page's `Date.now()`).
        public var savedAt: Double
        public var baseHash: String?
        public var docHash: String?

        public init(contentId: String, baseVersion: Int, baseVersionId: String?, savedAt: Double,
                    baseHash: String?, docHash: String?) {
            self.contentId = contentId
            self.baseVersion = baseVersion
            self.baseVersionId = baseVersionId
            self.savedAt = savedAt
            self.baseHash = baseHash
            self.docHash = docHash
        }
    }

    public enum StoreError: LocalizedError, Equatable {
        case badId
        case tooLarge

        public var errorDescription: String? {
            switch self {
            case .badId: "Taslak kimliği geçersiz."
            case .tooLarge: "Taslak çok büyük."
            }
        }
    }

    /// The largest draft kept (a bundle with pictures not yet uploaded): the Mac's `MAX_DRAFT_BYTES`.
    public static let maxBytes = 256 * 1024 * 1024

    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    /// `<Application Support>/WecraDrafts/<scope>`.
    public static func directory(in support: URL, scope: String) -> URL {
        support.appending(path: "WecraDrafts").appending(path: scope)
    }

    /// The API's ids only (the Mac's `DRAFT_ID`): nothing that walks out of the folder.
    public static func isValidId(_ id: String) -> Bool {
        guard (1...128).contains(id.count) else { return false }
        return id.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "_" || $0 == "-" }
    }

    private func files(_ contentId: String) throws -> (meta: URL, bundle: URL) {
        guard Self.isValidId(contentId) else { throw StoreError.badId }
        return (directory.appending(path: "\(contentId).json"), directory.appending(path: "\(contentId).wecra"))
    }

    /// Replaces the post's draft.
    public func save(_ meta: Meta, bundle: Data) throws {
        guard bundle.count <= Self.maxBytes else { throw StoreError.tooLarge }
        let (metaURL, bundleURL) = try files(meta.contentId)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        try bundle.write(to: bundleURL, options: options)
        try JSONEncoder().encode(meta).write(to: metaURL, options: options)
    }

    /// The post's draft, or nil (none, or half written: the meta goes last).
    public func load(_ contentId: String) throws -> (meta: Meta, bundle: Data)? {
        let (metaURL, bundleURL) = try files(contentId)
        guard let metaData = try? Data(contentsOf: metaURL),
              let meta = try? JSONDecoder().decode(Meta.self, from: metaData),
              meta.contentId == contentId,
              let bundle = try? Data(contentsOf: bundleURL) else { return nil }
        return (meta, bundle)
    }

    public func remove(_ contentId: String) throws {
        let (metaURL, bundleURL) = try files(contentId)
        try? FileManager.default.removeItem(at: metaURL)
        try? FileManager.default.removeItem(at: bundleURL)
    }

    /// A draft's meta without its bundle (nil: none, or half written).
    public func meta(_ contentId: String) -> Meta? {
        guard let (metaURL, bundleURL) = try? files(contentId),
              FileManager.default.fileExists(atPath: bundleURL.path),
              let data = try? Data(contentsOf: metaURL),
              let meta = try? JSONDecoder().decode(Meta.self, from: data),
              meta.contentId == contentId else { return nil }
        return meta
    }

    /// The posts with a draft here (newest first).
    public func list() -> [Meta] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        return names.filter { $0.hasSuffix(".json") }
            .compactMap { meta(String($0.dropLast(5))) }
            .sorted { $0.savedAt > $1.savedAt }
    }
}
