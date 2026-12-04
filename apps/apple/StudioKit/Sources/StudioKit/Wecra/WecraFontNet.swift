import CryptoKit
import Foundation

/// Google Fonts for the iPhone's Wecra page, as the Mac's main process gets them (Wecra's
/// googleFonts.ts: the catalog of `fonts.google.com/metadata/fonts`, a family's `METADATA.pb` and
/// TTF files from the google/fonts repository, Google's download list when the repository has no
/// folder for the family, the picker's previews from `fonts.googleapis.com/css2`).
///
/// A page can't read most of these (no CORS on fonts.google.com) and the web view keeps nothing
/// between launches (a non-persistent data store), so the page asks the app instead:
/// `studio-wecra://app/fonts-net/<host>/<path>?…` is fetched here and kept on disk (Caches), so a
/// family is downloaded once and works offline afterwards, as on the Mac.
///
/// - Only Google's font hosts, and only the paths the font code reads (`upstream`): nothing else
///   can be asked through it.
/// - Kept forever (a file of the repository, a gstatic file, a preview), except the catalog
///   (a week) and the download list (a month): a stale copy is answered at once and refreshed in
///   the background; offline, any kept copy is answered.
/// - Only answers (200, and a missing family's 404 for a week) are kept, never an error.
public actor WecraFontNet {
    /// The page's path prefix.
    public static let prefix = "/fonts-net/"

    /// A host and the paths of it the font code reads (`nil`: any path).
    static let allowed: [String: [String]?] = [
        "fonts.google.com": ["/metadata/fonts", "/download/list"],
        "raw.githubusercontent.com": ["/google/fonts/"],
        "fonts.gstatic.com": nil,
        "fonts.googleapis.com": ["/css2"],
    ]

    /// The upstream `https` address of a page's `/fonts-net/<host>/<path>` (percent-encoded path
    /// and query as the page sent them), or nil when it is not one of Google's font addresses.
    public static func upstream(path: String, query: String?) -> URL? {
        guard path.hasPrefix(prefix) else { return nil }
        let rest = path.dropFirst(prefix.count)
        guard let slash = rest.firstIndex(of: "/") else { return nil }
        let host = rest[..<slash].lowercased()
        let hostPath = String(rest[slash...])
        guard let rules = allowed[host] else { return nil }
        let segments = hostPath.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
        guard !segments.contains(where: { ["..", ".", "%2e%2e", "%2e"].contains($0.lowercased()) }) else { return nil }
        if let rules, !rules.contains(where: { $0.hasSuffix("/") ? hostPath.hasPrefix($0) : hostPath == $0 }) {
            return nil
        }
        var components = URLComponents()
        components.scheme = "https"
        components.host = host
        components.percentEncodedPath = hostPath
        components.percentEncodedQuery = query?.isEmpty == false ? query : nil
        return components.url
    }

    /// How long a kept answer is fresh (nil: for good).
    static func maxAge(of url: URL, status: Int) -> TimeInterval? {
        if status == 404 { return 7 * 86_400 }
        guard url.host == "fonts.google.com" else { return nil }
        return url.path == "/metadata/fonts" ? 7 * 86_400 : 30 * 86_400
    }

    public struct Answer: Sendable, Equatable {
        public var status: Int
        public var contentType: String
        public var body: Data
    }

    private struct Meta: Codable {
        var url: String
        var status: Int
        var contentType: String
        var fetchedAt: Date
    }

    public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    private let directory: URL
    private let fetch: Fetch
    private let now: @Sendable () -> Date
    private var inFlight: [String: Task<Answer, Never>] = [:]
    private var refreshing: Set<String> = []

    /// The app's: kept under Caches/WecraFonts, fetched with a session of its own.
    public static let shared: WecraFontNet = {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.urlCache = nil
        // A plain client name: Google's css2 then answers TrueType (what the engine reads), as to
        // the Mac's main process.
        config.httpAdditionalHeaders = ["User-Agent": "Studio"]
        let session = URLSession(configuration: config)
        return WecraFontNet(directory: caches.appending(path: "WecraFonts"), fetch: { try await session.data(for: $0) })
    }()

    public init(directory: URL, fetch: @escaping Fetch, now: @escaping @Sendable () -> Date = { Date() }) {
        self.directory = directory
        self.fetch = fetch
        self.now = now
    }

    /// The answer for an upstream address (`upstream(path:query:)`): kept, else fetched.
    public func answer(_ url: URL) async -> Answer {
        let key = Self.key(url)
        if let kept = read(key) {
            let fresh = Self.maxAge(of: url, status: kept.meta.status).map { now().timeIntervalSince(kept.meta.fetchedAt) < $0 } ?? true
            if !fresh { refreshInBackground(url, key: key) }
            return kept.answer
        }
        if let running = inFlight[key] { return await running.value }
        let task = Task { await self.download(url, key: key) ?? Answer(status: 502, contentType: "text/plain", body: Data("Google Fonts'a ulaşılamadı.".utf8)) }
        inFlight[key] = task
        let answer = await task.value
        inFlight[key] = nil
        return answer
    }

    /// Whether an answer for the address is kept (tests, diagnostics).
    public func isKept(_ url: URL) -> Bool { read(Self.key(url)) != nil }

    private func refreshInBackground(_ url: URL, key: String) {
        guard !refreshing.contains(key) else { return }
        refreshing.insert(key)
        Task {
            _ = await self.download(url, key: key)
            self.refreshDone(key)
        }
    }

    private func refreshDone(_ key: String) { refreshing.remove(key) }

    /// Fetches and keeps it (an answer worth keeping); nil when the network failed.
    private func download(_ url: URL, key: String) async -> Answer? {
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, response) = try? await fetch(request), let http = response as? HTTPURLResponse else { return nil }
        let type = http.value(forHTTPHeaderField: "Content-Type") ?? Self.contentType(of: url)
        let answer = Answer(status: http.statusCode, contentType: type, body: data)
        if http.statusCode == 200 || http.statusCode == 404 {
            write(key, Meta(url: url.absoluteString, status: http.statusCode, contentType: type, fetchedAt: now()), body: data)
        }
        return answer
    }

    static func key(_ url: URL) -> String {
        SHA256.hash(data: Data(url.absoluteString.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    static func contentType(of url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "ttf": "font/ttf"
        case "otf": "font/otf"
        case "woff2": "font/woff2"
        case "pb": "text/plain; charset=utf-8"
        default: "application/octet-stream"
        }
    }

    private func read(_ key: String) -> (meta: Meta, answer: Answer)? {
        guard let metaData = try? Data(contentsOf: directory.appending(path: "\(key).json")),
              let meta = try? JSONDecoder().decode(Meta.self, from: metaData),
              let body = try? Data(contentsOf: directory.appending(path: "\(key).bin"), options: .mappedIfSafe) else { return nil }
        return (meta, Answer(status: meta.status, contentType: meta.contentType, body: body))
    }

    private func write(_ key: String, _ meta: Meta, body: Data) {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            // The body first: a kept answer is one whose meta is there.
            try body.write(to: directory.appending(path: "\(key).bin"), options: .atomic)
            try JSONEncoder().encode(meta).write(to: directory.appending(path: "\(key).json"), options: .atomic)
        } catch {
            // Not kept: fetched again next time.
        }
    }
}
