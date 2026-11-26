import Foundation
import Synchronization
import StudioKit
import UIKit
@testable import StudioClient

/// An in-memory `ClientBackend`: canned data, counted requests, a switch to act offline.
final class FakeClientBackend: ClientBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [String: Int] = [:]
    var offline = false
    var brandList = [ClientBrand(id: "b1", name: "Gituar"), ClientBrand(id: "b2", name: "Kahve Evi")]
    var posts: [EntityID: [ClientContentSummary]] = [:]
    var details: [EntityID: ClientContent] = [:]
    var notes: [EntityID: [ClientFeedback]] = [:]
    var uploadList: [ClientUpload] = []
    var cachedPosts: [EntityID: [ClientContentSummary]] = [:]
    var approveError: StudioAPIError?
    private(set) var lastApprove: (id: EntityID, hash: String, comment: String?)?
    private(set) var lastChanges: ClientFeedbackCreate?
    private(set) var cleared = false

    static let hash = String(repeating: "ab", count: 32)

    static func summary(_ id: EntityID, brand: EntityID = "b1", state: ClientContentState = .awaitingApproval, type: ContentType = .carousel, slides: Int = 2) -> ClientContentSummary {
        ClientContentSummary(
            id: id, brandId: brand, type: type, title: "Post \(id)", caption: "Açıklama \(id)", state: state, mode: .approval,
            version: 2, contentHash: hash, slideCount: slides, coverAssetId: "cover-\(id)", sharedAt: Date().addingTimeInterval(-3600))
    }

    static func content(_ summary: ClientContentSummary, video: Bool = false) -> ClientContent {
        let slides = (0..<summary.slideCount).map {
            ClientSlide(index: $0, width: 1080, height: video ? 1920 : 1350, imageAssetId: "img-\(summary.id)-\($0)", videoAssetId: video ? "vid-\(summary.id)" : nil)
        }
        return ClientContent(
            summary: summary, message: "Renklere bakar mısınız?", slides: slides,
            schedules: [ClientSchedule(platform: .instagram, scheduledAt: Date().addingTimeInterval(86_400), status: .scheduled)])
    }

    init() {
        let a = Self.summary("c1")
        let b = Self.summary("c2", state: .changesRequested)
        let c = Self.summary("c3", state: .published, type: .reel, slides: 1)
        posts["b1"] = [a, b, c]
        posts["b2"] = [Self.summary("d1", brand: "b2", state: .scheduled)]
        for post in [a, b] { details[post.id] = Self.content(post) }
        details[c.id] = Self.content(c, video: true)
        notes["c1"] = [ClientFeedback(id: "f1", contentId: "c1", version: 2, author: .init(kind: .client, name: "Ayşe"), kind: .changesRequested,
                                      body: "Logo büyük", slideIndex: 0, x: 0.3, y: 0.4, mine: true, createdAt: Date().addingTimeInterval(-600))]
        uploadList = [ClientUpload(id: "u1", brandId: "b1", kind: .image, mimeType: "image/jpeg", bytes: 2048, originalFilename: "vitrin.jpg",
                                   note: "Vitrin", mine: true, createdAt: Date())]
    }

    func count(_ key: String) -> Int { lock.withLock { calls[key] ?? 0 } }
    private func hit(_ key: String) throws {
        lock.withLock { calls[key, default: 0] += 1 }
        if offline { throw StudioAPIError.offline }
    }

    func me() async throws -> AccountMe { try hit("me"); throw StudioAPIError.cancelled }
    func sessions() async throws -> [AccountSessionInfo] {
        try hit("sessions")
        return [AccountSessionInfo(id: "s1", deviceName: "iPhone", platform: .ios, createdAt: Date(), lastSeenAt: Date(), expiresAt: Date(), current: true)]
    }
    func endSession(_ id: EntityID) async throws { try hit("endSession") }
    func changePassword(current: String, new: String) async throws { try hit("password") }
    func logout() async throws { try hit("logout") }
    func deleteAccount(password: String) async throws { try hit("delete") }

    func brands() async throws -> [ClientBrand] { try hit("brands"); return brandList }
    func cachedBrands() async -> [ClientBrand]? { nil }
    func contents(brandId: EntityID) async throws -> [ClientContentSummary] { try hit("contents-\(brandId)"); return posts[brandId] ?? [] }
    func cachedContents(brandId: EntityID) async -> [ClientContentSummary]? { cachedPosts[brandId] }
    func content(_ id: EntityID) async throws -> ClientContent {
        try hit("content-\(id)")
        guard let detail = details[id] else { throw StudioAPIError.server(status: 404, code: .notFound, message: "yok", issues: []) }
        return detail
    }
    func cachedContent(_ id: EntityID) async -> ClientContent? { details[id] }
    func feedback(contentId: EntityID) async throws -> [ClientFeedback] { try hit("feedback"); return notes[contentId] ?? [] }
    func cachedFeedback(contentId: EntityID) async -> [ClientFeedback]? { notes[contentId] }
    func calendar(brandId: EntityID, from: Date, to: Date) async throws -> ClientCalendar {
        try hit("calendar")
        return ClientCalendar(from: from, to: to, items: [
            ClientCalendarItem(contentId: "c1", brandId: brandId, type: .post, title: "Kampanya", platform: .instagram, scheduledAt: Date().addingTimeInterval(7200), status: .scheduled, coverAssetId: nil),
            ClientCalendarItem(contentId: "c3", brandId: brandId, type: .reel, title: nil, platform: .facebook, scheduledAt: Date().addingTimeInterval(-86_400 * 3), status: .published, coverAssetId: "cover-c3"),
        ])
    }
    func cachedCalendar(brandId: EntityID) async -> ClientCalendar? { nil }
    func performance(brandId: EntityID, days: Int) async throws -> ClientPerformance {
        try hit("performance-\(days)")
        return ClientPerformance(from: Date().addingTimeInterval(-86_400 * Double(days)), to: Date(), posts: 3,
                                 totals: ClientMetrics(reach: 12_400, views: nil, likes: 300, comments: 20, saves: 9, shares: 4),
                                 top: [.init(contentId: "c3", type: .reel, title: "En iyi", platform: .instagram, publishedAt: Date(), permalink: "https://instagram.com/p/x", coverAssetId: "cover-c3", metrics: ClientMetrics(reach: 9000, likes: 200))])
    }
    func cachedPerformance(brandId: EntityID, days: Int) async -> ClientPerformance? { nil }
    func uploads(brandId: EntityID) async throws -> [ClientUpload] { try hit("uploads"); return uploadList }
    func cachedUploads(brandId: EntityID) async -> [ClientUpload]? { nil }

    func approve(_ content: ClientContentSummary, comment: String?) async throws -> ClientContent {
        try hit("approve")
        lastApprove = (content.id, content.contentHash, comment)
        if let approveError { throw approveError }
        var summary = content
        summary.state = .approved
        summary.decidedAt = Date()
        return Self.content(summary)
    }
    func requestChanges(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientContent {
        try hit("changes")
        lastChanges = input
        var summary = posts.values.flatMap { $0 }.first { $0.id == contentId } ?? Self.summary(contentId)
        summary.state = .changesRequested
        return Self.content(summary)
    }
    func comment(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientFeedback {
        try hit("comment")
        return ClientFeedback(id: "f9", contentId: contentId, version: 2, author: .init(kind: .client, name: "Ayşe"), kind: .comment, body: input.body, mine: true, createdAt: Date())
    }
    func upload(_ file: UploadFile, brandId: EntityID, note: String, progress: (@Sendable (Double) -> Void)?) async throws -> ClientUpload {
        try hit("upload")
        return ClientUpload(id: "u2", brandId: brandId, kind: .image, mimeType: file.mimeType, bytes: file.byteCount, originalFilename: file.filename, note: note, mine: true, createdAt: Date())
    }

    func thumbnailData(assetId: EntityID, width: Int) async throws -> Data { try hit("thumb"); return Self.png }
    func mediaData(assetId: EntityID) async throws -> Data { try hit("media"); return Self.png }
    func mediaFile(assetId: EntityID) async -> URL? { nil }
    func clearLocalData() async { cleared = true }

    static let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")!
}

@MainActor
enum ClientTestKit {
    static let server = URL(string: "https://studio-api.example.com")!

    static func account(role: UserRole = .client, server: URL = ClientTestKit.server) -> AccountSession {
        AccountSession(token: "sus_" + String(repeating: "t", count: 43), serverURL: server, userId: "u1", email: "ayse@musteri.com",
                       name: "Ayşe", role: role, expiresAt: Date().addingTimeInterval(86_400))
    }

    static func defaults() -> UserDefaults {
        let name = "client-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    /// A signed-in model on the fake backend, loaded.
    static func model(_ backend: FakeClientBackend = FakeClientBackend(), signedIn: Bool = true) async -> ClientAppModel {
        let store = InMemoryAccountSessionStore(signedIn ? account() : nil)
        let model = ClientAppModel(server: server, sessionStore: store, defaults: defaults()) { _, _ in backend }
        if signedIn { await model.start() }
        return model
    }

    /// Puts a controller in a window and lays it out (screens build their views then).
    static func host(_ controller: UIViewController) -> UIWindow {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        controller.view.layoutIfNeeded()
        return window
    }

    static func settle(_ seconds: Double = 0.3) async {
        try? await Task.sleep(for: .seconds(seconds))
    }
}

/// URLProtocol stub for the debug-launch test (requests to one host).
final class ClientStubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: (@Sendable (URLRequest) -> (Int, Data))?

    static func session(_ handler: @escaping @Sendable (URLRequest) -> (Int, Data)) -> URLSession {
        self.handler = handler
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ClientStubProtocol.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Self.handler?(request) ?? (500, Data())
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
