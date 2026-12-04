import Foundation

/// The iPhone's Wecra page (apps/apple/WecraWeb, built into `Studio.app/WecraWeb` at build time
/// when the Wecra copy is there; README "Wecra iPhone'da"). The app serves it from a scheme of
/// its own, `studio-wecra://app/…`:
///
/// - the page's files from the app bundle (`index.html`, the scripts, the engine's Wasm, Inter);
/// - `/api/…` forwarded to the Studio API the app talks to, with the app's own session or device
///   key added here — the page never holds a token (as the Mac's `studio://` protocol does);
/// - `/fonts-net/<host>/…`: Google Fonts' catalog and files, fetched and kept on disk by the app
///   (`WecraFontNet`: only Google's font hosts);
/// - nothing else (no other host, no path outside the folder).
public enum WecraWeb {
    public static let scheme = "studio-wecra"
    public static let host = "app"
    public static let folderName = "WecraWeb"

    public static var indexURL: URL { URL(string: "\(scheme)://\(host)/index.html")! }

    /// Content types of the page's files (the engine's Wasm must be `application/wasm` for
    /// streaming compilation).
    public static func mimeType(forPath path: String) -> String {
        switch (path as NSString).pathExtension.lowercased() {
        case "html", "htm": "text/html; charset=utf-8"
        case "js", "mjs": "text/javascript; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "json": "application/json"
        case "wasm": "application/wasm"
        case "ttf": "font/ttf"
        case "otf": "font/otf"
        case "woff": "font/woff"
        case "woff2": "font/woff2"
        case "png": "image/png"
        case "jpg", "jpeg": "image/jpeg"
        case "webp": "image/webp"
        case "gif": "image/gif"
        case "svg": "image/svg+xml"
        default: "application/octet-stream"
        }
    }

    /// What a request of the page is.
    public enum Route: Equatable, Sendable {
        /// A file of the page (inside the folder).
        case file(URL)
        /// The Studio API: path and query as the page asked (`/api/…?…`).
        case api(path: String, query: String?)
        /// Google Fonts (`/fonts-net/<host>/<path>?…`): the upstream `https` address, fetched and
        /// kept on disk by the app (`WecraFontNet`).
        case fontNet(URL)
        case refused
    }

    /// Where `url` goes; a path that leaves the folder, another host or scheme is refused.
    public static func route(_ url: URL, root: URL) -> Route {
        guard url.scheme?.lowercased() == scheme, url.host?.lowercased() == host else { return .refused }
        let path = url.path(percentEncoded: false)
        if path.hasPrefix("/api/") {
            let encoded = url.path(percentEncoded: true)
            return .api(path: encoded, query: url.query(percentEncoded: true))
        }
        if path.hasPrefix(WecraFontNet.prefix) {
            guard let upstream = WecraFontNet.upstream(path: url.path(percentEncoded: true),
                                                       query: url.query(percentEncoded: true)) else { return .refused }
            return .fontNet(upstream)
        }
        let parts = path.split(separator: "/").map(String.init)
        guard !parts.isEmpty, !parts.contains(where: { $0 == ".." || $0 == "." || $0.isEmpty }) else {
            return parts.isEmpty ? .file(root.appending(path: "index.html")) : .refused
        }
        var file = root
        for part in parts { file.append(path: part) }
        let rootPath = root.standardizedFileURL.path(percentEncoded: false)
        let filePath = file.standardizedFileURL.path(percentEncoded: false)
        guard filePath.hasPrefix(rootPath.hasSuffix("/") ? rootPath : rootPath + "/") else { return .refused }
        return .file(file)
    }

    /// Request headers the page may send on to the API (never its own cookies, origin or
    /// authorization: the app adds its own).
    static let forwardedHeaders: Set<String> = [
        "accept", "accept-language", "content-type", "if-none-match", "if-match", "range",
    ]

    /// Response headers the page gets back.
    static let returnedHeaders: Set<String> = [
        "content-type", "content-length", "etag", "cache-control", "content-range", "accept-ranges",
        "last-modified", "content-disposition", "x-request-id", "retry-after",
    ]

    /// The page's API request as the app sends it: same method, path, query, body and the allowed
    /// headers, to the client's server, with the client's auth headers.
    public static func forwardedRequest(
        method: String, path: String, query: String?, headers: [String: String], body: Data?,
        baseURL: URL, auth: [String: String]
    ) -> URLRequest? {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        guard var components = URLComponents(string: base) else { return nil }
        let basePath = components.percentEncodedPath
        components.percentEncodedPath = (basePath.hasSuffix("/") ? String(basePath.dropLast()) : basePath) + path
        components.percentEncodedQuery = query?.isEmpty == false ? query : nil
        guard let url = components.url, url.scheme == "http" || url.scheme == "https" else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = method.uppercased()
        request.timeoutInterval = 120
        for (name, value) in headers where forwardedHeaders.contains(name.lowercased()) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        for (name, value) in auth { request.setValue(value, forHTTPHeaderField: name) }
        if let body, !body.isEmpty, !["GET", "HEAD"].contains(request.httpMethod ?? "GET") {
            request.httpBody = body
        }
        return request
    }

    /// The API's response headers the page may see.
    public static func returnedHeaders(_ fields: [AnyHashable: Any]) -> [String: String] {
        var out: [String: String] = [:]
        for (key, value) in fields {
            guard let name = key as? String, returnedHeaders.contains(name.lowercased()) else { continue }
            out[name] = "\(value)"
        }
        return out
    }

    /// A JSON error body in the API's shape (`{error: {code, message}}`), for a request the app
    /// could not forward.
    public static func errorBody(code: String, message: String) -> Data {
        let body: [String: Any] = ["error": ["code": code, "message": message]]
        return (try? JSONSerialization.data(withJSONObject: body)) ?? Data()
    }
}
