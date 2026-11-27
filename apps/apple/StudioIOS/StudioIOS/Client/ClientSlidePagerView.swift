import AVFoundation
import StudioKit
import StudioUI
import UIKit

/// A post's slides side by side, one per page (swipe), each picture fitted whole at its own
/// ratio. A reel's video plays on its page (muted until tapped, looping); it is downloaded once
/// into the disk cache and plays from there. Notes pinned on a slide show as numbered dots, and
/// with `onTapPoint` set a tap reports where on the slide it landed (0–1 fractions).
final class ClientSlidePagerView: UIView, UICollectionViewDataSource, UICollectionViewDelegateFlowLayout {
    private let app: IOSClientModel
    private(set) var collectionView: UICollectionView!
    private let pageControl = UIPageControl()
    private var heightConstraint: NSLayoutConstraint!

    private(set) var slides: [ClientSlide] = []
    /// Notes pinned on slides (numbered in the order given).
    var pins: [(number: Int, pin: ClientPin)] = [] { didSet { refreshVisiblePins() } }
    /// The point being placed (the composer), drawn larger in orange.
    var draftPin: ClientPin? { didSet { refreshVisiblePins() } }
    /// Set: a tap on a slide reports the point instead of toggling the video's sound.
    var onTapPoint: ((Int, CGPoint) -> Void)?
    var onPageChange: ((Int) -> Void)?
    private(set) var currentIndex = 0
    /// The tallest a page may be (a 9:16 reel on a short screen).
    var maxHeight: CGFloat = 640 { didSet { setNeedsLayout() } }

    init(app: IOSClientModel) {
        self.app = app
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        let layout = UICollectionViewFlowLayout()
        layout.scrollDirection = .horizontal
        layout.minimumLineSpacing = 0
        layout.minimumInteritemSpacing = 0
        collectionView = UICollectionView(frame: .zero, collectionViewLayout: layout)
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.isPagingEnabled = true
        collectionView.showsHorizontalScrollIndicator = false
        collectionView.backgroundColor = StudioTheme.postMuted
        collectionView.dataSource = self
        collectionView.delegate = self
        collectionView.register(ClientSlideCell.self, forCellWithReuseIdentifier: "slide")
        addSubview(collectionView)
        pageControl.translatesAutoresizingMaskIntoConstraints = false
        pageControl.currentPageIndicatorTintColor = StudioTheme.ink
        pageControl.pageIndicatorTintColor = StudioTheme.fillStrong
        pageControl.hidesForSinglePage = true
        pageControl.isUserInteractionEnabled = false
        addSubview(pageControl)
        heightConstraint = collectionView.heightAnchor.constraint(equalToConstant: 400)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: trailingAnchor),
            heightConstraint,
            pageControl.topAnchor.constraint(equalTo: collectionView.bottomAnchor, constant: 2),
            pageControl.centerXAnchor.constraint(equalTo: centerXAnchor),
            pageControl.bottomAnchor.constraint(equalTo: bottomAnchor),
            pageControl.heightAnchor.constraint(equalToConstant: 26),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The page area (the zoom lands on it).
    var pictureView: UIView { collectionView }

    func set(slides: [ClientSlide]) {
        let changed = slides != self.slides
        self.slides = slides
        pageControl.numberOfPages = slides.count
        if changed {
            collectionView.reloadData()
            setNeedsLayout()
        }
        currentIndex = min(currentIndex, max(slides.count - 1, 0))
        pageControl.currentPage = currentIndex
    }

    func scroll(to index: Int, animated: Bool) {
        guard slides.indices.contains(index) else { return }
        layoutIfNeeded()
        collectionView.scrollToItem(at: IndexPath(item: index, section: 0), at: .centeredHorizontally, animated: animated)
        setCurrent(index)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = bounds.width
        guard width > 0 else { return }
        // The page is as tall as the tallest slide needs (capped), so no slide is cropped.
        let aspects = slides.map(\.aspect).filter { $0 > 0 }
        let narrowest = aspects.min() ?? 0.8
        let height = min((width / narrowest).rounded(), maxHeight)
        if abs(heightConstraint.constant - height) > 0.5 {
            heightConstraint.constant = height
            collectionView.collectionViewLayout.invalidateLayout()
        }
    }

