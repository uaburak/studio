import CoreGraphics
import ImageIO
import StudioKit
import UIKit
import XCTest
@testable import StudioIOS

/// Wecra's engine in the iPhone's WebKit (README "Wecra iPhone'da"): the page the app carries
/// runs (WebGL 2, WebAssembly, a secure context), and a Wecra document renders on the phone as
/// the Mac renders it — the pixel test against the Mac's export of the same `.wecra`
/// (scripts/wecra-mac-reference.mjs, Electron: the Mac app's runtime; written by the test
/// target's "Wecra reference (Mac)" phase).
///
/// Skipped, with the reason, when the app was built without Wecra (no Wecra copy on this Mac).
@MainActor
final class IOSWecraEngineTests: XCTestCase {
    /// The repository on the Mac running the simulator (the simulator reads the host's files).
    nonisolated static let repo: URL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // StudioIOSTests
        .deletingLastPathComponent() // StudioIOS
        .deletingLastPathComponent() // apple
        .deletingLastPathComponent() // apps
        .deletingLastPathComponent()

    nonisolated static var referenceDir: URL { repo.appending(path: "apps/apple/StudioIOS/build/wecra-reference") }
    nonisolated static let fontFiles = ["montserrat-latin-wght-normal.woff2", "montserrat-latin-ext-wght-normal.woff2"]

    private var host: WecraWebHost?

    override func tearDown() async throws {
        host?.tearDown()
        host = nil
    }

    /// `fontNet`: Google Fonts (none by default: nothing leaves the simulator).
    private func makeHost(fontNet: WecraFontNet = TestFontNet.offline()) throws -> WecraWebHost {
        guard WecraWebHost.isAvailable else {
            throw XCTSkip("Uygulama Wecra'sız derlendi (Wecra'nın kopyası yok).")
        }
        let host = try WecraWebHost(client: nil, fontNet: fontNet)
        let window = UIApplication.shared.connectedScenes
            .compactMap { ($0 as? UIWindowScene)?.windows.first }
            .first
        if let window { host.attachHidden(to: window) }
        self.host = host
        return host
    }

    func testEngineRunsInWebKit() async throws {
        let host = try makeHost()
        try await host.load()
        let answer = try await host.call("probe")
        let probe = try XCTUnwrap(answer as? [String: Any])
        print("[wecra] probe: \(probe)")
        XCTAssertEqual(probe["webgl2"] as? Bool, true, "WebGL 2 yok")
        XCTAssertEqual(probe["wasm"] as? Bool, true, "WebAssembly yok")
        XCTAssertEqual(probe["secureContext"] as? Bool, true, "güvenli bağlam değil (crypto.subtle)")
        XCTAssertEqual(probe["subtle"] as? Bool, true)
    }

    /// The Mac's PNGs of the fixture and the phone's of the same bundle: nearly the same pixels.
    func testRendersTheMacDocumentLikeTheMac() async throws {
        let reference = Self.referenceDir
        let bundleURL = reference.appending(path: "fixture.wecra")
        guard FileManager.default.fileExists(atPath: bundleURL.path) else {
            throw XCTSkip("Mac referansı yok (\(reference.path)): test hedefinin \"Wecra reference (Mac)\" aşaması Electron'la üretir.")
        }
        let host = try makeHost()
        try await host.load()
        let fonts = try Self.fontFiles.map { name -> [String: Any] in
            let data = try Data(contentsOf: Self.repo.appending(path: "packages/design-kit/test/fixtures/venta/fonts/\(name)"))
            return ["key": name, "base64": data.base64EncodedString()]
        }
        let started = Date()
        let answer = try await host.call("renderBundle", [
            "bundle": try Data(contentsOf: bundleURL).base64EncodedString(),
            "fonts": fonts,
            "family": "Montserrat",
        ])
        let result = try XCTUnwrap(answer as? [String: Any])
        let elapsed = Date().timeIntervalSince(started)
        let slides = try XCTUnwrap(result["slides"] as? [[String: Any]])
        XCTAssertEqual(slides.count, 2)
        XCTAssertEqual(result["missingFonts"] as? [String], [], "eksik font")
        print("[wecra] gfx: \(result["gfx"] ?? "?"), süreler: \(result["timings"] ?? [:]), toplam \(String(format: "%.2f", elapsed)) sn")
        for (i, slide) in slides.enumerated() {
            let png = try XCTUnwrap(Data(base64Encoded: slide["png"] as? String ?? ""))
            let mac = try Data(contentsOf: reference.appending(path: "kare-\(i + 1).png"))
            let phone = try XCTUnwrap(PixelImage(png: png), "telefonun PNG'si okunamadı")
            let macImage = try XCTUnwrap(PixelImage(png: mac), "Mac'in PNG'si okunamadı")
            XCTAssertEqual(phone.width, 2160)
            XCTAssertEqual(phone.height, 2700)
            XCTAssertEqual(phone.width, macImage.width)
            XCTAssertEqual(phone.height, macImage.height)
            let diff = phone.difference(from: macImage)
            print(String(format: "[wecra] kare %d: ortalama fark %.3f / 255, >16 fark %.4f%%, >64 fark %.4f%%, en büyük %d",
                         i + 1, diff.mean, diff.over16 * 100, diff.over64 * 100, diff.max))
            add(XCTAttachment(data: png, uniformTypeIdentifier: "public.png"))
            // Small tolerance: WebKit's WebGL 2 against Chromium's WebGPU (edge antialiasing).
            XCTAssertLessThan(diff.mean, 0.5, "kare \(i + 1): ortalama fark büyük")
            XCTAssertLessThan(diff.over64, 0.001, "kare \(i + 1): çok piksel çok farklı")
        }
    }

