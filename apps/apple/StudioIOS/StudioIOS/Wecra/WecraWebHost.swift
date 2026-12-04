import StudioKit
import UIKit
import WebKit

/// Wecra's engine on the iPhone (README "Wecra iPhone'da"): the page apps/apple/WecraWeb, built
/// into the app bundle (`WecraWeb/`) when the Wecra copy was there at build time, in a
/// `WKWebView` — WebKit's WebGL 2 and WebAssembly, the same engine and the same Studio code as the
/// Mac's canvas — served from `studio-wecra://app/` (`WecraSchemeHandler`: the page's files, and
/// `/api/…` forwarded with the app's session; the page never sees a token; `/fonts-net/…`:
/// Google Fonts fetched and kept on disk by the app, `WecraFontNet`).
///
/// - `call(_:_:)`: one of the page's handlers (`window.wecraHost.call`), its JSON answer;
/// - `onEvent`: what the page tells (ready, logs, the editor's state).
///
/// The web view works off screen too (the canvas worker, the tests): `attachHidden(to:)` keeps it
/// in a window, a pixel big, so WebKit does not throttle its timers as a hidden page's.
@MainActor
final class WecraWebHost: NSObject {
    enum HostError: LocalizedError {
        case unavailable
        case notReady(String)
        case call(String)

        var errorDescription: String? {
            switch self {
            case .unavailable: "Wecra bu derlemede yok (uygulama Wecra'nın kopyası olmadan derlendi)."
            case .notReady(let why): "Wecra açılamadı: \(why)"
            case .call(let message): message
            }
        }
    }

    /// The page's folder in the app bundle, when this build has Wecra.
    static var bundleRoot: URL? {
        guard let url = Bundle.main.url(forResource: WecraWeb.folderName, withExtension: nil),
              FileManager.default.fileExists(atPath: url.appending(path: "index.html").path) else { return nil }
        return url
    }

    /// This build carries Wecra (else every Wecra feature is off).
    static var isAvailable: Bool { bundleRoot != nil }

    /// The Wecra version the page was built with (`wecra-web.json`).
    static var builtVersion: String? {
        guard let root = bundleRoot,
              let data = try? Data(contentsOf: root.appending(path: "wecra-web.json")),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let wecra = object["wecra"] as? [String: Any] else { return nil }
        return wecra["appVersion"] as? String
    }

    let webView: WKWebView
    private let schemeHandler: WecraSchemeHandler
    private let messages = WeakMessageHandler()
    private let replies = WeakReplyHandler()
    private var readyWaiters: [UUID: CheckedContinuation<Void, Error>] = [:]
    private(set) var isReady = false
    /// The page's process ended (memory, a crash): the next call loads it again.
    private(set) var crashed = false
    /// What the page tells (`type` and its payload), on the main actor.
    var onEvent: ((String, [String: Any]) -> Void)?
    /// Where the canvas's drafts are kept (the editor; nil: the page keeps none).
    var drafts: CanvasDraftStore?