    func collectionView(_ collectionView: UICollectionView, layout: UICollectionViewLayout, sizeForItemAt indexPath: IndexPath) -> CGSize {
        CGSize(width: max(collectionView.bounds.width, 1), height: max(heightConstraint.constant, 1))
    }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int { slides.count }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: "slide", for: indexPath) as! ClientSlideCell
        let slide = slides[indexPath.item]
        cell.configure(slide, app: app)
        cell.onTap = { [weak self, weak cell] point in
            guard let self else { return }
            if let onTapPoint = self.onTapPoint { onTapPoint(slide.index, point) } else { cell?.toggleSound() }
        }
        cell.showPins(pinsFor(slide.index), draft: draftPin?.slideIndex == slide.index ? draftPin : nil)
        if indexPath.item == currentIndex, window != nil { cell.startVideo() }
        return cell
    }

    func collectionView(_ collectionView: UICollectionView, didEndDisplaying cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        (cell as? ClientSlideCell)?.stopVideo()
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        let index = Int((scrollView.contentOffset.x / max(scrollView.bounds.width, 1)).rounded())
        setCurrent(index)
    }

    private func setCurrent(_ index: Int) {
        let clamped = min(max(index, 0), max(slides.count - 1, 0))
        let changed = clamped != currentIndex
        currentIndex = clamped
        pageControl.currentPage = clamped
        for cell in collectionView.visibleCells {
            guard let slideCell = cell as? ClientSlideCell, let path = collectionView.indexPath(for: cell) else { continue }
            if path.item == clamped { slideCell.startVideo() } else { slideCell.stopVideo() }
        }
        if changed { onPageChange?(clamped) }
    }

    /// Plays the shown page's video (the page appeared) or stops every video (it left).
    func setPlaying(_ playing: Bool) {
        for cell in collectionView.visibleCells {
            guard let slideCell = cell as? ClientSlideCell, let path = collectionView.indexPath(for: cell) else { continue }
            if playing, path.item == currentIndex { slideCell.startVideo() } else { slideCell.stopVideo() }
        }
    }

    private func pinsFor(_ slideIndex: Int) -> [(Int, ClientPin)] {
        pins.filter { $0.pin.slideIndex == slideIndex }.map { ($0.number, $0.pin) }
    }

    private func refreshVisiblePins() {
        for cell in collectionView.visibleCells {
            guard let slideCell = cell as? ClientSlideCell, let path = collectionView.indexPath(for: cell), slides.indices.contains(path.item) else { continue }
            let index = slides[path.item].index
            slideCell.showPins(pinsFor(index), draft: draftPin?.slideIndex == index ? draftPin : nil)
        }
    }

    /// Briefly enlarges the dot of note `number` (a note was tapped in the thread).
    func pulse(number: Int) {
        for cell in collectionView.visibleCells { (cell as? ClientSlideCell)?.pulse(number: number) }
    }
}

