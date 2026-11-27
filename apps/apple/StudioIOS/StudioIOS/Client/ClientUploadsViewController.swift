import PhotosUI
import StudioKit
import StudioUI
import UIKit
import UniformTypeIdentifiers

/// "Malzeme gönder": photos, videos and files the customer sends the agency for the brand (with a
/// note), and the list of what the brand's customers sent so far.
final class ClientUploadsViewController: UIViewController, UICollectionViewDelegate, PHPickerViewControllerDelegate, UIDocumentPickerDelegate {
    let app: IOSClientModel
    private(set) var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, EntityID>!
    private(set) var uploads: [ClientUpload] = []
    private let emptyView = EmptyStateView()
    private let progressBar = UIProgressView(progressViewStyle: .default)
    private let progressLabel = UILabel.studio("", size: 13, weight: .medium, color: StudioTheme.textSecondary, style: .footnote)
    private lazy var progressBox = UIStackView.v([progressLabel, progressBar], spacing: 6)
    private let progressCard = UIView()
    private var inFlight: Set<String> = []
    private var isUploading = false {
        didSet { progressCard.isHidden = !isUploading }
    }

    init(app: IOSClientModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
        title = "Malzeme gönder"
        hidesBottomBarWhenPushed = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.largeTitleDisplayMode = .never
        let add = UIBarButtonItem(image: UIImage(systemName: "plus"), menu: UIMenu(children: [
            UIAction(title: "Fotoğraf ya da video", image: UIImage(systemName: "photo.on.rectangle")) { [weak self] _ in self?.pickPhotos() },
            UIAction(title: "Dosyalar", image: UIImage(systemName: "folder")) { [weak self] _ in self?.pickFiles() },
        ]))
        add.accessibilityLabel = "Dosya ekle"
        navigationItem.rightBarButtonItem = add

        var config = UICollectionLayoutListConfiguration(appearance: .insetGrouped)
        config.backgroundColor = StudioTheme.groupedBackground
        config.headerMode = .supplementary
        collectionView = UICollectionView(frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: config))
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.delegate = self
        view.addSubview(collectionView)
        collectionView.pin(to: view)
        let cell = UICollectionView.CellRegistration<UICollectionViewListCell, EntityID> { [weak self] cell, _, id in
            guard let self, let upload = self.uploads.first(where: { $0.id == id }) else { return }
            cell.contentConfiguration = UploadRowConfiguration(upload: upload, images: self.app.images)
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, id in
            collectionView.dequeueConfiguredReusableCell(using: cell, for: indexPath, item: id)
        }
        let header = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(elementKind: UICollectionView.elementKindSectionHeader) { [weak self] cell, _, _ in
            var content = UIListContentConfiguration.header()
            content.text = "\(self?.app.currentBrand?.name ?? "Marka") için gönderilenler"
            cell.contentConfiguration = content
        }
        dataSource.supplementaryViewProvider = { collectionView, _, indexPath in
            collectionView.dequeueConfiguredReusableSupplementary(using: header, for: indexPath)
        }
        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.load(force: true)
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        collectionView.refreshControl = refresh

