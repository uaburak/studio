import Foundation
import ImageIO
import Observation
import StudioKit
import Testing
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import StudioIOS

/// The grid's scrolling, its tiles' framing and the zoom into the feed: what made them stutter
/// (or crop) stays fixed.
@Suite("Grid pictures: framing, observation, decoding")
@MainActor
struct IOSGridPictureTests {
    // MARK: Framing

    @Test func tileFitsThePictureItselfOverTheSlideSize() {
        // A version whose slide says 1080×1080 rendered 1080×1350: the render's ratio wins.
        let aspect = PostGridCell.fittingAspect(image: CGSize(width: 480, height: 600), slide: 1)
        #expect(aspect == 0.8)
        let tile = CGRect(x: 0, y: 0, width: 133, height: 177)
        let frame = PostGridCell.artworkFrame(aspect: aspect, in: tile)
        #expect(tile.contains(frame))
        #expect(abs(frame.width / frame.height - 0.8) < 0.01)
        // Before the picture lands, the slide's ratio places it.
        #expect(PostGridCell.fittingAspect(image: nil, slide: 1) == 1)
        #expect(PostGridCell.fittingAspect(image: .zero, slide: 0.5625) == 0.5625)
    }

    @Test func cellRefitsWhenItsPictureArrives() {
        let cell = PostGridCell(frame: CGRect(x: 0, y: 0, width: 133, height: 177))
        let view = cell.artworkView as! IOSAssetImageView
        view.image = Self.solid(CGSize(width: 108, height: 135))
        cell.layoutIfNeeded()
        #expect(abs(view.frame.width / view.frame.height - 0.8) < 0.02)
        #expect(cell.contentView.bounds.contains(view.frame))
    }

    // MARK: Observation

    /// A screen that configures a picture view inside its own render (the grid's snapshot, the
    /// feed's rows) must not be woken when that picture (or any other) lands.
    @Test func bindingInsideARenderDoesNotSubscribeTheRender() async {
        let store = IOSImageStore()
        let view = IOSAssetImageView(store: nil, displayWidth: 140)
        let rendered = Counter()
        withObservationTracking {
            view.store = store
            view.assetId = "asset-a"
        } onChange: {
            rendered.count += 1
        }
        // Let the view's own deferred observing start, then land its picture and another one.
        await Task.yield()
        try? await Task.sleep(for: .milliseconds(50))
        store.store(Self.solid(CGSize(width: 48, height: 60)), for: "asset-a")
        store.store(Self.solid(CGSize(width: 48, height: 60)), for: "asset-b")
        try? await Task.sleep(for: .milliseconds(50))
        #expect(rendered.count == 0)
        // The view itself still got its picture.
        #expect(view.image != nil)
    }

    @Test func aPictureLandingWakesOnlyItsOwnViews() {
        let store = IOSImageStore()
        let woken = Counter()
        withObservationTracking {
            _ = store.image("asset-a", width: 480)
        } onChange: {
            woken.count += 1
        }
        store.store(Self.solid(CGSize(width: 10, height: 10)), for: "asset-b")
        #expect(woken.count == 0)
        store.store(Self.solid(CGSize(width: 10, height: 10)), for: "asset-a")
        #expect(woken.count == 1)
    }

    @Test func cachedPictureShowsAtOnceOnBind() {
        let store = IOSImageStore()
        store.store(Self.solid(CGSize(width: 48, height: 60)), for: "asset-c")
        let view = IOSAssetImageView(store: store, displayWidth: 140)
        view.assetId = "asset-c"
        #expect(view.image != nil)
    }

    @Test func heldPictureStaysUntilReleased() async {
        let store = IOSImageStore()
        let view = IOSAssetImageView(store: store, displayWidth: nil)
        let small = Self.solid(CGSize(width: 48, height: 60))
        view.holdsShownPicture = true
        view.assetId = "asset-d"
        view.image = small
        try? await Task.sleep(for: .milliseconds(30))
        store.store(Self.solid(CGSize(width: 480, height: 600)), for: "asset-d")
        try? await Task.sleep(for: .milliseconds(30))
        #expect(view.image === small)
        view.holdsShownPicture = false
        #expect(view.image?.size == CGSize(width: 480, height: 600))
    }

    // MARK: Decoding

    @Test func decodesAtTheTileSize() async {
        let data = Self.jpeg(width: 1080, height: 1350)
        let image = await IOSImageStore.decode(data, width: 480)
        #expect(image?.cgImage?.width == 480)
        #expect(image?.cgImage?.height == 600)
    }

    // MARK: Feed opening