/// One slide: the picture fitted whole, a video above it when it has one, the pins on top.
final class ClientSlideCell: UICollectionViewCell {
    private var image: StudioAssetImageView?
    private let video = VideoSlideView()
    private let pinLayer = UIView()
    private let missing = UILabel.studio("Görsel hazırlanıyor", size: 13, weight: .medium, color: StudioTheme.textSecondary, lines: 2, style: .footnote)
    private var slide: ClientSlide?
    private weak var app: IOSClientModel?
    var onTap: ((CGPoint) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.clipsToBounds = true
        missing.textAlignment = .center
        contentView.addSubview(missing)
        NSLayoutConstraint.activate([
            missing.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            missing.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
        ])
        video.isHidden = true
        contentView.addSubview(video)
        pinLayer.isUserInteractionEnabled = false
        contentView.addSubview(pinLayer)
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped(_:))))
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func prepareForReuse() {
        super.prepareForReuse()
        stopVideo()
        video.reset()
    }

    func configure(_ slide: ClientSlide, app: IOSClientModel) {
        self.slide = slide
        self.app = app
        if image == nil {
            let made = StudioAssetImageView(store: app.images, cornerRadius: 0, contentMode: .scaleAspectFit, displayWidth: nil)
            made.translatesAutoresizingMaskIntoConstraints = true
            made.backgroundColor = .clear
            contentView.insertSubview(made, belowSubview: video)
            image = made
        }
        image?.assetId = slide.imageAssetId
        image?.isHidden = slide.imageAssetId == nil
        missing.isHidden = slide.imageAssetId != nil || slide.videoAssetId != nil
        video.isHidden = slide.videoAssetId == nil
        accessibilityLabel = "Slayt \(slide.index + 1)"
        isAccessibilityElement = true
        setNeedsLayout()
    }

    /// Where the slide's picture sits (whole, centred, at its own ratio).
    var pictureFrame: CGRect {
        let bounds = contentView.bounds
        guard let slide, bounds.width > 0, bounds.height > 0 else { return bounds }
        let aspect = CGFloat(slide.aspect)
        var size = bounds.size
        if aspect > bounds.width / bounds.height { size.height = bounds.width / aspect } else { size.width = bounds.height * aspect }
        return CGRect(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2, width: size.width, height: size.height)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let frame = pictureFrame
        image?.frame = frame
        video.frame = frame
        pinLayer.frame = frame
        layoutPins()
    }

    @objc private func tapped(_ gesture: UITapGestureRecognizer) {
        let frame = pictureFrame
        let point = gesture.location(in: contentView)
        guard frame.width > 0, frame.height > 0 else { return }
        let fraction = CGPoint(x: (point.x - frame.minX) / frame.width, y: (point.y - frame.minY) / frame.height)
        guard (0...1).contains(fraction.x), (0...1).contains(fraction.y) else { return }
        onTap?(fraction)
    }

    // MARK: Pins

    private var shownPins: [(Int, ClientPin)] = []
    private var shownDraft: ClientPin?

    func showPins(_ pins: [(Int, ClientPin)], draft: ClientPin?) {
        shownPins = pins
        shownDraft = draft
        pinLayer.subviews.forEach { $0.removeFromSuperview() }
        for (number, _) in pins { pinLayer.addSubview(PinDot(number: number, draft: false)) }
        if draft != nil { pinLayer.addSubview(PinDot(number: nil, draft: true)) }
        layoutPins()
    }

    private func layoutPins() {
        let size = pinLayer.bounds.size
        var points = shownPins.map(\.1)
        if let shownDraft { points.append(shownDraft) }
        for (view, pin) in zip(pinLayer.subviews, points) {
            view.center = CGPoint(x: CGFloat(pin.x) * size.width, y: CGFloat(pin.y) * size.height)
        }
    }

    func pulse(number: Int) {
        for case let dot as PinDot in pinLayer.subviews where dot.number == number {
            UIView.animate(withDuration: 0.18, animations: { dot.transform = CGAffineTransform(scaleX: 1.6, y: 1.6) }) { _ in
                UIView.animate(withDuration: 0.25) { dot.transform = .identity }
            }
        }
    }

    // MARK: Video

    func startVideo() {
        guard let slide, let videoId = slide.videoAssetId, let app else { return }
        video.play(assetId: videoId, backend: app.backend)
    }

    func stopVideo() { video.pause() }

    func toggleSound() { video.toggleSound() }
}

/// A numbered dot on a slide (a note's place); the draft is a larger orange ring.
final class PinDot: UIView {
    let number: Int?

