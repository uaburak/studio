import CoreGraphics
import Testing
@testable import StudioIOS

/// İŞ 1: a grid tile shows the whole design at its own ratio (never its corner, never cropped).
@Suite("Post grid tile fits the whole design")
@MainActor
struct IOSPostTileTests {
    private let tile = CGRect(x: 0, y: 0, width: 129, height: 172) // 3:4, an iPhone's three columns

    @Test func portraitPostFitsWithBandsAboveAndBelow() {
        // 1080×1350 (rendered 2160×2700): 4:5 is wider than the 3:4 tile.
        let frame = PostGridCell.artworkFrame(aspect: 1080.0 / 1350.0, in: tile)
        #expect(abs(frame.width - tile.width) < 0.5)
        #expect(abs(frame.width / frame.height - 0.8) < 0.01)
        #expect(tile.contains(frame))
        #expect(abs(frame.midY - tile.midY) < 0.5)
    }

    @Test func storyFitsWithBandsAtTheSides() {
        let frame = PostGridCell.artworkFrame(aspect: 1080.0 / 1920.0, in: tile)
        #expect(abs(frame.height - tile.height) < 0.5)
        #expect(abs(frame.width / frame.height - 0.5625) < 0.01)
        #expect(tile.contains(frame))
        #expect(abs(frame.midX - tile.midX) < 0.5)
    }

    @Test func squareAndUnknownRatios() {
        let square = PostGridCell.artworkFrame(aspect: 1, in: tile)
        #expect(abs(square.width - square.height) < 0.5)
        #expect(tile.contains(square))
        #expect(PostGridCell.artworkFrame(aspect: nil, in: tile) == tile)
        #expect(PostGridCell.artworkFrame(aspect: 0, in: tile) == tile)
        #expect(PostGridCell.artworkFrame(aspect: .infinity, in: tile) == tile)
    }
}