    /// `client`: where `/api/…` goes (nil: the page has no API, e.g. the pixel test);
    /// `fontNet`: where Google Fonts come from (the app's disk cache; tests their own).
    init(client: APIClient?, fontNet: WecraFontNet = .shared) throws {
        guard let root = Self.bundleRoot else { throw HostError.unavailable }
        schemeHandler = WecraSchemeHandler(root: root, client: client, fontNet: fontNet)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(schemeHandler, forURLScheme: WecraWeb.scheme)
        config.websiteDataStore = .nonPersistent()
        config.suppressesIncrementalRendering = false
        config.allowsInlineMediaPlayback = true
        config.userContentController.add(messages, name: "wecra")
        config.userContentController.addScriptMessageHandler(replies, contentWorld: .page, name: "wecraNative")
        webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: config)
        super.init()
        messages.target = self
        replies.target = self
        webView.navigationDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsLinkPreview = false
        #if DEBUG
        webView.isInspectable = true
        #endif
    }

    func setClient(_ client: APIClient?) {
        schemeHandler.client = client
    }

    /// Loads the page and waits for its `ready` (at most `timeout` seconds).
    func load(timeout: TimeInterval = 30) async throws {
        if isReady { return }
        if webView.url == nil || crashed {
            crashed = false
            webView.load(URLRequest(url: WecraWeb.indexURL))
        }
        let token = UUID()
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            readyWaiters[token] = c
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(timeout))
                self?.failWaiter(token, HostError.notReady("sayfa \(Int(timeout)) sn içinde hazır olmadı"))
            }
        }
    }

    private func failWaiter(_ token: UUID, _ error: Error) {
        readyWaiters.removeValue(forKey: token)?.resume(throwing: error)
    }

    private func failAllWaiters(_ error: Error) {
        let waiters = readyWaiters
        readyWaiters.removeAll()
        for waiter in waiters.values { waiter.resume(throwing: error) }
    }

    /// Off screen but alive: a one-point web view at the back of `window`.
    func attachHidden(to window: UIWindow) {
        webView.frame = CGRect(x: 0, y: 0, width: 2, height: 2)
        webView.alpha = 0.01
        webView.isUserInteractionEnabled = false
        window.insertSubview(webView, at: 0)
    }

    /// `window.wecraHost.call(name, params)` in the page; its answer (JSON types) or its error.
    func call(_ name: String, _ params: [String: Any] = [:]) async throws -> Any? {
        if !isReady { try await load() }
        do {
            let result = try await webView.callAsyncJavaScript(
                "return await window.wecraHost.call(name, params);",
                arguments: ["name": name, "params": params],
                in: nil,
                contentWorld: .page
            )
            return result is NSNull ? nil : result
        } catch {
            throw HostError.call(Self.message(of: error))
        }
    }

    /// The page's error text (WKError carries the JavaScript exception's message).
    static func message(of error: Error) -> String {
        let ns = error as NSError
        if let message = ns.userInfo["WKJavaScriptExceptionMessage"] as? String {
            return message.replacingOccurrences(of: "Error: ", with: "")
        }
        return ns.localizedDescription
    }

    fileprivate func receive(_ body: Any) {
        guard let message = body as? [String: Any], let type = message["type"] as? String else { return }
        if type == "ready" {
            isReady = true
            let waiters = readyWaiters
            readyWaiters.removeAll()
            for waiter in waiters.values { waiter.resume() }
        }
        #if DEBUG
        if type == "log" { print("[wecra] \(message["level"] ?? "log"): \(message["message"] ?? "")") }
        #endif
        onEvent?(type, message)
    }

    /// The page's questions (`ask` in native.ts): its drafts. The bytes are decoded and written
    /// off the main thread (a bundle can be megabytes).
    fileprivate func answer(_ body: Any) async throws -> Any? {
        guard let message = body as? [String: Any], let type = message["type"] as? String else {
            throw HostError.call("Geçersiz istek.")
        }
        guard type.hasPrefix("drafts.") else { throw HostError.call("Bilinmeyen istek: \(type)") }
        guard let store = drafts else { throw HostError.call("Taslak deposu yok.") }
        let id = message["contentId"] as? String ?? ""
        switch type {
        case "drafts.save":
            guard let metaObject = message["meta"],
                  let metaData = try? JSONSerialization.data(withJSONObject: metaObject),
                  let meta = try? JSONDecoder().decode(CanvasDraftStore.Meta.self, from: metaData) else {
                throw HostError.call("Taslak okunamadı.")
            }
            let base64 = message["bundle"] as? String ?? ""
            try await Task.detached(priority: .utility) {
                guard let bundle = Data(base64Encoded: base64) else { throw HostError.call("Taslak okunamadı.") }
                try store.save(meta, bundle: bundle)
            }.value
            return nil
        case "drafts.load":
            let found = try await Task.detached(priority: .userInitiated) { () -> (Data, String)? in
                guard let found = try store.load(id) else { return nil }
                return (try JSONEncoder().encode(found.meta), found.bundle.base64EncodedString())
            }.value
            guard let found, let meta = try? JSONSerialization.jsonObject(with: found.0) else { return NSNull() }
            return ["meta": meta, "bundle": found.1]
        case "drafts.remove":
            try await Task.detached(priority: .utility) { try store.remove(id) }.value
            return nil
        default:
            throw HostError.call("Bilinmeyen istek: \(type)")
        }
    }

    /// Stops the page (its engine and memory go with the web view).
    func tearDown() {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "wecra")
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "wecraNative", contentWorld: .page)
        webView.stopLoading()
        webView.removeFromSuperview()
        isReady = false
        failAllWaiters(HostError.notReady("kapatıldı"))
    }
}

extension WecraWebHost: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failAllWaiters(HostError.notReady(error.localizedDescription))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failAllWaiters(HostError.notReady(error.localizedDescription))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        isReady = false
        crashed = true
        failAllWaiters(HostError.notReady("Wecra'nın sayfası kapandı (bellek)"))
        onEvent?("terminated", [:])
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        // Only the page itself; a link never opens inside it.
        navigationAction.request.url?.scheme == WecraWeb.scheme ? .allow : .cancel
    }
}

/// `WKUserContentController` holds its handlers strongly: this one holds the host weakly.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WecraWebHost?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated { target?.receive(message.body) }
    }
}