    init(number: Int?, draft: Bool) {
        self.number = number
        let side: CGFloat = draft ? 30 : 24
        super.init(frame: CGRect(x: 0, y: 0, width: side, height: side))
        backgroundColor = draft ? StudioTheme.accent.withAlphaComponent(0.9) : StudioTheme.accent
        layer.cornerRadius = side / 2
        layer.borderColor = UIColor.white.cgColor
        layer.borderWidth = 2
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.3
        layer.shadowRadius = 3
        layer.shadowOffset = .zero
        layer.shadowPath = UIBezierPath(ovalIn: bounds).cgPath
        let label = UILabel(frame: bounds)
        label.text = number.map(String.init) ?? "+"
        label.textAlignment = .center
        label.textColor = .white
        label.font = .systemFont(ofSize: draft ? 15 : 12, weight: .bold)
        addSubview(label)
        isAccessibilityElement = true
        accessibilityLabel = number.map { "Not \($0)" } ?? "Bıraktığın nokta"
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// A reel's video: downloaded whole once (one request; immutable, kept on disk), then played from
/// the file, looping, muted until tapped.
final class VideoSlideView: UIView {
    private var player: AVQueuePlayer?
    private var looper: AVPlayerLooper?
    private var assetId: EntityID?
    private var loadTask: Task<Void, Never>?
    private var wantsPlaying = false
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let soundBadge = UIImageView()
    private let failure = UILabel.studio("Video yüklenemedi", size: 13, weight: .medium, color: .white, lines: 2, style: .footnote)

    override class var layerClass: AnyClass { AVPlayerLayer.self }
    private var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        playerLayer.videoGravity = .resizeAspect
        isUserInteractionEnabled = false
        spinner.color = .white
        spinner.hidesWhenStopped = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        addSubview(spinner)
        soundBadge.translatesAutoresizingMaskIntoConstraints = false
        soundBadge.tintColor = .white
        soundBadge.image = UIImage(systemName: "speaker.slash.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        soundBadge.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        soundBadge.contentMode = .center
        soundBadge.layer.cornerRadius = 14
        soundBadge.isHidden = true
        addSubview(soundBadge)
        failure.isHidden = true
        failure.textAlignment = .center
        addSubview(failure)
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: centerYAnchor),
            soundBadge.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            soundBadge.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10),
            soundBadge.widthAnchor.constraint(equalToConstant: 28),
            soundBadge.heightAnchor.constraint(equalToConstant: 28),
            failure.centerXAnchor.constraint(equalTo: centerXAnchor),
            failure.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    var isMuted: Bool { player?.isMuted ?? true }

    func play(assetId: EntityID, backend: (any ClientBackend)?) {
        wantsPlaying = true
        if self.assetId == assetId, let player {
            player.play()
            return
        }
        reset()
        wantsPlaying = true
        self.assetId = assetId
        guard let backend else { return }
        spinner.startAnimating()
        loadTask = Task { [weak self] in
            let file = await backend.mediaFile(assetId: assetId)
            guard let self, !Task.isCancelled, self.assetId == assetId else { return }
            self.spinner.stopAnimating()
            guard let file else {
                self.failure.isHidden = false
                return
            }
            let item = AVPlayerItem(url: file)
            let player = AVQueuePlayer()
            player.isMuted = true
            self.looper = AVPlayerLooper(player: player, templateItem: item)
            self.player = player
            self.playerLayer.player = player
            self.soundBadge.isHidden = false
            if self.wantsPlaying { player.play() }
        }
    }

    func pause() {
        wantsPlaying = false
        player?.pause()
    }

    func toggleSound() {
        guard let player else { return }
        player.isMuted.toggle()
        soundBadge.image = UIImage(systemName: player.isMuted ? "speaker.slash.fill" : "speaker.wave.2.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        if !player.isMuted { try? AVAudioSession.sharedInstance().setCategory(.playback) }
        Haptics.tap()
    }

    func reset() {
        loadTask?.cancel()
        loadTask = nil
        player?.pause()
        looper = nil
        player = nil
        playerLayer.player = nil
        assetId = nil
        wantsPlaying = false
        spinner.stopAnimating()
        soundBadge.isHidden = true
        failure.isHidden = true
    }
}
