import Foundation
import Testing
@testable import StudioKit

/// Google Fonts for the iPhone's Wecra page (WecraFontNet.swift): only Google's font addresses,
/// kept on disk, offline afterwards.
@Suite("Wecra page: Google Fonts (iPhone)")
struct WecraFontNetTests {
    private let root = URL(fileURLWithPath: "/tmp/Studio.app/WecraWeb")

    @Test func routesOnlyGooglesFontAddresses() {
        let file = URL(string: "studio-wecra://app/fonts-net/raw.githubusercontent.com/google/fonts/main/ofl/inter/Inter%5Bopsz,wght%5D.ttf")!
        #expect(WecraWeb.route(file, root: root)
            == .fontNet(URL(string: "https://raw.githubusercontent.com/google/fonts/main/ofl/inter/Inter%5Bopsz,wght%5D.ttf")!))
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/fonts-net/fonts.google.com/metadata/fonts")!, root: root)
            == .fontNet(URL(string: "https://fonts.google.com/metadata/fonts")!))
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/fonts-net/fonts.google.com/download/list?family=Open%20Sans")!, root: root)
            == .fontNet(URL(string: "https://fonts.google.com/download/list?family=Open%20Sans")!))
        #expect(WecraWeb.route(URL(string: "studio-wecra://app/fonts-net/fonts.gstatic.com/s/inter/v1/x.ttf")!, root: root)
            == .fontNet(URL(string: "https://fonts.gstatic.com/s/inter/v1/x.ttf")!))
        // Another host, another path of a font host, a way out of the repository: refused.
        for bad in [
            "studio-wecra://app/fonts-net/example.com/x",
            "studio-wecra://app/fonts-net/fonts.google.com/specimen/Inter",
            "studio-wecra://app/fonts-net/raw.githubusercontent.com/other/repo/main/x",
            "studio-wecra://app/fonts-net/raw.githubusercontent.com/google/fonts/../../other/x",
            "studio-wecra://app/fonts-net/raw.githubusercontent.com/google/fonts/%2E%2E/%2e%2e/other/x",
            "studio-wecra://app/fonts-net/fonts.google.com",
        ] {
            #expect(WecraWeb.route(URL(string: bad)!, root: root) == .refused, "\(bad)")
        }
    }

    /// A counting network that can go offline.
    private final class Net: @unchecked Sendable {
        private let lock = NSLock()
        private var _calls = 0
        private var _offline = false
        private var _body = "v1"
        var calls: Int { lock.withLock { _calls } }

        func set(offline: Bool? = nil, body: String? = nil) {
            lock.withLock {
                if let offline { _offline = offline }
                if let body { _body = body }
            }
        }

        func fetch(_ request: URLRequest) throws -> (Data, URLResponse) {
            let (offline, body): (Bool, String) = lock.withLock {
                _calls += 1
                return (_offline, _body)
            }
            if offline { throw URLError(.notConnectedToInternet) }
            let path = request.url!.path
            let status = path.hasSuffix("missing/METADATA.pb") ? 404 : (path.hasSuffix("broken") ? 500 : 200)
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "font/ttf"])!
            return (Data(body.utf8), response)
        }
    }

    private final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var _now = Date(timeIntervalSince1970: 1_800_000_000)
        var now: Date { lock.withLock { _now } }
        func advance(days: Double) { lock.withLock { _now += days * 86_400 } }
    }

    private func folder() -> URL {
        FileManager.default.temporaryDirectory.appending(path: "wecra-fonts-\(UUID().uuidString)")
    }

    @Test func keepsFilesOnDiskAndWorksOffline() async throws {
        let dir = folder()
        defer { try? FileManager.default.removeItem(at: dir) }
        let net = Net()
        let clock = Clock()
        let cache = WecraFontNet(directory: dir, fetch: { try net.fetch($0) }, now: { clock.now })
        let file = URL(string: "https://raw.githubusercontent.com/google/fonts/main/ofl/inter/Inter.ttf")!

        let first = await cache.answer(file)
        #expect(first.status == 200 && first.body == Data("v1".utf8) && first.contentType == "font/ttf")
        #expect(await cache.answer(file).body == Data("v1".utf8))
        #expect(net.calls == 1, "a kept file is not fetched again")

        // Another launch (a new cache over the same folder), offline: still there.
        net.set(offline: true)
        let again = WecraFontNet(directory: dir, fetch: { try net.fetch($0) }, now: { clock.now })
        #expect(await again.answer(file).body == Data("v1".utf8))
        #expect(net.calls == 1)

        // Offline and never kept: an error the page sees (502), not kept.
        let other = URL(string: "https://raw.githubusercontent.com/google/fonts/main/ofl/roboto/Roboto.ttf")!
        #expect(await again.answer(other).status == 502)
        #expect(await again.isKept(other) == false)

        // Errors are never kept; a missing family's 404 is (asked once).
        net.set(offline: false)
        let broken = URL(string: "https://fonts.gstatic.com/s/broken")!
        #expect(await again.answer(broken).status == 500)
        #expect(await again.isKept(broken) == false)
        let missing = URL(string: "https://raw.githubusercontent.com/google/fonts/main/ofl/missing/METADATA.pb")!
        #expect(await again.answer(missing).status == 404)
        #expect(await again.isKept(missing))
    }

    @Test func theCatalogIsRefreshedAfterAWeek() async throws {
        let dir = folder()
        defer { try? FileManager.default.removeItem(at: dir) }
        let net = Net()
        let clock = Clock()
        let cache = WecraFontNet(directory: dir, fetch: { try net.fetch($0) }, now: { clock.now })
        let catalog = URL(string: "https://fonts.google.com/metadata/fonts")!
        #expect(await cache.answer(catalog).body == Data("v1".utf8))
        clock.advance(days: 3)
        #expect(await cache.answer(catalog).body == Data("v1".utf8))
        #expect(net.calls == 1)

        // Past a week: the kept one at once, a new one fetched in the background for next time.
        net.set(body: "v2")
        clock.advance(days: 5)
        #expect(await cache.answer(catalog).body == Data("v1".utf8))
        var latest = Data()
        for _ in 0..<200 {
            latest = await cache.answer(catalog).body
            if latest == Data("v2".utf8) { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(latest == Data("v2".utf8))
        #expect(net.calls == 2)
    }
}