        progressBar.progressTintColor = StudioTheme.accent
        progressBox.translatesAutoresizingMaskIntoConstraints = false
        progressCard.translatesAutoresizingMaskIntoConstraints = false
        progressCard.backgroundColor = StudioTheme.elevated
        progressCard.layer.cornerRadius = 18
        progressCard.layer.cornerCurve = .continuous
        progressCard.layer.shadowColor = UIColor.black.cgColor
        progressCard.layer.shadowOpacity = 0.12
        progressCard.layer.shadowRadius = 12
        progressCard.addSubview(progressBox)
        progressBox.pin(to: progressCard, insets: UIEdgeInsets(top: 12, left: 14, bottom: 12, right: 14))
        view.addSubview(progressCard)
        emptyView.translatesAutoresizingMaskIntoConstraints = false
        emptyView.isHidden = true
        view.addSubview(emptyView)
        NSLayoutConstraint.activate([
            progressCard.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: StudioTheme.gutter),
            progressCard.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -StudioTheme.gutter),
            progressCard.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -12),
            emptyView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            emptyView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            emptyView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            emptyView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
        ])
        progressCard.isHidden = true
        Task { await load(force: false) }
    }

    func load(force: Bool) async {
        let backend = app.backend
        guard let brandId = app.currentBrand?.id else { return }
        if uploads.isEmpty, let cached = await backend.cachedUploads(brandId: brandId) { show(cached) }
        let key = "uploads-\(brandId)"
        guard force || !app.isFresh(key), !inFlight.contains(key) else { return }
        inFlight.insert(key)
        defer { inFlight.remove(key) }
        do {
            show(try await backend.uploads(brandId: brandId))
            app.markFetched(key)
        } catch {
            if uploads.isEmpty {
                emptyView.isHidden = false
                emptyView.configure(icon: "wifi.slash", title: "Liste okunamadı", message: ClientErrors.describe(error))
            }
        }
    }

    private func show(_ list: [ClientUpload]) {
        uploads = list
        var snapshot = NSDiffableDataSourceSnapshot<Int, EntityID>()
        snapshot.appendSections([0])
        snapshot.appendItems(list.map(\.id))
        snapshot.reconfigureItems(list.map(\.id))
        dataSource.apply(snapshot, animatingDifferences: view.window != nil)
        emptyView.isHidden = !list.isEmpty
        if list.isEmpty {
            emptyView.configure(icon: "tray.and.arrow.up", title: "Ajansına malzeme gönder",
                                message: "Ürün fotoğrafları, videolar, logolar ya da brief: sağ üstteki + ile seç, istersen not ekle.",
                                actions: [UIButton.studioPill(title: "Fotoğraf seç", kind: .primary, image: "photo") { [weak self] in self?.pickPhotos() }])
        }
    }

    func collectionView(_ collectionView: UICollectionView, shouldSelectItemAt indexPath: IndexPath) -> Bool { false }

    // MARK: Picking

    private func pickPhotos() {
        guard !isUploading else { return }
        var config = PHPickerConfiguration(photoLibrary: .shared())
        config.selectionLimit = 10
        config.filter = .any(of: [.images, .videos])
        config.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        present(picker, animated: true)
    }

    private func pickFiles() {
        guard !isUploading else { return }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.image, .movie, .pdf, .audio], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard !results.isEmpty else { return }
        Task {
            var files: [UploadFile] = []
            var failed = 0
            for result in results {
                if let file = await Self.file(from: result.itemProvider) { files.append(file) } else { failed += 1 }
            }
            if failed > 0 { Toast.show("\(failed) öğe okunamadı", in: view, isError: true) }
            askNote(for: files)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let files = urls.compactMap { url -> UploadFile? in
            let type = UTType(filenameExtension: url.pathExtension)
            let mime = type?.preferredMIMEType ?? "application/octet-stream"
            return UploadFile(filename: url.lastPathComponent, mimeType: mime, fileURL: url)
        }
        askNote(for: files)
    }

    /// A picked photo becomes a JPEG / PNG (downscaled like the owner app's uploads); a video is
    /// copied to a temporary file and sent from disk.
    static func file(from provider: NSItemProvider) async -> UploadFile? {
        if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
            return await withCheckedContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: UTType.movie.identifier) { url, _ in
                    guard let url else { return continuation.resume(returning: nil) }
                    let target = FileManager.default.temporaryDirectory.appendingPathComponent("client-\(UUID().uuidString).\(url.pathExtension.isEmpty ? "mov" : url.pathExtension)")
                    guard (try? FileManager.default.copyItem(at: url, to: target)) != nil else { return continuation.resume(returning: nil) }
                    let mime = UTType(filenameExtension: target.pathExtension)?.preferredMIMEType ?? "video/quicktime"
                    continuation.resume(returning: UploadFile(filename: url.lastPathComponent, mimeType: mime, fileURL: target))
                }
            }
        }
        guard provider.canLoadObject(ofClass: UIImage.self) else { return nil }
        let name = provider.suggestedName ?? "fotograf"
        let image: UIImage? = await withCheckedContinuation { continuation in
            provider.loadObject(ofClass: UIImage.self) { object, _ in
                continuation.resume(returning: object as? UIImage)
            }
        }
        guard let image else { return nil }
        return try? StudioImageImport.from(image: image, filename: name).file
    }

    /// Too large for the server: said before sending (images 20 MB, video / audio / PDF 50 MB).
    static func sizeProblem(_ file: UploadFile) -> String? {
        let limit = file.mimeType.hasPrefix("image/") ? AssetMimeRules.imageMaxBytes : AssetMimeRules.videoMaxBytes
        guard file.byteCount > limit else { return nil }
        return "“\(file.filename)” \(ClientFormat.bytes(file.byteCount)); en çok \(ClientFormat.bytes(limit)) gönderilebilir."
    }

    private func askNote(for files: [UploadFile]) {
        guard !files.isEmpty else { return }
        let problems = files.compactMap(Self.sizeProblem)
        let sendable = files.filter { Self.sizeProblem($0) == nil }
        if !problems.isEmpty { presentError(problems.joined(separator: "\n"), title: "Dosya çok büyük") }
        guard !sendable.isEmpty else { return }
        let alert = UIAlertController(
            title: sendable.count == 1 ? "1 dosya gönderilecek" : "\(sendable.count) dosya gönderilecek",
            message: "Ajansına bir not eklemek ister misin? (ör. “Yeni ürünün fotoğrafları”)", preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Not (isteğe bağlı)"
            field.autocapitalizationType = .sentences
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: "Gönder", style: .default) { [weak self, weak alert] _ in
            self?.send(sendable, note: alert?.textFields?.first?.text ?? "")
        })
        if presentedViewController == nil { present(alert, animated: true) } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.present(alert, animated: true) }
        }
    }

    private func send(_ files: [UploadFile], note: String) {
        let backend = app.backend
        guard let brandId = app.currentBrand?.id else { return }
        isUploading = true
        Task {
            var sent = 0
            for (index, file) in files.enumerated() {
                progressLabel.text = files.count > 1 ? "\(index + 1)/\(files.count) gönderiliyor…" : "Gönderiliyor…"
                progressBar.progress = 0
                do {
                    let bar = progressBar
                    let upload = try await backend.upload(file, brandId: brandId, note: note) { fraction in
                        Task { @MainActor in bar.setProgress(Float(fraction), animated: true) }
                    }
                    sent += 1
                    show([upload] + uploads.filter { $0.id != upload.id })
                } catch {
                    presentError(ClientErrors.describe(error), title: "“\(file.filename)” gönderilemedi")
                    break
                }
                if let url = file.fileURL, url.path.hasPrefix(FileManager.default.temporaryDirectory.path) { try? FileManager.default.removeItem(at: url) }
            }
            isUploading = false
            if sent > 0 {
                Haptics.success()
                Toast.show(sent == 1 ? "Ajansına gönderildi" : "\(sent) dosya ajansına gönderildi", in: view)
            }
        }
    }
}

