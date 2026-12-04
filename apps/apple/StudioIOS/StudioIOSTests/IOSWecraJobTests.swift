import StudioKit
import UIKit
import XCTest
@testable import StudioIOS

/// The phone as a canvas worker (Aşama 4): the hidden Wecra page runs `canvas.read` and
/// `canvas.apply` exactly as the Mac's canvas runner (the desktop's runCanvasJob) against the stub
/// cloud — the outline read from the document, Wecra's operations applied, a new `ai_edit` version
/// with its renders and checks.
@MainActor
final class IOSWecraJobTests: XCTestCase {
    private var host: WecraWebHost?

    override func tearDown() async throws {
        host?.tearDown()
        host = nil
    }

    private func page(_ server: WecraStubServer) async throws -> WecraWebHost {
        guard WecraWebHost.isAvailable else { throw XCTSkip("Uygulama Wecra'sız derlendi.") }
        let host = try WecraWebHost(client: server.client, fontNet: TestFontNet.offline())
        if let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.windows.first }).first {
            host.attachHidden(to: window)
        }
        self.host = host
        try await host.load()
        return host
    }

    private func job(_ type: String, payload: [String: Any]) -> [String: Any] {
        [
            "id": "job-\(UUID().uuidString.prefix(8))", "type": type, "status": "running",
            "brandId": WecraStubServer.brandId, "contentId": WecraStubServer.contentId, "payload": payload,
            "createdAt": WecraStubServer.now, "updatedAt": WecraStubServer.now,
        ]
    }

    private func run(_ host: WecraWebHost, _ job: [String: Any]) async throws -> [String: Any] {
        let answer = try await host.call("job.run", ["job": job])
        let result = try XCTUnwrap(answer as? [String: Any])
        XCTAssertEqual(result["ok"] as? Bool, true, "\(result["error"] ?? "")")
        return try XCTUnwrap(result["output"] as? [String: Any])
    }

    func testReadsAndEditsACanvasVersionAsTheMacsRunner() async throws {
        let server = try WecraStubServer.withFixture()
        let host = try await page(server)

        let read = try await run(host, job("canvas.read", payload: [:]))
        XCTAssertEqual(read["version"] as? Int, 2)
        let slides = try XCTUnwrap(read["slides"] as? [[String: Any]])
        XCTAssertEqual(slides.count, 2)
        let layers = (slides.first?["layers"] as? [[String: Any]]) ?? []
        let title = try XCTUnwrap(layers.first { ($0["name"] as? String) == "Başlık" }, "\(layers.map { $0["name"] ?? "" })")
        let titleId = try XCTUnwrap(title["id"] as? String)

        let started = Date()
        let applied = try await run(host, job("canvas.apply", payload: [
            "version": 2,
            "operations": [["tool": "update_nodes", "args": ["updates": [["nodeId": titleId, "characters": "Telefonda yazıldı: İğne"]]]]],
            "note": "AI tuvalde düzenledi (telefon).",
        ]))
        print("[wecra] canvas.apply telefonda \(String(format: "%.2f", Date().timeIntervalSince(started))) sn")
        XCTAssertEqual(applied["baseVersion"] as? Int, 2)
        XCTAssertEqual(applied["version"] as? Int, 3)
        XCTAssertEqual(applied["slides"] as? Int, 2)
        let created = try XCTUnwrap(server.createdVersions.last)
        XCTAssertEqual(created["origin"] as? String, "ai_edit")
        XCTAssertEqual((created["renderedAssetIds"] as? [Any])?.count, 2)
        XCTAssertEqual((created["editorDocument"] as? [String: Any])?["kind"] as? String, "wecra")
        XCTAssertTrue(server.jobs.contains { $0["type"] as? String == "content.check" })
        XCTAssertTrue(server.requests.allSatisfy { $0.authorization == "Bearer sus_test" })
        // The renders and the document really went up (not WebKit's empty Blob body).
        XCTAssertFalse(server.uploadSizes.isEmpty)
        XCTAssertTrue(server.uploadSizes.allSatisfy { $0 > 0 }, "boş yükleme: \(server.uploadSizes)")
    }

    func testAStaleOperationChangesNothing() async throws {
        let server = try WecraStubServer.withFixture()
        let host = try await page(server)
        let answer = try await host.call("job.run", ["job": job("canvas.apply", payload: [
            "version": 1,
            "operations": [["tool": "delete_nodes", "args": ["nodeIds": ["1:1"]]]],
        ])])
        let result = try XCTUnwrap(answer as? [String: Any])
        XCTAssertEqual(result["ok"] as? Bool, false)
        XCTAssertTrue((result["error"] as? String ?? "").contains("Post değişti"), "\(result)")
        XCTAssertTrue(server.createdVersions.isEmpty)
    }
}
