import Foundation
import Testing
@testable import StudioKit

@Suite("Slots scanned once per version (posts grid scrolling)")
struct VersionSlotsCacheTests {
    private static let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private static let emptySlot = #"<html><body><div data-type="slot" data-layer="s1" data-slot-state="empty" data-slot-ratio="4:5"></div></body></html>"#
    private static let filledSlot = #"<html><body><div data-type="slot" data-layer="s1" data-slot-state="filled" data-slot-ratio="4:5"></div></body></html>"#

    private func version(_ id: String, html: String, updatedAt: Date = t0) -> ContentVersion {
        ContentVersion(id: id, contentId: "c1", version: 1, contentHash: "h", createdAt: Self.t0, updatedAt: updatedAt,
                       slides: [Slide(html: html, width: 1080, height: 1350)])
    }

    @Test func cachedSlotsMatchAFreshScan() {
        let v = version("cache-v1-\(UUID().uuidString)", html: Self.emptySlot)
        #expect(SlotScanner.slots(of: v) == SlotScanner.slots(in: v.slides))
        #expect(SlotScanner.slots(of: v) == SlotScanner.slots(in: v.slides))
    }

    @Test func changedSlidesAreScannedAgain() {
        let id = "cache-v2-\(UUID().uuidString)"
        let before = version(id, html: Self.emptySlot)
        #expect(SlotScanner.slots(of: before).contains { $0.isEmpty })
        // Same id, slides edited in memory (different size): not served from the cache.
        var after = before
        after.slides = [Slide(html: Self.filledSlot + " ", width: 1080, height: 1350)]
        #expect(!SlotScanner.slots(of: after).contains { $0.isEmpty })
        // Same id and size but a newer edit time: scanned again too.
        let edited = version(id, html: Self.filledSlot.replacingOccurrences(of: "filled", with: "empty "), updatedAt: Self.t0.addingTimeInterval(5))
        #expect(SlotScanner.slots(of: edited) == SlotScanner.slots(in: edited.slides))
    }

    @Test func cacheStaysBounded() {
        let cache = BoundedCache<VersionSlotsCache.Key, [ImageSlot]>(limit: 2)
        let keys = (0..<3).map { VersionSlotsCache.Key(id: "k\($0)", contentHash: "h", updatedAt: Self.t0, sizes: [1]) }
        for key in keys { cache.store([], for: key) }
        #expect(cache.value(for: keys[0]) == nil)
        #expect(cache.value(for: keys[2]) != nil)
    }

    @Test func cachedContentHashEqualsCompute() {
        let a = [Slide(html: Self.emptySlot, width: 1080, height: 1350)]
        let b = [Slide(html: Self.filledSlot, width: 1080, height: 1350)]
        #expect(ContentHash.cached(a) == ContentHash.compute(a))
        #expect(ContentHash.cached(a) == ContentHash.compute(a))
        #expect(ContentHash.cached(b) == ContentHash.compute(b))
        #expect(ContentHash.cached(a) != ContentHash.cached(b))
        let resized = [Slide(html: Self.emptySlot, width: 1080, height: 1080)]
        #expect(ContentHash.cached(resized) == ContentHash.compute(resized))
    }
}