    /// A version from the (stub) cloud: its bundle and the brand's font files read through the
    /// app's API proxy, the slides drawn and exported at 2x; without the brand's fonts the family
    /// is missing (and such a document never becomes a version: IOSWecraEditorTests).
    func testRendersAVersionFromTheCloudWithTheBrandsFonts() async throws {
        let server = try WecraStubServer.withFixture()
        let host = try makeHost()
        host.setClient(server.client)
        try await host.load()
        let answer = try await host.call("renderVersion", ["contentId": WecraStubServer.contentId])
        let result = try XCTUnwrap(answer as? [String: Any])
        let slides = try XCTUnwrap(result["slides"] as? [[String: Any]])
        XCTAssertEqual(slides.count, 2)
        XCTAssertEqual(result["missingFonts"] as? [String], [])
        XCTAssertEqual(slides.first?["pixelWidth"] as? Int, 2160)
        XCTAssertEqual(slides.first?["pixelHeight"] as? Int, 2700)
        let paths = server.requests.map(\.path)
        XCTAssertTrue(paths.contains("/api/assets/\(WecraStubServer.documentAsset)/content"))
        XCTAssertTrue(paths.contains("/api/assets/font-montserrat-latin/content"), "marka fontu buluttan okunmadı")
        XCTAssertTrue(server.requests.allSatisfy { $0.authorization == "Bearer sus_test" }, "uygulamanın oturumu eklenmedi")
        // The phone's render of the Mac's document matches the Mac's (same bytes the reference has).
        if let mac = try? Data(contentsOf: Self.referenceDir.appending(path: "kare-1.png")),
           let png = Data(base64Encoded: slides.first?["png"] as? String ?? ""),
           let a = PixelImage(png: png), let b = PixelImage(png: mac) {
            XCTAssertLessThan(a.difference(from: b).mean, 0.5)
        }
    }

    func testAFamilyTheBrandDoesNotHaveIsMissing() async throws {
        let server = try WecraStubServer.withFixture(brandFonts: false)
        let host = try makeHost()
        host.setClient(server.client)
        try await host.load()
        let answer = try await host.call("renderVersion", ["contentId": WecraStubServer.contentId])
        let result = try XCTUnwrap(answer as? [String: Any])
        XCTAssertEqual(result["missingFonts"] as? [String], ["Montserrat"])
    }

    /// A family the brand has no files of but Google Fonts has (Montserrat) is not missing on the
    /// phone, as on the Mac: the catalog, METADATA.pb and the file come through the app
    /// (`/fonts-net/…`, WecraFontNet) and are kept for the next time.
    func testAGoogleFamilyComesFromGoogleFonts() async throws {
        let ttf = try Data(contentsOf: Self.repo.appending(path: "spikes/video-bakeoff/shared-assets/Montserrat_600SemiBold.ttf"))
        let asked = TestFontNet.Asked()
        let net = TestFontNet.google(montserrat: ttf, asked: asked)
        let server = try WecraStubServer.withFixture(brandFonts: false)
        let host = try makeHost(fontNet: net)
        host.setClient(server.client)
        try await host.load()
        let answer = try await host.call("renderVersion", ["contentId": WecraStubServer.contentId])
        let result = try XCTUnwrap(answer as? [String: Any])
        XCTAssertEqual(result["missingFonts"] as? [String], [], "Google'daki aile eksik sayıldı")
        let urls = asked.urls
        XCTAssertTrue(urls.contains("https://fonts.google.com/metadata/fonts"), "katalog istenmedi: \(urls)")
        let file = try XCTUnwrap(URL(string: "https://raw.githubusercontent.com/google/fonts/main/ofl/montserrat/Montserrat%5Bwght%5D.ttf"))
        let kept = await net.isKept(file)
        XCTAssertTrue(kept, "Google dosyası indirilmedi ya da diskte tutulmadı: \(urls)")
    }
}

/// A PNG's pixels as 8-bit RGBA (sRGB), for the comparison.
struct PixelImage {
    let width: Int
    let height: Int
    let bytes: [UInt8]

    init?(png: Data) {
        guard let source = CGImageSourceCreateWithData(png as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let w = image.width
        let h = image.height
        var pixels = [UInt8](repeating: 0, count: w * h * 4)
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let ok = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: w, height: h, bitsPerComponent: 8,
                                          bytesPerRow: w * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard ok else { return nil }
        width = w
        height = h
        bytes = pixels
    }

    struct Difference {
        /// Mean absolute difference per channel (0…255).
        var mean: Double
        /// Share of pixels whose largest channel difference is above 16 / 64.
        var over16: Double
        var over64: Double
        var max: Int
    }

    func difference(from other: PixelImage) -> Difference {
        guard width == other.width, height == other.height else { return Difference(mean: 255, over16: 1, over64: 1, max: 255) }
        var total = 0
        var over16 = 0
        var over64 = 0
        var largest = 0
        let count = width * height
        bytes.withUnsafeBufferPointer { a in
            other.bytes.withUnsafeBufferPointer { b in
                for p in 0..<count {
                    var pixelMax = 0
                    for c in 0..<4 {
                        let d = abs(Int(a[p * 4 + c]) - Int(b[p * 4 + c]))
                        total += d
                        if d > pixelMax { pixelMax = d }
                    }
                    if pixelMax > 16 { over16 += 1 }
                    if pixelMax > 64 { over64 += 1 }
                    if pixelMax > largest { largest = pixelMax }
                }
            }
        }
        return Difference(mean: Double(total) / Double(count * 4), over16: Double(over16) / Double(count),
                          over64: Double(over64) / Double(count), max: largest)
    }
}
