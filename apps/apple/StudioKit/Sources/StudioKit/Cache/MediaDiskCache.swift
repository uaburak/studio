import CryptoKit
import Foundation

/// Pictures and videos kept on disk (the app's Caches folder: the system may empty it to make
/// room; nothing is lost, it downloads again).
///
/// Assets never change (an asset id's bytes are fixed; the API sends `immutable`), so an entry
/// is never revalidated: once on disk, the next look costs no request at all. Entries are keyed
/// by scope (server + account), asset id and variant (a thumbnail width or the full file).
///
/// - Size bounded (default 1 GB): least recently used entries go first (the file's modification
///   date is its last use; a hit touches it).
/// - Writes are atomic (temporary file, then rename): a crash never leaves half a picture.
/// - `validate` rejects a broken file (it is deleted and downloaded again).
/// - Concurrent requests for the same entry share one download.
public actor MediaDiskCache {
    public enum Variant: Hashable, Sendable {
        /// A thumbnail `width` px wide.
        case thumbnail(Int)
        /// The whole file.
        case original

        var suffix: String {
            switch self {
            case .thumbnail(let width): "w\(width)"
            case .original: "orig"
            }
        }
    }

    public static let defaultLimit = 1024 * 1024 * 1024

    public let directory: URL
    public private(set) var limitBytes: Int
    private var index: [String: Entry]?
    private var running: [String: Task<Data, any Error>] = [:]
    private let fileManager = FileManager()

    private struct Entry {
        var bytes: Int
        var lastUse: Date
    }

    public init(directory: URL, limitBytes: Int = MediaDiskCache.defaultLimit) {
        self.directory = directory
        self.limitBytes = max(limitBytes, 1)
    }

    /// The app's cache folder for one scope (`scope`: server + account, see `StudioCacheScope`).
    public static func directory(in caches: URL, scope: String) -> URL {
        caches.appendingPathComponent("StudioMedia", isDirectory: true).appendingPathComponent(scope, isDirectory: true)
    }

    // MARK: Reading

    /// The entry's bytes from disk, downloading them once (`fetch`) when missing or broken.
    /// `store: false` hands the download back without keeping it.
    public func data(
        _ assetId: EntityID, _ variant: Variant,
        validate: @escaping @Sendable (Data) -> Bool = { !$0.isEmpty },
        fetch: @escaping @Sendable () async throws -> (data: Data, store: Bool)
    ) async throws -> Data {
        let key = Self.key(assetId, variant)
        if let hit = read(key) {
            if validate(hit) { return hit }
            remove(key)
        }
        if let task = running[key] { return try await task.value }
        let task = Task<Data, any Error> {
            let answer = try await fetch()
            if answer.store { self.write(answer.data, key: key) }
            return answer.data
        }
        running[key] = task
        defer { running[key] = nil }
        return try await task.value
    }

    /// The bytes on disk, nil when not cached (no download).
    public func cached(_ assetId: EntityID, _ variant: Variant) -> Data? {
        read(Self.key(assetId, variant))
    }

    /// Where the entry's file is (a video plays from there), nil when not cached.
    public func fileURL(_ assetId: EntityID, _ variant: Variant) -> URL? {
        let key = Self.key(assetId, variant)
        let url = path(key)
        guard fileManager.fileExists(atPath: url.path) else {
            loadIndex()
            index?[key] = nil
            return nil
        }
        touch(key, url)
        return url
    }

    // MARK: Writing

    public func store(_ data: Data, for assetId: EntityID, _ variant: Variant) {
        write(data, key: Self.key(assetId, variant))
    }

    /// Move a file downloaded whole (a video) into the cache.
    public func store(fileAt source: URL, for assetId: EntityID, _ variant: Variant) {
        let key = Self.key(assetId, variant)
        ensureDirectory()
        let target = path(key)
        try? fileManager.removeItem(at: target)
        do {
            try fileManager.moveItem(at: source, to: target)
        } catch {
            guard (try? fileManager.copyItem(at: source, to: target)) != nil else { return }
        }
        let bytes = (try? fileManager.attributesOfItem(atPath: target.path)[.size] as? Int) ?? 0
        record(key, bytes: bytes)
    }

    /// Download a whole file (a video) once and keep it; the next play is local. A download that
    /// stops early or comes back shorter than the server said is never kept (a partial video
    /// must not pass for the file). Returns where it is, nil when it could not be kept.
    @discardableResult
    public func cacheWholeFile(_ assetId: EntityID, request: URLRequest, session: URLSession) async -> URL? {
        if let local = fileURL(assetId, .original) { return local }
        let key = Self.key(assetId, .original)
        if let task = running[key] {
            _ = try? await task.value
            return fileURL(assetId, .original)
        }
        let task = Task<Data, any Error> {
            let (temporary, response) = try await session.download(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                try? FileManager.default.removeItem(at: temporary)
                throw StudioAPIError.unexpectedResponse("video download")
            }
            let size = (try? FileManager.default.attributesOfItem(atPath: temporary.path)[.size] as? Int64) ?? 0
            guard Self.isComplete(size: size, expected: http.expectedContentLength) else {
                try? FileManager.default.removeItem(at: temporary)
                throw StudioAPIError.unexpectedResponse("partial video")
            }
            self.store(fileAt: temporary, for: assetId, .original)
            return Data()
        }
        running[key] = task
        defer { running[key] = nil }
        _ = try? await task.value
        return fileURL(assetId, .original)
    }

    /// A download counts only when it has bytes and, when the server said how many, all of them.
    static func isComplete(size: Int64, expected: Int64) -> Bool {
        size > 0 && (expected <= 0 || size == expected)
    }

    // MARK: Size

    public var totalBytes: Int {
        loadIndex()
        return index?.values.reduce(0) { $0 + $1.bytes } ?? 0
    }

    public func setLimit(_ bytes: Int) {
        limitBytes = max(bytes, 1)
        prune()
    }

    /// Empty the cache (sign out, another account or server, "Önbelleği temizle").
    public func removeAll() {
        for task in running.values { task.cancel() }
        running = [:]
        try? fileManager.removeItem(at: directory)
        index = [:]
    }

    // MARK: Internals

    static func key(_ assetId: EntityID, _ variant: Variant) -> String {
        let digest = SHA256.hash(data: Data(assetId.utf8)).map { String(format: "%02x", $0) }.joined()
        return "\(digest.prefix(40)).\(variant.suffix)"
    }

    private func path(_ key: String) -> URL { directory.appendingPathComponent(key, isDirectory: false) }

    private func ensureDirectory() {
        try? fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    private func loadIndex() {
        guard index == nil else { return }
        var built: [String: Entry] = [:]
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        if let files = try? fileManager.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) {
            for file in files {
                guard let values = try? file.resourceValues(forKeys: Set(keys)), values.isRegularFile == true else { continue }
                // Leftover temporary files of an interrupted write.
                if file.lastPathComponent.hasPrefix(".tmp-") {
                    try? fileManager.removeItem(at: file)
                    continue
                }
                built[file.lastPathComponent] = Entry(bytes: values.fileSize ?? 0, lastUse: values.contentModificationDate ?? .distantPast)
            }
        }
        index = built
    }

    private func read(_ key: String) -> Data? {
        let url = path(key)
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
            loadIndex()
            index?[key] = nil
            return nil
        }
        touch(key, url)
        return data
    }

    private func touch(_ key: String, _ url: URL) {
        let now = Date()
        try? fileManager.setAttributes([.modificationDate: now], ofItemAtPath: url.path)
        loadIndex()
        if index?[key] != nil { index?[key]?.lastUse = now }
    }

    private func write(_ data: Data, key: String) {
        ensureDirectory()
        // Atomic: written to a temporary file in the same folder, then renamed over the entry.
        do {
            try data.write(to: path(key), options: .atomic)
        } catch {
            return
        }
        record(key, bytes: data.count)
    }

    private func record(_ key: String, bytes: Int) {
        loadIndex()
        index?[key] = Entry(bytes: bytes, lastUse: Date())
        prune()
    }

    private func remove(_ key: String) {
        try? fileManager.removeItem(at: path(key))
        loadIndex()
        index?[key] = nil
    }

    /// Least recently used first, down to 90 % of the limit (so one more picture does not prune
    /// again at once).
    private func prune() {
        loadIndex()
        guard var entries = index else { return }
        var total = entries.values.reduce(0) { $0 + $1.bytes }
        guard total > limitBytes else { return }
        let target = Int(Double(limitBytes) * 0.9)
        for (key, entry) in entries.sorted(by: { $0.value.lastUse < $1.value.lastUse }) {
            guard total > target else { break }
            try? fileManager.removeItem(at: path(key))
            entries[key] = nil
            total -= entry.bytes
        }
        index = entries
    }
}

/// The folder name of one server + account: entries of another account never mix with these.
public enum StudioCacheScope {
    public static func name(server: URL, account: String?) -> String {
        let raw = "\(server.absoluteString.lowercased())|\(account ?? "-")"
        return SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined().prefix(24).description
    }
}
