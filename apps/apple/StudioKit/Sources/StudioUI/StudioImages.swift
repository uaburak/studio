#if canImport(UIKit)
import Foundation
import Observation
import os
import StudioKit
import UIKit

// MARK: - Images

/// One cached picture: an asset at a thumbnail width (nil = shown full screen, 1280 px).
public struct StudioImageKey: Hashable, Sendable {
    public var assetId: EntityID
    public var width: Int

    public static let fullWidth = AssetThumbnail.widths.last ?? 1280

    public init(_ assetId: EntityID, width: Int? = nil) {
        self.assetId = assetId
        self.width = width.map { AssetThumbnail.width(for: Double($0)) } ?? Self.fullWidth
    }
}

/// Decoded pictures, bounded (M5): an `NSCache` with a byte budget, emptied on a memory warning
/// and when the app goes to the background. Pictures come from the server's thumbnail endpoint at
/// the size they are shown and are decoded with ImageIO at that size, never as full bitmaps.
@MainActor
@Observable
public final class StudioImageStore {
    /// The app model that owns the store (an app reaches its own services through it).
    @ObservationIgnored public weak var owner: AnyObject?
    /// Fetches a picture's bytes at a thumbnail width (the app wires its data service here).
    @ObservationIgnored public var thumbnailLoader: (@MainActor (EntityID, Int) async throws -> Data)?
    /// Fetches a picture's whole file (sharing, saving).
    @ObservationIgnored public var fullLoader: (@MainActor (EntityID) async throws -> Data)?
    /// One per asset, bumped when a copy of that asset lands (the pictures live in `cache`), so
    /// only the views bound to it refresh. One shared dictionary used to wake every bound
    /// picture on screen, and the screen around them, each time any picture landed.
    @ObservationIgnored private var signals: [EntityID: StudioImageSignal] = [:]
    public private(set) var failed: Set<StudioImageKey> = []
    @ObservationIgnored private var loading: Set<StudioImageKey> = []
    @ObservationIgnored private let cache = NSCache<KeyBox, UIImage>()
    /// Pictures the phone itself picked (uploads), shown until the Mac's copy loads.
    @ObservationIgnored private let seeded = NSCache<NSString, UIImage>()
    @ObservationIgnored private var observers: [any NSObjectProtocol] = []
    @ObservationIgnored private var phoneMade: Set<EntityID> = []
    private var failedPhoneMade: Set<EntityID> = []

    /// About 80 MB of decoded pixels (a 1280×1600 slide is ~8 MB, a grid thumbnail ~1.6 MB).
    public static let costLimit = 80 * 1024 * 1024

    private final class KeyBox: NSObject {
        let key: StudioImageKey
        init(_ key: StudioImageKey) { self.key = key }
        override var hash: Int { key.hashValue }
        override func isEqual(_ object: Any?) -> Bool { (object as? KeyBox)?.key == key }
    }

