import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import StudioKit

/// İŞ 1: the phone showed every Wecra (canvas) post as a bare placeholder and an empty dark
/// detail page. The API sends `editorDocument` as `{kind, assetId, format}`
/// (`apps/api/src/db/mappers.ts` `toVersion`); the Swift model required `formatVersion`, so
/// decoding the whole version threw, `IOSPostsModel.loadVersions` swallowed it (`try?`) and the
/// card had no slides — no `renderedAssetId`, no picture. Reproduced against a stub cloud server.
@Suite("Canvas posts show their rendered design (cloud)")
struct CanvasDesignVisibilityTests {
    private static let token = "sus_canvas_test_token"

    /// Exactly what the cloud API returns for a Wecra import (`toVersion`).
    static let wecraVersionJSON = #"""
    {
      "id": "ver_1", "contentId": "cnt_19", "version": 1, "origin": "manual_edit",
      "contentHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "slideCount": 2, "note": "Wecra'dan aktarıldı", "jobId": null,
      "design": {"direction": null, "archetype": null},
      "createdAt": "2026-11-20T10:00:00.000Z", "updatedAt": "2026-11-20T10:00:00.000Z",
      "editorDocument": {"kind": "wecra", "assetId": "ast_doc", "format": 1},
      "slides": [
        {"html": "<!doctype html><html><body><img src=\"/api/assets/ast_r1/content\"></body></html>", "width": 1080, "height": 1350, "renderedAssetId": "ast_r1", "layers": null},
        {"html": "<!doctype html><html><body><img src=\"/api/assets/ast_r2/content\"></body></html>", "width": 1080, "height": 1350, "renderedAssetId": "ast_r2",
         "layers": [{"id": "title", "type": "text", "role": null, "parent": null, "x": 0, "y": 0, "w": 100, "h": 40, "visible": true}]}
      ]
    }
    """#

    private static func png(width: Int, height: Int) throws -> Data {
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                             space: CGColorSpace(name: CGColorSpace.displayP3)!,
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 1, green: 0.4, blue: 0, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try #require(context.makeImage())
        let data = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        #expect(CGImageDestinationFinalize(destination))
        return data as Data
    }

    @Test func wecraVersionFromTheCloudDecodes() throws {
        let version = try StudioJSON.decoder().decode(ContentVersion.self, from: Data(Self.wecraVersionJSON.utf8))
        #expect(version.editorDocument == EditorDocumentRef(assetId: "ast_doc", formatVersion: 1, kind: "wecra"))
        #expect(version.isCanvasVersion)
        #expect(version.slides.map(\.renderedAssetId) == ["ast_r1", "ast_r2"])
        // Round trip keeps the wire key (`format`).
        let encoded = try StudioJSON.encoder().encode(version.editorDocument)
        #expect(String(decoding: encoded, as: UTF8.self) == #"{"assetId":"ast_doc","format":1,"kind":"wecra"}"#)
    }

    @Test func editorDocumentWithoutFormatStillDecodes() throws {
        let json = Self.wecraVersionJSON.replacingOccurrences(of: #", "format": 1"#, with: "")
        let version = try StudioJSON.decoder().decode(ContentVersion.self, from: Data(json.utf8))
        #expect(version.editorDocument?.formatVersion == 1)
    }

    /// The whole path the grid takes, against a cloud stub that demands the bearer and answers
    /// the thumbnail with the original 2160×2700 Display P3 PNG (`x-studio-thumbnail: original`).
    @Test func gridCardGetsItsPictureFromTheCloud() async throws {
        let host = uniqueHost()
        let png = try Self.png(width: 2160, height: 2700)
        let stub = StubURLProtocol.session(host: host) { request, _ in
            guard request.value(forHTTPHeaderField: "Authorization") == "Bearer \(Self.token)" else {
                return .init(status: 401, body: Data(#"{"error":{"code":"unauthorized","message":"no"}}"#.utf8))
            }
            let path = request.url?.path ?? ""
            if path == "/api/contents/cnt_19/versions/1" { return .init(status: 200, body: Data(Self.wecraVersionJSON.utf8)) }
            if path == "/api/assets/ast_r1/thumbnail" {
                return .init(status: 200, body: png, headers: ["Content-Type": "image/png", "x-studio-thumbnail": "original"])
            }
            return .init(status: 404, body: Data(#"{"error":{"code":"not_found","message":"yok"}}"#.utf8))
        }
        let account = AccountSession(token: Self.token, serverURL: URL(string: "https://\(host)")!, userId: "u1", email: "sahip@ornek.com",
                                     name: "Sahip", role: .owner, expiresAt: Date().addingTimeInterval(86_400))
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: InMemoryAccountSessionStore(account)), session: stub)
        let service = RemoteStudioDataService(client: client)

        let version = try await service.version(contentId: "cnt_19", version: 1)
        let content = Content(
            id: "cnt_19", brandId: "b1", type: .carousel, title: "19 · PRO · ÇEVRİMDIŞI", status: .draft,
            targetPlatforms: [.instagram], caption: "",
            currentVersion: ContentVersionRef(id: version.id, version: 1, contentHash: version.contentHash),
            createdAt: .now, updatedAt: .now)
        let card = PostCard(content: content, version: version)
        #expect(card.renderedAssetIds == ["ast_r1", "ast_r2"])
        #expect(!card.needsImage)

        let data = try await service.thumbnailData(assetId: "ast_r1", width: 420)
        let image = try #require(ImageDownsampler.downsample(data, width: 420))
        #expect(image.width <= 420 && image.width >= 400)
        #expect(abs(Double(image.width) / Double(image.height) - 0.8) < 0.01)
    }
}
