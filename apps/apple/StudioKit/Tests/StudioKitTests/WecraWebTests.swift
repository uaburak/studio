import Foundation
import Testing
@testable import StudioKit

/// The iPhone's Wecra page as the app serves it (WecraWeb.swift): its files, the API forwarded
/// with the app's own credentials, nothing else.
@Suite("Wecra page (iPhone)")
struct WecraWebTests {
    private let root = URL(fileURLWithPath: "/tmp/Studio.app/WecraWeb")

    @Test func servesThePagesFilesOnly() {
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/index.html")!, root: root)
            == .file(root.appending(path: "index.html")))
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/assets/engine-x.wasm")!, root: root)
            == .file(root.appending(path: "assets/engine-x.wasm")))
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/")!, root: root)
            == .file(root.appending(path: "index.html")))
        // Out of the folder, another host or scheme: refused.
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/assets/../../secret")!, root: root) == .refused)
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/%2E%2E/x")!, root: root) == .refused)
        #expect(WecraWeb.route(URL(string: "studio-wecra://other/index.html")!, root: root) == .refused)
        #expect(WecraWeb.route(URL(string: "https://app/index.html")!, root: root) == .refused)
    }

    @Test func routesTheAPIWithItsQuery() {
        let url = URL(string: "studio-wecra://app/api/contents/c%201/versions/3?x=1&y=%C3%A7")!
        #expect(WecraWeb.route(url, root: root) == .api(path: "/api/contents/c%201/versions/3", query: "x=1&y=%C3%A7"))
    }

    @Test func forwardsWithTheAppsCredentialsNotThePages() throws {
        let request = try #require(WecraWeb.forwardedRequest(
            method: "post", path: "/api/assets", query: "a=1",
            headers: ["Content-Type": "multipart/form-data; boundary=x", "Authorization": "Bearer page",
                      "Cookie": "c=1", "Origin": "studio-wecra://app", "Accept": "application/json"],
            body: Data("body".utf8),
            baseURL: URL(string: "https://studio-api.example.net/")!,
            auth: ["Authorization": "Bearer sus_app"]))
        #expect(request.url?.absoluteString == "https://studio-api.example.net/api/assets?a=1")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer sus_app")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "multipart/form-data; boundary=x")
        #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(request.value(forHTTPHeaderField: "Origin") == nil)
        #expect(request.httpBody == Data("body".utf8))
        // A GET carries no body; a base URL with a path keeps it.
        let get = try #require(WecraWeb.forwardedRequest(
            method: "GET", path: "/api/x", query: nil, headers: [:], body: Data("b".utf8),
            baseURL: URL(string: "http://127.0.0.1:8787/studio")!, auth: [:]))
        #expect(get.url?.absoluteString == "http://127.0.0.1:8787/studio/api/x")
        #expect(get.httpBody == nil)
    }

    @Test func returnsOnlyTheResponsesSafeHeaders() {
        let headers = WecraWeb.returnedHeaders([
            "Content-Type": "application/json", "Set-Cookie": "s=1", "ETag": "\"1\"", "Server": "cf",
        ])
        #expect(headers == ["Content-Type": "application/json", "ETag": "\"1\""])
    }

    @Test func typesTheEnginesFiles() {
        #expect(WecraWeb.mimeType(forPath: "a/engine.wasm") == "application/wasm")
        #expect(WecraWeb.mimeType(forPath: "index.html").hasPrefix("text/html"))
        #expect(WecraWeb.mimeType(forPath: "x.js").hasPrefix("text/javascript"))
        #expect(WecraWeb.mimeType(forPath: "Inter.ttf") == "font/ttf")
        #expect(WecraWeb.mimeType(forPath: "x.bin") == "application/octet-stream")
    }
}