/// An upload row: a thumbnail (pictures) or an icon, the file's name, the note, who and when.
struct UploadRowConfiguration: UIContentConfiguration {
    var upload: ClientUpload
    weak var images: StudioImageStore?

    func makeContentView() -> any UIView & UIContentView { UploadRowView(configuration: self) }
    func updated(for state: any UIConfigurationState) -> UploadRowConfiguration { self }
}

final class UploadRowView: UIView, UIContentView {
    private let thumb = StudioAssetImageView(store: nil, cornerRadius: 10, contentMode: .scaleAspectFill, displayWidth: 52)
    private let icon = UIImageView()
    private let name = UILabel.studio("", size: 15, weight: .medium, lines: 1, style: .subheadline)
    private let noteLabel = UILabel.studio("", size: 13, color: StudioTheme.textSecondary, lines: 2, style: .footnote)
    private let meta = UILabel.studio("", size: 12, color: StudioTheme.textTertiary, style: .caption1)

    var configuration: any UIContentConfiguration { didSet { apply() } }

    init(configuration: UploadRowConfiguration) {
        self.configuration = configuration
        super.init(frame: .zero)
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.contentMode = .center
        icon.tintColor = StudioTheme.textSecondary
        icon.backgroundColor = StudioTheme.fill
        icon.layer.cornerRadius = 10
        let slot = UIView()
        slot.translatesAutoresizingMaskIntoConstraints = false
        slot.addSubview(icon)
        slot.addSubview(thumb)
        icon.pin(to: slot)
        thumb.pin(to: slot)
        let text = UIStackView.v([name, noteLabel, meta], spacing: 2)
        let row = UIStackView.h([slot, text], spacing: 12)
        addSubview(row)
        row.pin(to: self, insets: UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 12))
        NSLayoutConstraint.activate([slot.widthAnchor.constraint(equalToConstant: 52), slot.heightAnchor.constraint(equalToConstant: 52)])
        apply()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func apply() {
        guard let config = configuration as? UploadRowConfiguration else { return }
        let upload = config.upload
        let isPicture = upload.kind == .image && AssetThumbnail.resizableMimeTypes.contains(upload.mimeType)
        thumb.store = config.images
        thumb.assetId = isPicture ? upload.id : nil
        thumb.isHidden = !isPicture
        let symbol = switch upload.kind {
        case .video: "video"
        case .audio: "waveform"
        case .document: "doc.text"
        default: "photo"
        }
        icon.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium))
        name.text = upload.originalFilename ?? "Dosya"
        noteLabel.text = upload.note
        noteLabel.isHidden = upload.note.isEmpty
        meta.text = "\(upload.mine ? "Sen" : "Ekip arkadaşın") · \(ClientFormat.relative(upload.createdAt)) · \(ClientFormat.bytes(upload.bytes))"
        isAccessibilityElement = true
        accessibilityLabel = "\(name.text ?? ""), \(upload.note), \(meta.text ?? "")"
    }
}