    public init() {
        cache.totalCostLimit = Self.costLimit
        cache.countLimit = 400
        seeded.totalCostLimit = 16 * 1024 * 1024
        let center = NotificationCenter.default
        for name in [UIApplication.didReceiveMemoryWarningNotification, UIApplication.didEnterBackgroundNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.purge() }
            })
        }
    }

    /// Drop every decoded picture (views keep the one they show; others load again when needed).
    public func purge() {
        cache.removeAllObjects()
        seeded.removeAllObjects()
    }

    public func seed(_ image: UIImage, for assetId: EntityID) {
        seeded.setObject(image, forKey: assetId as NSString, cost: Self.cost(image))
        if failed.contains(where: { $0.assetId == assetId }) { failed = failed.filter { $0.assetId != assetId } }
        bump(assetId)
    }

    private func signal(_ assetId: EntityID) -> StudioImageSignal {
        if let existing = signals[assetId] { return existing }
        let made = StudioImageSignal()
        signals[assetId] = made
        return made
    }

    private func bump(_ assetId: EntityID) {
        signal(assetId).revision += 1
    }

    /// Marks an asset the Mac makes no thumbnail of (a video): it is never fetched here (the
    /// thumbnail route would fall back to the whole file); the phone makes its picture and hands
    /// it over with `store`, or reports with `phoneMadeFailed`.
    public func expectPhoneMade(_ assetId: EntityID) {
        phoneMade.insert(assetId)
    }

    /// A picture the phone made for an asset the Mac has no thumbnail of (a video's poster frame).
    /// Kept as the full-size copy, so every view bound to the asset, at any width, shows it.
    public func store(_ image: UIImage, for assetId: EntityID) {
        let key = StudioImageKey(assetId)
        cache.setObject(image, forKey: KeyBox(key), cost: Self.cost(image))
        failedPhoneMade.remove(assetId)
        bump(assetId)
    }

    public func phoneMadeFailed(_ assetId: EntityID) {
        guard phoneMade.contains(assetId) else { return }
        failedPhoneMade.insert(assetId)
    }

    /// The picture at `width` px (nil: full size); a seeded or larger cached copy stands in.
    public func image(_ assetId: EntityID, width: Int? = nil) -> UIImage? {
        _ = signal(assetId).revision
        return cachedImage(assetId, width: width)
    }

    /// `image` without observing: what is decoded right now (a view shows it at once, without
    /// subscribing the screen that configures it).
    public func cachedImage(_ assetId: EntityID, width: Int? = nil) -> UIImage? {
        let key = StudioImageKey(assetId, width: width)
        if let hit = cache.object(forKey: KeyBox(key)) { return hit }
        for other in AssetThumbnail.widths where other > key.width {
            if let larger = cache.object(forKey: KeyBox(StudioImageKey(assetId, width: other))) { return larger }
        }
        return seeded.object(forKey: assetId as NSString)
    }

    /// Any cached copy of the picture (the largest one), so a viewer opens on what is already
    /// loaded instead of an empty frame while the full-size copy arrives.
    public func anyCached(_ assetId: EntityID) -> UIImage? {
        for width in AssetThumbnail.widths.reversed() {
            if let hit = cache.object(forKey: KeyBox(StudioImageKey(assetId, width: width))) { return hit }
        }
        return seeded.object(forKey: assetId as NSString)
    }

    public func hasFailed(_ assetId: EntityID, width: Int? = nil) -> Bool {
        failed.contains(StudioImageKey(assetId, width: width)) || failedPhoneMade.contains(assetId)
    }

    public func load(_ assetId: EntityID, width: Int? = nil) {
        let key = StudioImageKey(assetId, width: width)
        guard cache.object(forKey: KeyBox(key)) == nil, !loading.contains(key), !failed.contains(key),
              !phoneMade.contains(assetId), let loader = thumbnailLoader else { return }
        loading.insert(key)
        Task {
            defer { loading.remove(key) }
            do {
                let fetchState = StudioPerf.signposter.beginInterval("ImageFetch", id: StudioPerf.signposter.makeSignpostID(), "w\(key.width)")
                let data = try await loader(assetId, key.width)
                StudioPerf.signposter.endInterval("ImageFetch", fetchState)
                if let image = await Self.decode(data, width: key.width) {
                    cache.setObject(image, forKey: KeyBox(key), cost: Self.cost(image))
                    bump(assetId)
                } else {
                    Self.log.error("asset \(assetId, privacy: .public) w\(key.width): \(data.count) bytes could not be decoded")
                    failed.insert(key)
                }
            } catch {
                Self.log.error("asset \(assetId, privacy: .public) w\(key.width): picture could not be loaded: \(String(describing: error), privacy: .public)")
                failed.insert(key)
            }
        }
    }

    nonisolated public static let log = Logger(subsystem: "net.burakkoc.studio", category: "images")

    /// "Yeniden dene" on one picture that failed.
    public func retry(_ assetId: EntityID) {
        failed = failed.filter { $0.assetId != assetId }
        failedPhoneMade.remove(assetId)
    }

    /// Full-size bytes for sharing / saving.
    public func data(_ assetId: EntityID) async -> Data? {
        guard let fullLoader else { return nil }
        return try? await fullLoader(assetId)
    }

    /// Retry images that failed (e.g. after reconnecting).
    public func retryFailed() {
        failed = []
        failedPhoneMade = []
    }

    public func clear() {
        purge()
        for signal in signals.values { signal.revision += 1 }
        failed = []
        failedPhoneMade = []
    }

    public static func cost(_ image: UIImage) -> Int {
        if let cg = image.cgImage { return ImageDownsampler.memoryCost(cg) }
        return Int(image.size.width * image.scale * image.size.height * image.scale * 4)
    }

    /// Decode at `width` px off the main thread (ImageIO thumbnail; no full-size bitmap), in
    /// the format the screen draws (`preparingForDisplay`): a picture in another pixel format
    /// (a wide-colour or 16-bit PNG) was otherwise converted on the main thread when first drawn.
    nonisolated public static func decode(_ data: Data, width: Int) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            decodeNow(data, width: width)
        }.value
    }

    nonisolated public static func decodeNow(_ data: Data, width: Int) -> UIImage? {
        let state = StudioPerf.signposter.beginInterval("ImageDecode", id: StudioPerf.signposter.makeSignpostID(), "w\(width) \(data.count) B")
        defer { StudioPerf.signposter.endInterval("ImageDecode", state) }
        guard let cg = ImageDownsampler.downsample(data, width: width) else { return nil }
        let image = UIImage(cgImage: cg)
        return image.preparingForDisplay() ?? image
    }
}

