import Foundation
import StudioKit
import Synchronization
@testable import StudioIOS

/// A Studio API in memory for the Wecra tests (nothing leaves the simulator): one carousel post
/// whose current version carries the Mac's fixture document (`.wecra` from the Mac reference),
/// its brand's profile with the Montserrat files of the design-kit's Venta fixture as the brand's
/// font assets, and what a canvas save sends (asset uploads, a version, the check job) recorded.
final class WecraStubServer: @unchecked Sendable {
    static let contentId = "content-wecra"
    static let brandId = "brand-wecra"
    static let documentAsset = "asset-document"

    struct Request: Sendable {
        var method: String
        var path: String
        var query: String?
        var authorization: String?
        var contentType: String?
        var body: Data
    }

    struct Reply: Sendable {
        var status: Int
        var body: Data
        var contentType = "application/json"
    }

    let host: String
    let client: APIClient
    private let state = Mutex<State>(State())

    struct State {
        var requests: [Request] = []
        var assets: [String: Data] = [:]
        var currentVersion = 2
        var contentStatus = "draft"
        var brandFonts = true
        var uploads = 0
        /// The next version create answers 409 (another version landed meanwhile).
        var conflictOnce = false
        /// Bodies of the versions created and the jobs queued (JSON).
        var createdVersions: [Data] = []
        var jobs: [Data] = []
        /// The document each created version carries (`editorDocument`, JSON), by version
        /// number: a saved version opens again as it was saved.
        var versionDocuments: [Int: Data] = [:]
        /// The size of each uploaded file (multipart's `file` part).
        var uploadSizes: [Int] = []
    }

    var uploadSizes: [Int] { state.withLock { $0.uploadSizes } }

    var requests: [Request] { state.withLock { $0.requests } }
    var createdVersions: [[String: Any]] { state.withLock { $0.createdVersions }.compactMap(Self.object) }
    var jobs: [[String: Any]] { state.withLock { $0.jobs }.compactMap(Self.object) }

    private static func object(_ data: Data) -> [String: Any]? {
        try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }
    var uploads: Int { state.withLock { $0.uploads } }

    func update(_ change: (inout State) -> Void) { state.withLock { change(&$0) } }

    static var repo: URL { IOSWecraEngineTests.repo }

    /// The server with the Mac's fixture document as the post's v2 (throws XCTSkip-able when the
    /// reference has not been made).
    static func withFixture(brandFonts: Bool = true) throws -> WecraStubServer {
        let bundle = try Data(contentsOf: IOSWecraEngineTests.referenceDir.appending(path: "fixture.wecra"))
        let fonts = repo.appending(path: "packages/design-kit/test/fixtures/venta/fonts")
        let server = WecraStubServer()
        server.update {
            $0.brandFonts = brandFonts
            $0.assets[documentAsset] = bundle
            $0.assets["font-montserrat-latin"] = try? Data(contentsOf: fonts.appending(path: "montserrat-latin-wght-normal.woff2"))
            $0.assets["font-montserrat-latin-ext"] = try? Data(contentsOf: fonts.appending(path: "montserrat-latin-ext-wght-normal.woff2"))
        }
        return server
    }

