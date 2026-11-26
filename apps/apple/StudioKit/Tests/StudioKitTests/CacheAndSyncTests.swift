import CoreGraphics
import Foundation
import ImageIO
import Synchronization
import Testing
import UniformTypeIdentifiers
@testable import StudioKit

/// İŞ 2: pictures on disk (never downloaded twice), lists on disk brought up to date with deltas,
/// and no request per post for the grid's versions.
@Suite("Disk cache and delta sync")
struct CacheAndSyncTests {
    private static func tempDir() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("studio-cache-test-\(UUID().uuidString)", isDirectory: true)
    }

    private final class Count: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        func add() { lock.withLock { n += 1 } }
        var value: Int { lock.withLock { n } }
    }

    private static let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    private static func png(width: Int, height: Int) -> Data {
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.9, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let out = NSMutableData()
        let destination = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(destination, context.makeImage()!, nil)
        CGImageDestinationFinalize(destination)
        return out as Data
    }

    // MARK: - Media

    @Test func aPictureSeenOnceIsNeverDownloadedAgain() async throws {
        let dir = Self.tempDir()
        let count = Count()
        let cache = MediaDiskCache(directory: dir)
        for _ in 0..<3 {
            let data = try await cache.data("a1", .thumbnail(480)) { count.add(); return (Data("resim".utf8), true) }
            #expect(data == Data("resim".utf8))
        }
        #expect(count.value == 1)
        // Next launch (a new cache on the same folder): still no download.
        let relaunched = MediaDiskCache(directory: dir)
        _ = try await relaunched.data("a1", .thumbnail(480)) { count.add(); return (Data(), true) }
        #expect(count.value == 1)
        // Another variant is another entry.
        _ = try await relaunched.data("a1", .original) { count.add(); return (Data("tam".utf8), true) }
        #expect(count.value == 2)
    }

    @Test func leastRecentlyUsedGoFirst() async throws {
        let cache = MediaDiskCache(directory: Self.tempDir(), limitBytes: 250)
        let blob = Data(repeating: 7, count: 100)
        await cache.store(blob, for: "a", .original)
        try await Task.sleep(for: .milliseconds(10))
        await cache.store(blob, for: "b", .original)
        try await Task.sleep(for: .milliseconds(10))
        _ = await cache.cached("a", .original) // "a" used again: "b" is now the oldest
        try await Task.sleep(for: .milliseconds(10))
        await cache.store(blob, for: "c", .original)
        #expect(await cache.cached("b", .original) == nil)
        #expect(await cache.cached("a", .original) != nil)
        #expect(await cache.cached("c", .original) != nil)
        #expect(await cache.totalBytes <= 250)
    }

    @Test func concurrentRequestsShareOneDownload() async throws {
        let cache = MediaDiskCache(directory: Self.tempDir())
        let count = Count()
        try await withThrowingTaskGroup(of: Data.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    try await cache.data("v", .thumbnail(240)) {
                        count.add()
                        try await Task.sleep(for: .milliseconds(80))
                        return (Data("bir kez".utf8), true)
                    }
                }
            }
            for try await data in group { #expect(data == Data("bir kez".utf8)) }
        }
        #expect(count.value == 1)
    }

    @Test func aBrokenFileIsDownloadedAgain() async throws {
        let dir = Self.tempDir()
        let cache = MediaDiskCache(directory: dir)
        let good = Self.png(width: 8, height: 10)
        await cache.store(Data("bozuk".utf8), for: "p", .thumbnail(160))
        let count = Count()
        let data = try await cache.data("p", .thumbnail(160), validate: { ImageDownsampler.pixelSize(of: $0) != nil }) {
            count.add()
            return (good, true)
        }
        #expect(count.value == 1)
        #expect(data == good)
        #expect(await cache.cached("p", .thumbnail(160)) == good)
    }

    @Test func clearingEmptiesIt() async throws {
        let cache = MediaDiskCache(directory: Self.tempDir())
        await cache.store(Data("x".utf8), for: "a", .original)
        #expect(await cache.totalBytes == 1)
        await cache.removeAll()
        #expect(await cache.cached("a", .original) == nil)
        #expect(await cache.totalBytes == 0)
    }

    @Test func aPartialVideoIsNotKept() {
        #expect(MediaDiskCache.isComplete(size: 100, expected: 100))
        #expect(MediaDiskCache.isComplete(size: 100, expected: -1))
        #expect(!MediaDiskCache.isComplete(size: 60, expected: 100))
        #expect(!MediaDiskCache.isComplete(size: 0, expected: -1))
    }

    /// The server answers the thumbnail with the 2160×2700 original: one download, the phone
    /// keeps a small thumbnail, the next look costs nothing.
    @Test func anOriginalInsteadOfAThumbnailIsShrunkAndKept() async throws {
        let host = uniqueHost()
        let original = Self.png(width: 2160, height: 2700)
        let session = StubURLProtocol.session(host: host) { request, _ in
            #expect(request.url?.path == "/api/assets/r1/thumbnail")
            return .init(status: 200, body: original, headers: ["Content-Type": "image/png", "x-studio-thumbnail": "original"])
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, session: session)
        let media = MediaDiskCache(directory: Self.tempDir())
        let service = RemoteStudioDataService(client: client, media: media)
        let first = try await service.thumbnailData(assetId: "r1", width: 420)
        let size = try #require(ImageDownsampler.pixelSize(of: first))
        #expect(size.width <= 480 && size.width >= 400)
        #expect(first.count < original.count)
        _ = try await service.thumbnailData(assetId: "r1", width: 420)
        #expect(StubURLProtocol.recorded(host: host).count == 1)
    }

    // MARK: - Lists

    private static func content(_ id: String, brand: String = "b1", title: String = "Post", deleted: Bool = false, version: Int? = 1) -> Content {
        Content(id: id, brandId: brand, type: .post, title: title, status: .draft, targetPlatforms: [.instagram], caption: "",
                currentVersion: version.map { ContentVersionRef(id: "\(id)-v\($0)", version: $0, contentHash: String(repeating: "a", count: 64), updatedAt: t0) },
                createdAt: t0, updatedAt: t0, deletedAt: deleted ? t0 : nil)
    }

    private static func page(_ items: [Content], token: String?, deleted: [String] = [], reset: Bool = false) throws -> Data {
        var object: JSONObject = [
            "items": try JSONDecoder().decode(JSONValue.self, from: StudioJSON.encoder().encode(items)),
            "nextCursor": .null,
        ]
        if let token {
            object["syncToken"] = .string(token)
            object["deleted"] = .array(deleted.map(JSONValue.string))
            if reset { object["reset"] = .bool(true) }
        }
        return try StudioJSON.encoder().encode(JSONValue.object(object))
    }

    private static func query(_ request: URLRequest, _ name: String) -> String? {
        URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == name }?.value
    }

    /// Answers by round: the handler gets the `updatedSince` it was sent.
    private func makeSync(dir: URL, _ answer: @escaping @Sendable (String?) throws -> Data) -> (StudioSync, String) {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { request, _ in
            .init(status: 200, body: try answer(Self.query(request, "updatedSince")))
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, session: session)
        return (StudioSync(client: client, store: LocalStore(directory: dir)), host)
    }

    @Test func listsOpenFromDiskAndApplyDeltas() async throws {
        let dir = Self.tempDir()
        let spec = SyncSpecs.contents(brandId: "b1")
        let (sync, host) = makeSync(dir: dir) { since in
            switch since {
            case "0": try Self.page([Self.content("c1"), Self.content("c2"), Self.content("c3")], token: "s1.a")
            case "s1.a": try Self.page([Self.content("c2", title: "Değişti"), Self.content("c4"), Self.content("c3", deleted: true)],
                                      token: "s1.b", deleted: ["c1"])
            default: try Self.page([], token: "s1.c")
            }
        }
        let first = try await sync.sync(spec)
        #expect(first.map(\.id) == ["c3", "c2", "c1"])

        // Next launch: the screen fills from disk before any request.
        let relaunched = StudioSync(client: APIClient(baseURL: URL(string: "https://\(host)")!), store: LocalStore(directory: dir))
        #expect(await relaunched.cached(spec)?.map(\.id) == ["c3", "c2", "c1"])

        // The delta: changed, added, trashed and removed rows.
        let second = try await sync.sync(spec)
        #expect(second.map(\.id) == ["c4", "c2"])
        #expect(second.first { $0.id == "c2" }?.title == "Değişti")
        let sent = StubURLProtocol.recorded(host: host).map { Self.query($0.0, "updatedSince") }
        #expect(sent == ["0", "s1.a"])
        #expect(await sync.cached(spec)?.map(\.id) == ["c4", "c2"])
    }

    @Test func aResetReplacesAndAnOlderServerAnswersInFull() async throws {
        let spec = SyncSpecs.contents(brandId: "b1")
        let (sync, host) = makeSync(dir: Self.tempDir()) { since in
            switch since {
            case "0": try Self.page([Self.content("c1"), Self.content("c2")], token: "s1.a")
            default: try Self.page([Self.content("c9")], token: "s1.z", reset: true)
            }
        }
        _ = try await sync.sync(spec)
        #expect(try await sync.sync(spec).map(\.id) == ["c9"])
        _ = host

        // A server without delta sync: no token, every round in full (and still kept on disk).
        let (old, oldHost) = makeSync(dir: Self.tempDir()) { _ in try Self.page([Self.content("c1")], token: nil) }
        _ = try await old.sync(spec)
        _ = try await old.sync(spec)
        let sent = StubURLProtocol.recorded(host: oldHost).map { Self.query($0.0, "updatedSince") }
        #expect(sent == ["0", "0"])
        #expect(await old.cached(spec)?.map(\.id) == ["c1"])
    }

    @Test func offlineTheLastListStaysReadable() async throws {
        let dir = Self.tempDir()
        let spec = SyncSpecs.contents(brandId: "b1")
        let online = Mutex(true)
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { _, _ in
            guard online.withLock({ $0 }) else { throw URLError(.notConnectedToInternet) }
            return .init(status: 200, body: try Self.page([Self.content("c1")], token: "s1.a"))
        }
        let sync = StudioSync(client: APIClient(baseURL: URL(string: "https://\(host)")!, session: session), store: LocalStore(directory: dir))
        _ = try await sync.sync(spec)
        online.withLock { $0 = false }
        await #expect(throws: (any Error).self) { try await sync.sync(spec) }
        #expect(await sync.cached(spec)?.map(\.id) == ["c1"])
    }

    @Test func anOlderSchemaIsDroppedAndFilledAgain() async throws {
        let dir = Self.tempDir()
        let v1 = LocalStore(directory: dir, schema: 1)
        await v1.save(LocalStore.Snapshot(items: [Self.content("c1")], syncToken: "s1.a"), "contents.b1")
        #expect(await v1.snapshot("contents.b1", as: Content.self)?.items.count == 1)
        let v2 = LocalStore(directory: dir, schema: 2)
        #expect(await v2.snapshot("contents.b1", as: Content.self) == nil)
        // Signing out empties it.
        await v2.save(LocalStore.Snapshot(items: [Self.content("c2")], syncToken: nil), "contents.b1")
        await v2.removeAll()
        #expect(await v2.snapshot("contents.b1", as: Content.self) == nil)
    }

    @Test func writesMadeHereUpdateTheKeptList() async throws {
        let spec = SyncSpecs.contents(brandId: "b1")
        let (sync, _) = makeSync(dir: Self.tempDir()) { _ in try Self.page([Self.content("c1")], token: "s1.a") }
        _ = try await sync.sync(spec)
        var approved = Self.content("c1")
        approved.status = .approved
        await sync.upsert([approved], in: spec)
        #expect(await sync.cached(spec)?.first?.status == .approved)
        await sync.forgetContent("c1")
        #expect(await sync.cached(spec)?.isEmpty == true)
    }

    // MARK: - Versions (no N+1)

    private static func version(_ contentId: String) -> ContentVersion {
        ContentVersion(id: "\(contentId)-v1", contentId: contentId, version: 1, contentHash: String(repeating: "a", count: 64),
                       createdAt: t0, updatedAt: t0,
                       slides: [Slide(html: "<html></html>", width: 1080, height: 1350, renderedAssetId: "r-\(contentId)")])
    }

    @Test func thirtyPostsCostOneVersionRequestThenNone() async throws {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { request, _ in
            #expect(request.url?.path == "/api/content-versions")
            let ids = (Self.query(request, "ids") ?? "").split(separator: ",").map(String.init)
            let versions = ids.map { Self.version(String($0.dropLast(3))) }
            let body = try StudioJSON.encoder().encode(["items": versions])
            return .init(status: 200, body: body)
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, session: session)
        let dir = Self.tempDir()
        let service = RemoteStudioDataService(client: client, sync: StudioSync(client: client, store: LocalStore(directory: dir)))
        let contents = (1...30).map { Self.content("c\($0)") }
        let first = await service.currentVersions(of: contents)
        #expect(first.versions.count == 30)
        #expect(first.failed.isEmpty)
        #expect(StubURLProtocol.recorded(host: host).count == 1)
        // Again, and after a relaunch: every version is fresh on disk.
        _ = await service.currentVersions(of: contents)
        let relaunched = RemoteStudioDataService(client: client, sync: StudioSync(client: client, store: LocalStore(directory: dir)))
        _ = await relaunched.currentVersions(of: contents)
        #expect(StubURLProtocol.recorded(host: host).count == 1)
        // A version whose renders arrived since (newer `updatedAt`) is fetched again, alone.
        var moved = Self.content("c7")
        moved.currentVersion?.updatedAt = Self.t0.addingTimeInterval(60)
        let again = await relaunched.currentVersions(of: [moved])
        #expect(again.versions.count == 1)
        #expect(StubURLProtocol.recorded(host: host).count == 2)
    }

    @Test func anOlderServerWithoutTheBatchEndpointStillWorks() async throws {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { request, _ in
            let path = request.url?.path ?? ""
            if path == "/api/content-versions" {
                return .init(status: 404, body: Data(#"{"error":{"code":"not_found","message":"Not Found"}}"#.utf8))
            }
            let id = path.split(separator: "/")[2]
            return .init(status: 200, body: try StudioJSON.encoder().encode(Self.version(String(id))))
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, session: session)
        let service = RemoteStudioDataService(client: client, sync: StudioSync(client: client, store: LocalStore(directory: Self.tempDir())))
        let contents = (1...3).map { Self.content("c\($0)") }
        #expect(await service.currentVersions(of: contents).versions.count == 3)
        #expect(StubURLProtocol.recorded(host: host).count == 4) // the 404 once, then one per post
        _ = await service.currentVersions(of: contents)
        #expect(StubURLProtocol.recorded(host: host).count == 4) // kept on disk
    }
}