/// Bumped when a copy of one asset lands (see `StudioImageStore.signals`).
@Observable
public final class StudioImageSignal {
    public var revision = 0
}

/// Signposts for Instruments (Points of Interest): picture fetches and decodes, the zoom out of
/// a grid tile. Cheap when nothing records.
public enum StudioPerf {
    nonisolated public static let signposter = OSSignposter(subsystem: "net.burakkoc.studio", category: .pointsOfInterest)
}

public final class StudioAssetImageView: UIImageView {
    public weak var store: StudioImageStore? {
        didSet { if store !== oldValue { bind() } }
    }
    private var token: StudioObservationToken?
    private let spinner = UIActivityIndicatorView(style: .medium)
    /// Shown when the picture could not be loaded (never a silent empty frame): tap to retry.
    private let failureButton = UIButton(type: .system)
    /// Pixel width to load (nil: full size). Set from the view's width in points.
    private var pixelWidth: Int?

    public var assetId: EntityID? {
        didSet {
            guard assetId != oldValue else { return }
            image = nil
            bind()
        }
    }

    /// Called when the picture shown changes size (a tile fits its frame to the picture's ratio).
    public var onImageSizeChange: (() -> Void)?

    public override var image: UIImage? {
        didSet {
            if image != nil { spinner.stopAnimating() }
            if image?.size != oldValue?.size { onImageSizeChange?() }
        }
    }

    /// While on, a sharper copy that lands does not replace the picture already shown (a page
    /// flying out of its grid tile keeps the tile's copy for the flight: swapping in a large
    /// picture mid-flight uploaded a new texture during the animation). Turning it off shows it.
    public var holdsShownPicture = false {
        didSet {
            if oldValue, !holdsShownPicture { bind() }
        }
    }

    /// Bumped on every bind: a deferred start of an older bind does nothing.
    private var bindGeneration = 0