    init() {
        host = "wecra-\(UUID().uuidString.lowercased()).invalid"
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WecraStubProtocol.self]
        client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: StaticAuth(),
                           session: URLSession(configuration: configuration))
        WecraStubProtocol.servers.withLock { $0[host] = self }
    }

    deinit {
        let host = host
        WecraStubProtocol.servers.withLock { _ = $0.removeValue(forKey: host) }
    }

    struct StaticAuth: AuthProvider {
        func headers() async throws -> [String: String] { ["Authorization": "Bearer sus_test"] }
    }

    static let now = "2026-12-04T10:00:00.000Z"
    static let hash = String(repeating: "a", count: 64)

    func content() -> [String: Any] {
        let (version, status) = state.withLock { ($0.currentVersion, $0.contentStatus) }
        return [
            "id": Self.contentId, "brandId": Self.brandId, "type": "carousel", "title": "Wecra sınama",
            "brief": "", "status": status, "targetPlatforms": ["instagram"], "caption": "",
            "currentVersion": ["id": "version-\(version)", "version": version, "contentHash": Self.hash],
            "approval": NSNull(), "createdAt": Self.now, "updatedAt": Self.now,
        ]
    }

    func version(_ number: Int) -> [String: Any] {
        let saved = state.withLock { $0.versionDocuments[number] }
        let document = saved.flatMap(Self.object) ?? ["kind": "wecra", "assetId": Self.documentAsset, "format": 2]
        return [
            "id": "version-\(number)", "contentId": Self.contentId, "version": number, "origin": "manual_edit",
            "contentHash": Self.hash, "slideCount": 2, "note": NSNull(), "jobId": NSNull(),
            "createdAt": Self.now, "updatedAt": Self.now, "slides": [],
            "editorDocument": document,
        ]
    }

    /// The `file` part of a multipart upload (the asset's bytes), else the body as it is.
    static func uploadedBytes(_ body: Data, contentType: String?) -> Data {
        guard let contentType, contentType.lowercased().hasPrefix("multipart/form-data"),
              let boundary = contentType.components(separatedBy: "boundary=").last?
                .trimmingCharacters(in: CharacterSet(charactersIn: "\" ")), !boundary.isEmpty else { return body }
        let separator = Data("--\(boundary)".utf8)
        let headerEnd = Data("\r\n\r\n".utf8)
        var cursor = body.startIndex
        while let start = body.range(of: separator, in: cursor..<body.endIndex) {
            guard let next = body.range(of: separator, in: start.upperBound..<body.endIndex) else { break }
            let part = body[start.upperBound..<next.lowerBound]
            if let headers = part.range(of: headerEnd) {
                let head = String(decoding: part[part.startIndex..<headers.lowerBound], as: UTF8.self)
                if head.contains("name=\"file\"") {
                    var content = part[headers.upperBound..<part.endIndex]
                    // The part ends with CRLF before the next boundary.
                    if content.count >= 2, content.suffix(2) == Data("\r\n".utf8) { content = content.dropLast(2) }
                    return Data(content)
                }
            }
            cursor = next.lowerBound
        }
        return body
    }

    func profile() -> [String: Any]? {
        guard state.withLock({ $0.brandFonts }),
              let data = try? Data(contentsOf: Self.repo.appending(path: "packages/design-kit/test/fixtures/venta/brand.json")),
              var tokens = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        tokens["fileAssets"] = [
            "fonts/montserrat-latin-wght-normal.woff2": "font-montserrat-latin",
            "fonts/montserrat-latin-ext-wght-normal.woff2": "font-montserrat-latin-ext",
        ]
        return [
            "id": "profile-1", "brandId": Self.brandId, "version": 1, "status": "approved", "isCurrent": true,
            "tokens": tokens, "designRules": "", "voice": "", "createdAt": Self.now, "updatedAt": Self.now,
            "approvedAt": Self.now,
        ]
    }

    private static func json(_ object: Any, status: Int = 200) -> Reply {
        Reply(status: status, body: (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }

    private static func error(_ status: Int, _ code: String, _ message: String) -> Reply {
        json(["error": ["code": code, "message": message]], status: status)
    }

    func answer(_ request: Request) -> Reply {
        state.withLock { $0.requests.append(request) }
        let path = request.path
        let p = path.split(separator: "/").map(String.init)
        let get = request.method == "GET"
        let post = request.method == "POST"
        if get, p == ["api", "contents", Self.contentId] { return Self.json(content()) }
        if get, p.count == 5, p[0...3] == ["api", "contents", Self.contentId, "versions"] {
            return Self.json(version(Int(p[4]) ?? 1))
        }
        if get, p == ["api", "brands", Self.brandId, "profiles", "current"] {
            guard let profile = profile() else { return Self.error(404, "not_found", "no profile") }
            return Self.json(profile)
        }
        if get, p.count == 4, p[0] == "api", p[1] == "assets", p[3] == "content" {
            guard let data = state.withLock({ $0.assets[p[2]] }) else { return Self.error(404, "not_found", "no asset") }
            return Reply(status: 200, body: data, contentType: "application/octet-stream")
        }
        if post, p == ["api", "assets"] {
            let bytes = Self.uploadedBytes(request.body, contentType: request.contentType)
            let id = state.withLock { s -> String in
                s.uploads += 1
                s.uploadSizes.append(bytes.count)
                let id = "asset-upload-\(s.uploads)"
                s.assets[id] = bytes
                return id
            }
            return Self.json([
                "id": id, "brandId": Self.brandId, "kind": "image", "source": "generated", "objectKey": id,
                "mimeType": "image/png", "bytes": request.body.count, "sha256": UUID().uuidString,
                "width": NSNull(), "height": NSNull(), "durationMs": NSNull(), "originalFilename": NSNull(),
                "createdAt": Self.now,
            ], status: 201)
        }
        if post, p == ["api", "contents", Self.contentId, "versions"] {
            let body = (try? JSONSerialization.jsonObject(with: request.body) as? [String: Any]) ?? [:]
            let conflict = state.withLock { s -> Bool in
                if s.conflictOnce { s.conflictOnce = false; return true }
                return false
            }
            if conflict { return Self.error(409, "conflict", "the post has a newer version") }
            if let expected = body["expectedCurrentVersion"] as? Int,
               expected != state.withLock({ $0.currentVersion }) {
                return Self.error(409, "conflict", "the post has a newer version")
            }
            let raw = request.body
            let document = (body["editorDocument"] as? [String: Any]).flatMap { try? JSONSerialization.data(withJSONObject: $0) }
            let number = state.withLock { s -> Int in
                s.currentVersion += 1
                s.createdVersions.append(raw)
                if let document { s.versionDocuments[s.currentVersion] = document }
                return s.currentVersion
            }
            return Self.json(version(number), status: 201)
        }
        if post, p == ["api", "jobs"] {
            let body = (try? JSONSerialization.jsonObject(with: request.body) as? [String: Any]) ?? [:]
            let raw = request.body
            state.withLock { $0.jobs.append(raw) }
            return Self.json([
                "id": "job-\(UUID().uuidString.prefix(8))", "type": body["type"] ?? "content.check",
                "status": "queued", "payload": body["payload"] ?? [:], "createdAt": Self.now, "updatedAt": Self.now,
            ], status: 201)
        }
        return Self.error(404, "not_found", "\(request.method) \(path)")
    }
}

/// Answers the stub servers' hosts (see WecraStubServer).
final class WecraStubProtocol: URLProtocol, @unchecked Sendable {
    static let servers = Mutex<[String: WecraStubServer]>([:])

    override class func canInit(with request: URLRequest) -> Bool {
        guard let host = request.url?.host else { return false }
        return servers.withLock { $0[host] != nil }
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host,
              let server = Self.servers.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            while true {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                body.append(buffer, count: n)
            }
            stream.close()
        }
        let reply = server.answer(.init(
            method: request.httpMethod ?? "GET", path: url.path(percentEncoded: false),
            query: url.query, authorization: request.value(forHTTPHeaderField: "Authorization"),
            contentType: request.value(forHTTPHeaderField: "Content-Type"), body: body))
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": reply.contentType])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// Google Fonts for the tests' Wecra pages (WecraFontNet): nothing leaves the simulator.
enum TestFontNet {
    private static func folder() -> URL {
        FileManager.default.temporaryDirectory.appending(path: "wecra-fonts-test-\(UUID().uuidString)")
    }

    /// No network: no Google family (the page lists the brand's fonts and Inter only).
    static func offline() -> WecraFontNet {
        WecraFontNet(directory: folder(), fetch: { _ in throw URLError(.notConnectedToInternet) })
    }

    /// What was asked of the fake Google (upstream addresses).
    final class Asked: @unchecked Sendable {
        private let lock = NSLock()
        private var _urls: [String] = []
        var urls: [String] { lock.withLock { _urls } }
        func add(_ url: String) { lock.withLock { _urls.append(url) } }
    }

    /// A Google with one family: Montserrat (variable, wght 100–900) in the catalog, its
    /// METADATA.pb and its file (`ttf`: the bytes served as `Montserrat[wght].ttf`).
    static func google(montserrat ttf: Data, asked: Asked) -> WecraFontNet {
        let catalog = #"""
        )]}'
        {"familyMetadataList":[{"family":"Montserrat","category":"Sans Serif","popularity":10,
          "axes":[{"tag":"wght","min":100,"max":900,"defaultValue":400}],
          "fonts":{"100":{},"200":{},"300":{},"400":{},"500":{},"600":{},"700":{},"800":{},"900":{}}}]}
        """#
        let metadata = """
        name: "Montserrat"
        fonts {
          name: "Montserrat"
          style: "normal"
          weight: 400
          filename: "Montserrat[wght].ttf"
        }
        """
        return WecraFontNet(directory: folder(), fetch: { request in
            let url = request.url!
            asked.add(url.absoluteString)
            let path = url.path(percentEncoded: false)
            let (status, body): (Int, Data) = switch (url.host ?? "", path) {
            case ("fonts.google.com", "/metadata/fonts"): (200, Data(catalog.utf8))
            case ("raw.githubusercontent.com", "/google/fonts/main/ofl/montserrat/METADATA.pb"): (200, Data(metadata.utf8))
            case ("raw.githubusercontent.com", "/google/fonts/main/ofl/montserrat/Montserrat[wght].ttf"): (200, ttf)
            default: (404, Data())
            }
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: [:])!
            return (body, response)
        })
    }
}