/// The page's questions with answers (`window.webkit.messageHandlers.wecraNative`), the host held
/// weakly.
private final class WeakReplyHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var target: WecraWebHost?

    @MainActor
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let target else { return (nil, "Wecra kapandı.") }
        do {
            return (try await target.answer(message.body) ?? NSNull(), nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}

/// Serves `studio-wecra://app/…` (WecraWeb.route): the page's files and the API.
@MainActor
final class WecraSchemeHandler: NSObject, WKURLSchemeHandler {
    private let root: URL
    var client: APIClient?
    private let fontNet: WecraFontNet
    /// Tasks WebKit has not stopped (answers to stopped ones are dropped).
    private var live: Set<ObjectIdentifier> = []

    init(root: URL, client: APIClient?, fontNet: WecraFontNet = .shared) {
        self.root = root
        self.client = client
        self.fontNet = fontNet
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        let id = ObjectIdentifier(urlSchemeTask)
        live.insert(id)
        let request = urlSchemeTask.request
        let task = SchemeTask(urlSchemeTask)
        let root = root
        let client = client
        let fontNet = fontNet
        Task.detached(priority: .userInitiated) {
            let reply = await Self.answer(request, root: root, client: client, fontNet: fontNet)
            await MainActor.run { [weak self] in
                guard let self, self.live.remove(id) != nil else { return }
                task.finish(reply)
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        live.remove(ObjectIdentifier(urlSchemeTask))
    }

    struct Reply: Sendable {
        var url: URL
        var status: Int
        var headers: [String: String]
        var body: Data
    }

    nonisolated static func answer(_ request: URLRequest, root: URL, client: APIClient?,
                                   fontNet: WecraFontNet = .shared) async -> Reply {
        let url = request.url ?? WecraWeb.indexURL
        switch WecraWeb.route(url, root: root) {
        case .refused:
            return Reply(url: url, status: 403, headers: ["Content-Type": "text/plain"], body: Data("forbidden".utf8))
        case .file(let file):
            guard let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
                return Reply(url: url, status: 404, headers: ["Content-Type": "text/plain"], body: Data("not found".utf8))
            }
            return Reply(url: url, status: 200, headers: [
                "Content-Type": WecraWeb.mimeType(forPath: file.path),
                "Content-Length": "\(data.count)",
                "Cache-Control": "no-cache",
            ], body: data)
        case .fontNet(let upstream):
            // Google Fonts, kept on disk by the app (WecraFontNet): downloaded once, offline after.
            let answer = await fontNet.answer(upstream)
            return Reply(url: url, status: answer.status, headers: [
                "Content-Type": answer.contentType,
                "Content-Length": "\(answer.body.count)",
                "Cache-Control": "no-store",
            ], body: answer.body)
        case .api(let path, let query):
            guard let client else {
                return Reply(url: url, status: 503, headers: ["Content-Type": "application/json"],
                             body: WecraWeb.errorBody(code: "unavailable", message: "Sunucu bağlantısı yok."))
            }
            let body = request.httpBody ?? readStream(request.httpBodyStream)
            let auth = (try? await client.authHeaders()) ?? [:]
            guard let forwarded = WecraWeb.forwardedRequest(
                method: request.httpMethod ?? "GET", path: path, query: query,
                headers: request.allHTTPHeaderFields ?? [:], body: body,
                baseURL: client.baseURL, auth: auth
            ) else {
                return Reply(url: url, status: 400, headers: ["Content-Type": "application/json"],
                             body: WecraWeb.errorBody(code: "bad_request", message: "Adres kurulamadı."))
            }
            do {
                let (data, response) = try await client.session.data(for: forwarded)
                let http = response as? HTTPURLResponse
                var headers = WecraWeb.returnedHeaders(http?.allHeaderFields ?? [:])
                headers["Content-Length"] = "\(data.count)"
                return Reply(url: url, status: http?.statusCode ?? 502, headers: headers, body: data)
            } catch {
                return Reply(url: url, status: 503, headers: ["Content-Type": "application/json"],
                             body: WecraWeb.errorBody(code: "unavailable", message: error.localizedDescription))
            }
        }
    }

    nonisolated private static func readStream(_ stream: InputStream?) -> Data? {
        guard let stream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }
}

/// A scheme task handed back to the main actor (WebKit's object is not Sendable; it is only
/// touched there).
private final class SchemeTask: @unchecked Sendable {
    private let task: any WKURLSchemeTask

    init(_ task: any WKURLSchemeTask) { self.task = task }

    @MainActor func finish(_ reply: WecraSchemeHandler.Reply) {
        let response = HTTPURLResponse(url: reply.url, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                       headerFields: reply.headers)
            ?? HTTPURLResponse()
        task.didReceive(response)
        task.didReceive(reply.body)
        task.didFinish()
    }
}