    /// `displayWidth`: about how wide the view is shown, in points (nil: full screen / zoomable).
    public init(store: StudioImageStore?, assetId: EntityID? = nil, cornerRadius: CGFloat = 0, contentMode: UIView.ContentMode = .scaleAspectFill, displayWidth: CGFloat? = nil) {
        self.store = store
        self.assetId = assetId
        self.pixelWidth = displayWidth.map { AssetThumbnail.width(points: Double($0), scale: Double(UITraitCollection.current.displayScale)) }
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        self.contentMode = contentMode
        clipsToBounds = true
        // A picture drawn smaller than its pixels, moving sideways, had its fine print (a
        // product's label) flicker from frame to frame; mipmaps keep it steady.
        layer.minificationFilter = .trilinear
        backgroundColor = StudioTheme.fill
        if cornerRadius > 0 {
            layer.cornerRadius = cornerRadius
            layer.cornerCurve = .continuous
        }
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.hidesWhenStopped = true
        addSubview(spinner)
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "arrow.clockwise", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        config.imagePlacement = .top
        config.imagePadding = 4
        config.title = "Görsel yüklenemedi"
        config.subtitle = "Dokun: yeniden dene"
        config.titleAlignment = .center
        config.baseForegroundColor = StudioTheme.textSecondary
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .systemFont(ofSize: 11, weight: .semibold); return a }
        config.subtitleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .systemFont(ofSize: 10); return a }
        failureButton.configuration = config
        failureButton.translatesAutoresizingMaskIntoConstraints = false
        failureButton.isHidden = true
        failureButton.addAction(UIAction { [weak self] _ in self?.retry() }, for: .touchUpInside)
        addSubview(failureButton)
        isUserInteractionEnabled = true
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: centerYAnchor),
            failureButton.centerXAnchor.constraint(equalTo: centerXAnchor),
            failureButton.centerYAnchor.constraint(equalTo: centerYAnchor),
            failureButton.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor, constant: -8),
        ])
        bind()
    }

    /// Whether the "could not load" note is showing (tests).
    public var showsFailure: Bool { !failureButton.isHidden }

    private func retry() {
        guard let store, let assetId else { return }
        store.retry(assetId)
        failureButton.isHidden = true
        bind()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func bind() {
        token?.cancel()
        token = nil
        bindGeneration += 1
        failureButton.isHidden = true
        guard let store, let assetId else {
            image = nil
            spinner.stopAnimating()
            return
        }
        let width = pixelWidth
        // A picture already decoded shows at once (no empty frame on a reused tile), read
        // without observing anything.
        if let ready = store.cachedImage(assetId, width: width), !(holdsShownPicture && image != nil) {
            image = ready
            spinner.stopAnimating()
        } else if image == nil {
            spinner.startAnimating()
        }
        // The observing starts on the next turn of the main queue, never inside the caller's
        // own observation: a screen that configures its cells in its render (the grid, the
        // feed) used to be subscribed to every picture, and re-rendered whole (snapshot, header,
        // bar buttons) each time one landed, also while scrolling and during the zoom.
        let generation = bindGeneration
        DispatchQueue.main.async { [weak self, weak store] in
            guard let self, let store, self.bindGeneration == generation else { return }
            self.observe(store, assetId: assetId, width: width)
        }
    }

    private func observe(_ store: StudioImageStore, assetId: EntityID, width: Int?) {
        store.load(assetId, width: width)
        token = observeStudio { [weak self, weak store] in
            guard let self, let store else { return }
            if let loaded = store.image(assetId, width: width) {
                if self.holdsShownPicture, self.image != nil {
                    self.spinner.stopAnimating()
                    return
                }
                self.image = loaded
                self.spinner.stopAnimating()
                self.failureButton.isHidden = true
            } else if store.hasFailed(assetId, width: width) {
                self.spinner.stopAnimating()
                self.failureButton.isHidden = self.image != nil
            } else {
                // Evicted (memory warning) while bound: keep what is shown and load it again.
                if self.image == nil { self.spinner.startAnimating() }
                store.load(assetId, width: width)
            }
        }
    }
}