    @Test func feedRowHeightsAreMeasuredOncePerCaption() {
        let cards = Self.cards(60)
        PostFeedCell.forgetCaptionLayouts()
        let clock = ContinuousClock()
        let cold = clock.measure {
            for card in cards { _ = PostFeedCell.metrics(card: card, brand: "Marka", width: 402, expanded: false) }
        }
        let warm = clock.measure {
            for card in cards { _ = PostFeedCell.metrics(card: card, brand: "Marka", width: 402, expanded: false) }
        }
        print("[perf] feed row heights, 60 posts: cold \(cold), warm \(warm)")
        // Same answer either way.
        let first = PostFeedCell.metrics(card: cards[0], brand: "Marka", width: 402, expanded: false)
        PostFeedCell.forgetCaptionLayouts()
        let again = PostFeedCell.metrics(card: cards[0], brand: "Marka", width: 402, expanded: false)
        #expect(first.height == again.height)
        #expect(warm < cold)
    }

    @Test func gridPreparesFeedCaptionsOffTheMainThread() async {
        let cards = Self.cards(60)
        PostFeedCell.forgetCaptionLayouts()
        await PostFeedCell.prepareCaptions(cards, brand: "Marka", feedWidth: 402)
        #expect(cards.allSatisfy { PostFeedCell.hasCaptionLayout(brand: "Marka", text: $0.content.caption, feedWidth: 402) })
        // Prepared off the main thread, the same as measured on it.
        let prepared = PostFeedCell.metrics(card: cards[3], brand: "Marka", width: 402, expanded: false)
        let clock = ContinuousClock()
        let opening = clock.measure {
            for card in cards { _ = PostFeedCell.metrics(card: card, brand: "Marka", width: 402, expanded: false) }
        }
        print("[perf] feed row heights after the grid prepared them, 60 posts: \(opening)")
        PostFeedCell.forgetCaptionLayouts()
        let measured = PostFeedCell.metrics(card: cards[3], brand: "Marka", width: 402, expanded: false)
        #expect(prepared.height == measured.height)
        #expect(PostFeedCell.caption(brand: "Marka", text: cards[3].content.caption, width: 374, expanded: false).1)
    }

    // MARK: Helpers

    final class Counter: @unchecked Sendable {
        var count = 0
    }

    static func solid(_ size: CGSize) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).image { context in
            UIColor.orange.setFill()
            context.fill(CGRect(origin: .zero, size: size))
        }
    }

    static func jpeg(width: Int, height: Int) -> Data {
        let image = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            return format
        }()).image { context in
            for row in 0..<27 {
                UIColor(hue: CGFloat(row) / 27, saturation: 0.7, brightness: 0.9, alpha: 1).setFill()
                context.fill(CGRect(x: 0, y: row * 50, width: width, height: 50))
            }
        }
        return image.jpegData(compressionQuality: 0.9)!
    }

    static func cards(_ count: Int) -> [PostCard] {
        let caption = String(repeating: "Bu sezonun yeni ürünü raflarda; hemen dene, farkı hisset. ", count: 8)
        return (0..<count).map { index in
            let content = Content(
                id: "post-\(index)", brandId: "brand", type: .post, title: "Post \(index)", status: .draft,
                targetPlatforms: [.instagram], caption: caption + "\(index)", currentVersion: nil,
                createdAt: Date(), updatedAt: Date())
            return PostCard(content: content)
        }
    }
}

/// Timings for Instruments-free comparison (XCTest `measure`): a grid picture decoded at the
/// tile's size against the whole picture decoded and prepared for display.
final class IOSGridDecodePerformanceTests: XCTestCase {
    private var data = Data()

    override func setUp() {
        super.setUp()
        data = MainActor.assumeIsolated { IOSGridPictureTests.jpeg(width: 1080, height: 1350) }
    }

    func testDownsampleToTileSize() {
        let data = data
        measure {
            for _ in 0..<10 { _ = IOSImageStore.decodeNow(data, width: 480) }
        }
    }

    /// What the grid really decodes: the server's 480 px thumbnail, from disk.
    func testDecodeServerThumbnail() {
        let thumbnail = MainActor.assumeIsolated { IOSGridPictureTests.jpeg(width: 480, height: 600) }
        measure {
            for _ in 0..<10 { _ = IOSImageStore.decodeNow(thumbnail, width: 480) }
        }
    }

    func testFullDecodeForComparison() {
        let data = data
        measure {
            for _ in 0..<10 { _ = UIImage(data: data)?.preparingForDisplay() }
        }
    }
}
