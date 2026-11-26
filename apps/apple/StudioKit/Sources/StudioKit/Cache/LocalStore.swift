import Foundation

/// The phone's own copy of what it last read from the server: one JSON file per list (and one
/// per version), in a folder per server + account (`StudioCacheScope`). Screens open from it at
/// once and stay readable offline; `StudioSync` brings it up to date with deltas.
///
/// Plain files, no database: each list is small (hundreds of rows), read whole and written whole
/// (atomically), and a broken or older-format file is simply dropped and fetched again.
public actor LocalStore {
    /// Bumped whenever a stored shape changes: an older folder is emptied and filled again.
    public static let schemaVersion = 1

    public let directory: URL
    /// The shape this build writes (`schemaVersion`; tests pass others).
    public let schema: Int
    private let fileManager = FileManager()
    private var checkedSchema = false

    /// `directory`: this scope's folder (`LocalStore.directory(in:scope:)`).
    public init(directory: URL, schema: Int = LocalStore.schemaVersion) {
        self.directory = directory
        self.schema = schema
    }

    /// Application Support (not Caches: the system does not empty it), excluded from backups.
    public static func directory(in support: URL, scope: String) -> URL {
        support.appendingPathComponent("StudioData", isDirectory: true).appendingPathComponent(scope, isDirectory: true)
    }

    /// One stored list: its rows and the token of the round that wrote them.
    public struct Snapshot<Item: Codable & Sendable>: Codable, Sendable {
        public var items: [Item]
        /// nil: written from a full list of a server without delta sync (the next round is full).
        public var syncToken: String?
        public var savedAt: Date

        public init(items: [Item], syncToken: String?, savedAt: Date = Date()) {
            self.items = items
            self.syncToken = syncToken
            self.savedAt = savedAt
        }
    }

    private struct Meta: Codable { var schema: Int }

    // MARK: Lists

    public func snapshot<Item: Codable & Sendable>(_ key: String, as type: Item.Type = Item.self) -> Snapshot<Item>? {
        prepare()
        guard let data = try? Data(contentsOf: file(key)) else { return nil }
        do {
            return try StudioJSON.decoder().decode(Snapshot<Item>.self, from: data)
        } catch {
            // Unreadable (an older shape, a broken write): forget it; the next round is full.
            try? fileManager.removeItem(at: file(key))
            return nil
        }
    }

    public func save<Item: Codable & Sendable>(_ snapshot: Snapshot<Item>, _ key: String) {
        prepare()
        guard let data = try? StudioJSON.encoder().encode(snapshot) else { return }
        try? data.write(to: file(key), options: .atomic)
    }

    /// Put rows into a stored list (a write the phone made): replaced by id, the token kept.
    public func upsert<Item: Codable & Sendable & Identifiable>(_ items: [Item], into key: String) where Item.ID == EntityID {
        guard var stored = snapshot(key, as: Item.self) else { return }
        for item in items {
            if let index = stored.items.firstIndex(where: { $0.id == item.id }) { stored.items[index] = item } else { stored.items.append(item) }
        }
        save(stored, key)
    }

    public func remove<Item: Codable & Sendable & Identifiable>(_ ids: Set<EntityID>, from key: String, as type: Item.Type) where Item.ID == EntityID {
        guard var stored = snapshot(key, as: Item.self) else { return }
        stored.items.removeAll { ids.contains($0.id) }
        save(stored, key)
    }

    /// Stored list keys starting with `prefix`.
    public func keys(prefix: String) -> [String] {
        prepare()
        let names = (try? fileManager.contentsOfDirectory(atPath: directory.path)) ?? []
        return names.filter { $0.hasPrefix(prefix) && $0.hasSuffix(".json") }.map { String($0.dropLast(5)) }
    }

    /// Stored keys starting with `prefix`, most recently written first (file modification date).
    public func keysByRecency(prefix: String) -> [String] {
        let dated = keys(prefix: prefix).map { key -> (String, Date) in
            let date = (try? file(key).resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return (key, date)
        }
        return dated.sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0 < $1.0 }.map(\.0)
    }

    public func forget(_ key: String) {
        try? fileManager.removeItem(at: file(key))
    }

    // MARK: Single records (versions: immutable but for their renders)

    public func record<Item: Codable & Sendable>(_ key: String, as type: Item.Type = Item.self) -> Item? {
        snapshot(key, as: Item.self)?.items.first
    }

    public func saveRecord<Item: Codable & Sendable>(_ item: Item, _ key: String) {
        save(Snapshot(items: [item], syncToken: nil), key)
    }

    // MARK: Housekeeping

    /// Bytes on disk.
    public var totalBytes: Int {
        guard let files = try? fileManager.subpathsOfDirectory(atPath: directory.path) else { return 0 }
        return files.reduce(0) { sum, name in
            let size = (try? fileManager.attributesOfItem(atPath: directory.appendingPathComponent(name).path)[.size] as? Int) ?? 0
            return sum + size
        }
    }

    /// Delete everything (sign out, another account or server, "Önbelleği temizle").
    public func removeAll() {
        try? fileManager.removeItem(at: directory)
        checkedSchema = false
    }

    /// Other scopes' folders (an earlier account or server) go: only the current one stays.
    public func removeOtherScopes() {
        let parent = directory.deletingLastPathComponent()
        guard let names = try? fileManager.contentsOfDirectory(atPath: parent.path) else { return }
        for name in names where name != directory.lastPathComponent {
            try? fileManager.removeItem(at: parent.appendingPathComponent(name))
        }
    }

    private func file(_ key: String) -> URL {
        let safe = key.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == "." ? String($0) : "_" }.joined()
        return directory.appendingPathComponent("\(safe).json", isDirectory: false)
    }

    /// Create the folder; an older schema empties it first.
    private func prepare() {
        guard !checkedSchema else { return }
        checkedSchema = true
        let metaURL = directory.appendingPathComponent("meta.json")
        if let data = try? Data(contentsOf: metaURL), let meta = try? JSONDecoder().decode(Meta.self, from: data), meta.schema == schema {
            return
        }
        try? fileManager.removeItem(at: directory)
        try? fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        var url = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        if let data = try? JSONEncoder().encode(Meta(schema: schema)) {
            try? data.write(to: metaURL, options: .atomic)
        }
    }
}