public enum StudioImageImport {
    public struct Imported {
        public var file: UploadFile
        public var thumbnail: UIImage
    }

    /// Longest side sent to the Mac (keeps uploads fast on cellular; renders use 1080–2160 px).
    public static let maxPixel: CGFloat = 3072

    /// A picture as it goes to the Mac: a picture with transparency (a PNG product shot on a
    /// clear background) stays PNG with its alpha; anything else (camera, HEIC, JPEG) becomes JPEG.
    public static func from(image: UIImage, filename: String = "fotograf.jpg") throws -> Imported {
        let base = (filename as NSString).deletingPathExtension
        let name = base.isEmpty ? "fotograf" : base
        if hasAlpha(image) {
            // PNG is lossless and larger: step the size down until it fits the upload limit.
            for side in [maxPixel, 2048, 1536] {
                let prepared = downscaled(image, maxPixel: side, opaque: false)
                guard let png = prepared.pngData() else { break }
                if png.count <= AssetMimeRules.imageMaxBytes {
                    return imported(prepared, data: png, filename: "\(name).png", mimeType: "image/png")
                }
            }
            throw StudioAPIError.invalidConfiguration("Saydam fotoğraf 20 MB sınırına sığmıyor.")
        }
        let prepared = downscaled(image, maxPixel: maxPixel, opaque: true)
        guard let jpeg = prepared.jpegData(compressionQuality: 0.88) else {
            throw StudioAPIError.invalidConfiguration("Fotoğraf kodlanamadı.")
        }
        guard jpeg.count <= AssetMimeRules.imageMaxBytes else {
            throw StudioAPIError.invalidConfiguration("Fotoğraf 20 MB sınırını aşıyor.")
        }
        return imported(prepared, data: jpeg, filename: "\(name).jpg", mimeType: "image/jpeg")
    }

    private static func imported(_ prepared: UIImage, data: Data, filename: String, mimeType: String) -> Imported {
        let width = Int(prepared.size.width * prepared.scale)
        let height = Int(prepared.size.height * prepared.scale)
        let upload = UploadFile(
            filename: filename, mimeType: mimeType, data: data,
            width: width > 0 ? width : nil, height: height > 0 ? height : nil)
        return Imported(file: upload, thumbnail: thumbnail(prepared))
    }

    /// The picture carries an alpha channel (PNG, some HEIC); camera photos and JPEGs do not.
    public static func hasAlpha(_ image: UIImage) -> Bool {
        guard let cg = image.cgImage else { return false }
        return hasAlpha(cg.alphaInfo)
    }

    public static func hasAlpha(_ info: CGImageAlphaInfo) -> Bool {
        switch info {
        case .none, .noneSkipFirst, .noneSkipLast: false
        default: true
        }
    }

    public static func downscaled(_ image: UIImage, maxPixel: CGFloat = maxPixel, opaque: Bool = true) -> UIImage {
        let pixelW = image.size.width * image.scale
        let pixelH = image.size.height * image.scale
        let longest = max(pixelW, pixelH)
        guard longest > maxPixel, longest > 0 else { return normalized(image, opaque: opaque) }
        let factor = maxPixel / longest
        let size = CGSize(width: (pixelW * factor).rounded(), height: (pixelH * factor).rounded())
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        format.opaque = opaque
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    }

    /// Camera photos carry an orientation flag; draw them upright (keeping alpha unless `opaque`).
    public static func normalized(_ image: UIImage, opaque: Bool = true) -> UIImage {
        guard image.imageOrientation != .up else { return image }
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = image.scale
        format.opaque = opaque
        return UIGraphicsImageRenderer(size: image.size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: image.size)) }
    }

    public static func thumbnail(_ image: UIImage, side: CGFloat = 240) -> UIImage {
        image.preparingThumbnail(of: CGSize(width: side, height: side * image.size.height / max(image.size.width, 1))) ?? image
    }
}

#endif
