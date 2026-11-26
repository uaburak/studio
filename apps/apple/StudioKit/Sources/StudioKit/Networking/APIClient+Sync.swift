import Foundation

// Delta sync (`updatedSince`, packages/contract/src/common.ts `SyncQuery`), the batch version
// endpoint and the thumbnail answer with its "original" marker.

/// A list page that may carry the delta-sync fields (absent from older servers).
public struct SyncPage<Item: Decodable & Sendable>: Decodable, Sendable {
    public var items: [Item]
    public var nextCursor: String?
    public var syncToken: String?
    public var deleted: [EntityID]?
    public var reset: Bool?
}

/// Every page of one delta (or full) round.
public struct SyncResult<Item: Sendable>: Sendable {
    public var items: [Item]
    /// The token of the first page (nil: the server does not know delta sync yet).
    public var syncToken: String?
    public var deleted: [EntityID]
    /// The answer is the whole list (asked with `0`, an old/unknown token, or an older server).
    public var isFull: Bool

    public init(items: [Item], syncToken: String?, deleted: [EntityID], isFull: Bool) {
        self.items = items
        self.syncToken = syncToken
        self.deleted = deleted
        self.isFull = isFull
    }
}

/// A thumbnail and whether the server sent the original instead (`x-studio-thumbnail: original`,
/// or the phone fell back to the full file because the route said 404/415).
public struct ThumbnailAnswer: Sendable {
    public var data: Data
    public var isOriginal: Bool
}

extension APIClient {
    /// The first token a client sends: "everything, and give me a token".
    public static let fullSyncToken = "0"

    /// Follow `nextCursor` with `updatedSince = token` (nil: `0`). An older server ignores the
    /// parameter: its answer has no token and counts as a full list.
    public func syncAll<T: Decodable & Sendable>(
        _ type: T.Type, _ path: String, query: [String: String?] = [:], token: String?, maxPages: Int = 40
    ) async throws(StudioAPIError) -> SyncResult<T> {
        var items: [T] = []
        var cursor: String?
        var firstToken: String?
        var deleted: [EntityID] = []
        var reset = false
        var sawToken = false
        for index in 0..<maxPages {
            var q = query
            q["limit"] = "100"
            q["cursor"] = cursor
            q["updatedSince"] = token ?? Self.fullSyncToken
            let page = try await get(SyncPage<T>.self, path, query: q)
            items += page.items
            if index == 0 {
                firstToken = page.syncToken
                deleted = page.deleted ?? []
                reset = page.reset ?? false
                sawToken = page.syncToken != nil
            }
            guard let next = page.nextCursor else { break }
            cursor = next
        }
        return SyncResult(items: items, syncToken: firstToken, deleted: deleted, isFull: token == nil || reset || !sawToken)
    }

    /// `GET /api/content-versions?ids=` in chunks of 50 (unknown ids are left out).
    public func contentVersions(ids: [EntityID]) async throws(StudioAPIError) -> [ContentVersion] {
        struct Batch: Decodable { var items: [ContentVersion] }
        var out: [ContentVersion] = []
        var unique: [EntityID] = []
        for id in ids where !unique.contains(id) { unique.append(id) }
        var start = 0
        while start < unique.count {
            let chunk = Array(unique[start..<min(start + 50, unique.count)])
            out += try await get(Batch.self, "/api/content-versions", query: ["ids": chunk.joined(separator: ",")]).items
            start += 50
        }
        return out
    }

    /// The thumbnail at `width` and whether it is really the original file.
    public func assetThumbnail(_ id: EntityID, width: Int) async throws(StudioAPIError) -> ThumbnailAnswer {
        var request = URLRequest(url: try assetThumbnailURL(id, width: width))
        for (name, value) in try await authHeaders() { request.setValue(value, forHTTPHeaderField: name) }
        let response: (Data, URLResponse)
        do {
            response = try await dataAndResponse(for: request)
        } catch {
            if Self.shouldFallBackToOriginal(error) { return ThumbnailAnswer(data: try await assetData(id), isOriginal: true) }
            throw error
        }
        let marker = (response.1 as? HTTPURLResponse)?.value(forHTTPHeaderField: "x-studio-thumbnail")
        return ThumbnailAnswer(data: response.0, isOriginal: marker?.lowercased() == "original")
    }
}
