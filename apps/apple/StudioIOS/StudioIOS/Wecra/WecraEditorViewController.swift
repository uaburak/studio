import StudioKit
import UIKit
import WebKit

/// The post's Wecra canvas on the iPhone ("Tuvalde düzenle" in the post detail): Wecra's own canvas
/// in the page (WecraWeb/src/editor.tsx — tap to select, drag to move, the handles to scale, two
/// fingers to zoom and pan) with native chrome around it: Kapat · title and state · Kaydet on
/// top; Geri al, Yinele, Katmanlar, Metin, Biçim, Çoğalt, Sil and more below; the lock, draft and
/// "new version" notices over the canvas.
///
/// "Biçim" (built when it opens, for what is selected): a text's size, alignment and colour, a
/// layer's fill — the brand kit's colours — and a picture of the brand's media into the selected
/// layer or as a new layer on the slide. All of it through Wecra's own tools on the page (one undo
/// step each). "…" turns the safe-area bands on and off.
///
/// The rules are the Mac's (WecraPostSession on the page): edits are a draft on this phone until
/// "Kaydet" (or leaving with changes) makes a version; read only while the post is locked.
@MainActor
final class WecraEditorViewController: UIViewController {
    struct Target {
        var contentId: EntityID
        /// The version to open (nil: the current one).
        var version: Int?
        var title: String
        var status: ContentStatus
        /// Why the canvas is read only when it opens (CanvasEditLock), nil: editable.
        var lock: CanvasEditLock?
        /// Scheduled targets ("Instagram · 4 Aralık 10:00") said when the approval lock is lifted.
        var schedules: [String] = []
    }

    private let client: APIClient
    private let drafts: CanvasDraftStore
    private var target: Target
    /// A version was made (the post screen reloads).
    var onSaved: (() -> Void)?
    /// Opens the brand's media over `presenter`; `pick` gets the chosen picture's asset id (nil:
    /// no media picker here, the picture items are left out).
    var pickImage: ((_ presenter: UIViewController, _ pick: @escaping (EntityID) -> Void) -> Void)?

    private var host: WecraWebHost?
    private var state = CanvasEditorState()
    private var selection: [CanvasLayer] = []
    /// The brand kit's colours (`editor.kit`), read once the canvas is up.
    private var kitColors: [CanvasKitColor] = []
    private var lock: CanvasEditLock?
    private var closing = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    private let titleLabel = UILabel.studio("", size: 16, weight: .semibold, style: .headline)
    private let statusLabel = UILabel.studio("", size: 12, color: IOSTheme.textSecondary, style: .caption1)
    private let canvasContainer = UIView()
    private let notices = UIStackView.v([], spacing: 8)
    private let loading = UIActivityIndicatorView(style: .medium)
    private let loadingLabel = UILabel.studio("Tasarım açılıyor…", size: 14, color: IOSTheme.textSecondary, style: .subheadline)
    private let toolbar = UIToolbar()
    private var saveItem: UIBarButtonItem!
    private var undoItem: UIBarButtonItem!
    private var redoItem: UIBarButtonItem!
    private var textItem: UIBarButtonItem!
    private var formatItem: UIBarButtonItem!
    private var duplicateItem: UIBarButtonItem!
    private var deleteItem: UIBarButtonItem!
    private var layersItem: UIBarButtonItem!
    private var moreItem: UIBarButtonItem!
    private weak var layersSheet: WecraLayersViewController?

    init(client: APIClient, drafts: CanvasDraftStore, target: Target) {
        self.client = client
        self.drafts = drafts
        self.target = target
        self.lock = target.lock
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The editor in its navigation controller, ready to present.
    static func presented(client: APIClient, drafts: CanvasDraftStore, target: Target, onSaved: (() -> Void)?) -> UINavigationController {
        let editor = WecraEditorViewController(client: client, drafts: drafts, target: target)
        editor.onSaved = onSaved
        let nav = UINavigationController(rootViewController: editor)
        nav.modalPresentationStyle = .fullScreen
        return nav
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.groupedBackground
        navigationItem.largeTitleDisplayMode = .never

        titleLabel.text = target.title
        titleLabel.textAlignment = .center
        statusLabel.textAlignment = .center
        let titleStack = UIStackView.v([titleLabel, statusLabel], spacing: 1, alignment: .center)
        navigationItem.titleView = titleStack

        let close = UIBarButtonItem(title: "Kapat", primaryAction: UIAction { [weak self] _ in self?.close() })
        navigationItem.leftBarButtonItem = close
        saveItem = UIBarButtonItem(title: "Kaydet", primaryAction: UIAction { [weak self] _ in self?.save() })
        saveItem.style = .prominent
        navigationItem.rightBarButtonItem = saveItem

        canvasContainer.translatesAutoresizingMaskIntoConstraints = false
        canvasContainer.backgroundColor = IOSTheme.groupedBackground
        view.addSubview(canvasContainer)

        notices.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(notices)

        loading.translatesAutoresizingMaskIntoConstraints = false
        loadingLabel.translatesAutoresizingMaskIntoConstraints = false
        loading.startAnimating()
        view.addSubview(loading)
        view.addSubview(loadingLabel)

        buildToolbar()

        NSLayoutConstraint.activate([
            canvasContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            canvasContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            canvasContainer.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            canvasContainer.bottomAnchor.constraint(equalTo: toolbar.topAnchor),
            notices.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: IOSTheme.gutter),
            notices.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -IOSTheme.gutter),
            notices.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
            loading.centerXAnchor.constraint(equalTo: canvasContainer.centerXAnchor),
            loading.centerYAnchor.constraint(equalTo: canvasContainer.centerYAnchor, constant: -12),
            loadingLabel.centerXAnchor.constraint(equalTo: canvasContainer.centerXAnchor),
            loadingLabel.topAnchor.constraint(equalTo: loading.bottomAnchor, constant: 10),
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        // One Wecra engine at a time on the phone: the canvas worker pauses while the editor is open.
        PhoneCanvasWorker.shared.editorWillOpen()
        render()
        Task { await start() }
    }

    private func buildToolbar() {
        toolbar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(toolbar)
        NSLayoutConstraint.activate([
            toolbar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            toolbar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            toolbar.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
        ])
        func item(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> UIBarButtonItem {
            let item = UIBarButtonItem(image: UIImage(systemName: symbol), primaryAction: UIAction { _ in action() })
            item.accessibilityLabel = label
            return item
        }
        undoItem = item("arrow.uturn.backward", "Geri al") { [weak self] in self?.run("editor.undo") }
        redoItem = item("arrow.uturn.forward", "Yinele") { [weak self] in self?.run("editor.redo") }
        layersItem = item("square.3.layers.3d", "Katmanlar") { [weak self] in self?.showLayers() }
        textItem = item("character.cursor.ibeam", "Metni düzenle") { [weak self] in self?.editText() }
        // Built when it opens: for what is selected then (no menu rebuilt on every change).
        formatItem = UIBarButtonItem(image: UIImage(systemName: "paintbrush"), menu: UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] completion in completion(self?.formatElements() ?? []) },
        ]))
        formatItem.accessibilityLabel = "Biçim"
        duplicateItem = item("plus.square.on.square", "Çoğalt") { [weak self] in self?.command("DUPLICATE") }
        deleteItem = item("trash", "Sil") { [weak self] in self?.command("DELETE") }
        moreItem = UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"), menu: moreMenu())
        moreItem.accessibilityLabel = "Diğer"
        toolbar.items = [
            undoItem, redoItem, .flexibleSpace(), layersItem, textItem, formatItem, duplicateItem, deleteItem, .flexibleSpace(), moreItem,
        ]
    }

    private func moreMenu() -> UIMenu {
        UIMenu(children: [
            UIAction(title: "Sığdır", image: UIImage(systemName: "arrow.up.left.and.down.right.magnifyingglass")) { [weak self] _ in self?.command("ZOOM_TO_FIT") },
            UIAction(title: "Seçime yakınlaş", image: UIImage(systemName: "plus.magnifyingglass")) { [weak self] _ in self?.command("ZOOM_TO_SELECTION") },
            // Its tick follows the canvas (read when the menu opens).
            UIDeferredMenuElement.uncached { [weak self] completion in
                guard let self else { return completion([]) }
                let toggle = UIAction(title: "Güvenli alanlar", image: UIImage(systemName: "rectangle.dashed"),
                                      state: self.state.safeAreas ? .on : .off) { [weak self] _ in self?.toggleSafeAreas() }
                completion([toggle])
            },
            UIMenu(options: .displayInline, children: [
                UIAction(title: "Öne getir", image: UIImage(systemName: "square.2.layers.3d.top.filled")) { [weak self] _ in self?.command("BRING_FORWARD") },
                UIAction(title: "Arkaya gönder", image: UIImage(systemName: "square.2.layers.3d.bottom.filled")) { [weak self] _ in self?.command("SEND_BACKWARD") },
                UIAction(title: "Göster / gizle", image: UIImage(systemName: "eye")) { [weak self] _ in self?.command("TOGGLE_VISIBLE") },
            ]),
            UIMenu(options: .displayInline, children: [
                UIAction(title: "Kareleri PNG olarak paylaş", image: UIImage(systemName: "square.and.arrow.up")) { [weak self] _ in self?.shareSlides() },
            ]),
        ])
    }

    // MARK: Opening

    private func start() async {
        do {
            let host = try WecraWebHost(client: client)
            host.drafts = drafts
            host.onEvent = { [weak self] type, payload in self?.receive(type, payload) }
            self.host = host
            let web = host.webView
            web.translatesAutoresizingMaskIntoConstraints = false
            web.isOpaque = false
            canvasContainer.addSubview(web)
            NSLayoutConstraint.activate([
                web.leadingAnchor.constraint(equalTo: canvasContainer.leadingAnchor),
                web.trailingAnchor.constraint(equalTo: canvasContainer.trailingAnchor),
                web.topAnchor.constraint(equalTo: canvasContainer.topAnchor),
                web.bottomAnchor.constraint(equalTo: canvasContainer.bottomAnchor),
            ])
            try await host.load()
            var params: [String: Any] = ["contentId": target.contentId, "readOnly": lock != nil]
            if let version = target.version { params["version"] = version }
            let answer = try await host.call("editor.open", params)
            if let opened = CanvasEditorState(object: answer) { state = opened }
            render()
            // The kit's colours for Biçim (the document's brand styles are made by now).
            kitColors = CanvasKitColor.list(try? await host.call("editor.kit"))
        } catch {
            state.phase = "error"
            state.error = error.localizedDescription
            render()
        }
    }

    private func receive(_ type: String, _ payload: [String: Any]) {
        switch type {
        case "editor.state":
            if let next = CanvasEditorState(object: payload) { state = next }
        case "editor.changed":
            if let next = CanvasEditorState(object: payload["state"]) { state = next }
            layersSheet?.reload()
        case "editor.selection":
            selection = CanvasLayer.list(payload["nodes"])
            layersSheet?.selected = Set(selection.map(\.id))
        case "editor.saved":
            onSaved?()
        case "editor.report":
            if let message = payload["message"] as? String { Toast.show(message, in: view, isError: true) }
        case "terminated":
            state.phase = "error"
            state.error = "Wecra'nın sayfası kapandı (bellek). Değişikliklerin taslakta; tuvali yeniden aç."
        default:
            return
        }
        render()
    }

    // MARK: Rendering

    private func render() {
        statusLabel.text = state.statusLine()
        let ready = state.isReady
        loading.isHidden = ready || state.phase == "error"
        loadingLabel.isHidden = loading.isHidden
        if state.phase == "importing" { loadingLabel.text = "Kareler Wecra katmanlarına aktarılıyor…" }
        host?.webView.alpha = ready ? 1 : 0

        let editable = ready && !state.readOnly && !state.saving
        saveItem.isEnabled = editable && state.dirty
        undoItem.isEnabled = editable
        redoItem.isEnabled = editable
        let single = selection.count == 1 ? selection.first : nil
        textItem.isEnabled = editable && single?.isText == true
        // A picture can be added with nothing selected; formatting needs a layer.
        formatItem.isEnabled = editable && (!selection.isEmpty || pickImage != nil)
        duplicateItem.isEnabled = editable && !selection.isEmpty
        deleteItem.isEnabled = editable && !selection.isEmpty
        layersItem.isEnabled = ready
        moreItem.isEnabled = ready
        renderNotices()
    }

    private func renderNotices() {
        for view in notices.arrangedSubviews { view.removeFromSuperview() }
        if state.phase == "error", let error = state.error {
            notices.addArrangedSubview(notice(error, symbol: "exclamationmark.triangle.fill", tone: .error,
                                              actions: [("Kapat", { [weak self] in self?.dismissEditor() })]))
            return
        }
        guard state.isReady else { return }
        if let incoming = state.incoming {
            notices.addArrangedSubview(notice("Bu sırada v\(incoming.version) kaydedildi; değişikliklerin taslakta.",
                                              symbol: "arrow.triangle.2.circlepath", tone: .attention, actions: [
                ("Benimkini kaydet", { [weak self] in self?.resolveIncoming("mine") }),
                ("Yeni sürümü aç", { [weak self] in self?.resolveIncoming("theirs") }),
            ]))
        }
        if let draft = state.draft {
            if draft.kind == "restored" {
                notices.addArrangedSubview(notice("Kaydedilmemiş değişiklikler geri yüklendi (v\(draft.baseVersion)).",
                                                  symbol: "clock.arrow.circlepath", tone: .neutral, actions: [
                    ("Vazgeç", { [weak self] in self?.run("editor.discardDraft") }),
                    ("Tamam", { [weak self] in self?.run("editor.dismissDraftNotice") }),
                ]))
            } else {
                let why = draft.reason == "older" ? "v\(draft.baseVersion) üzerinde yapılmış" : "kilitli postta duruyor"
                var actions: [(String, () -> Void)] = [("Sil", { [weak self] in self?.confirmDeleteDraft() })]
                if draft.reason != "engine", lock == nil { actions.insert(("Taslağı aç", { [weak self] in self?.run("editor.openDraft") }), at: 0) }
                notices.addArrangedSubview(notice("Kaydedilmemiş bir taslak var (\(why)).", symbol: "doc.badge.clock",
                                                  tone: .attention, actions: actions))
            }
        }
        if let lock {
            var actions: [(String, () -> Void)] = []
            if lock.canUnlock { actions.append(("Düzenle", { [weak self] in self?.unlock() })) }
            notices.addArrangedSubview(notice(lock.message, symbol: "lock.fill", tone: .neutral, actions: actions))
        }
        let problems = [state.saveError, state.blocker ?? state.missingFontMessage].compactMap { $0 }
        if let first = problems.first {
            notices.addArrangedSubview(notice(first, symbol: "exclamationmark.circle.fill", tone: .error, actions: []))
        }
    }

    private enum Tone { case neutral, attention, error }

    private func notice(_ text: String, symbol: String, tone: Tone, actions: [(String, () -> Void)]) -> UIView {
        let card = IOSCardView(padding: 12, spacing: 8, background: IOSTheme.elevated)
        let color: UIColor = switch tone {
        case .neutral: IOSTheme.textSecondary
        case .attention: IOSTheme.accent
        case .error: .systemRed
        }
        let icon = UIImageView(image: UIImage(systemName: symbol))
        icon.tintColor = color
        icon.setContentHuggingPriority(.required, for: .horizontal)
        let label = UILabel.studio(text, size: 14, lines: 0, style: .subheadline)
        card.stack.addArrangedSubview(UIStackView.h([icon, label], spacing: 8, alignment: .top))
        if !actions.isEmpty {
            let buttons = actions.enumerated().map { index, action in
                UIButton.studioPill(title: action.0, kind: index == 0 ? .primary : .secondary) { action.1() }
            }
            card.stack.addArrangedSubview(UIStackView.h(buttons + [UIView.spacer()], spacing: 8))
        }
        return card
    }

    // MARK: Actions

    private func run(_ name: String, _ params: [String: Any] = [:]) {
        guard let host else { return }
        Task {
            do {
                let answer = try await host.call(name, params)
                if let next = CanvasEditorState(object: answer) { state = next }
                render()
            } catch {
                Toast.show(error.localizedDescription, in: view, isError: true)
            }
        }
    }

    private func command(_ name: String) {
        Haptics.tap()
        run("editor.command", ["name": name])
    }

    private func save() {
        guard let host, state.dirty, !state.saving else { return }
        Haptics.tap()
        state.saving = true
        render()
        Task {
            do {
                let answer = try await host.call("editor.save", [:])
                if let next = CanvasEditorState(object: answer) { state = next }
                if (answer as? [String: Any])?["ok"] as? Bool == true {
                    Haptics.success()
                    Toast.show(state.version.map { "v\($0) kaydedildi" } ?? "Kaydedildi", in: view)
                } else {
                    Haptics.warning()
                }
            } catch {
                state.saving = false
                Toast.show(error.localizedDescription, in: view, isError: true)
            }
            render()
        }
    }

    private func resolveIncoming(_ choice: String) {
        run("editor.resolveIncoming", ["choice": choice])
    }

    private func confirmDeleteDraft() {
        let alert = UIAlertController(title: "Taslak silinsin mi?", message: "Bu iPhone'daki kaydedilmemiş değişiklikler silinir; geri alınamaz.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: "Sil", style: .destructive) { [weak self] _ in self?.run("editor.deleteDraft") })
        present(alert, animated: true)
    }

    private func unlock() {
        guard let lock, lock.canUnlock else { return }
        let alert = UIAlertController(title: "Düzenlemeye açılsın mı?",
                                      message: CanvasEditLock.unlockWarning(status: target.status, schedules: target.schedules),
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: "Düzenle", style: .default) { [weak self] _ in
            guard let self else { return }
            self.lock = nil
            self.run("editor.setReadOnly", ["readOnly": false])
        })
        present(alert, animated: true)
    }

    // MARK: Biçim

    /// The Biçim menu for the selection now: a text's size, alignment and colour, a layer's fill
    /// (the kit's colours), and the brand's pictures.
    func formatElements() -> [UIMenuElement] {
        let layers = selection
        var sections: [UIMenuElement] = []
        if !layers.isEmpty, layers.allSatisfy(\.isText) {
            sections.append(UIMenu(options: .displayInline, children: [sizeMenu(layers), alignMenu(layers)]))
        }
        if !layers.isEmpty, layers.allSatisfy(\.takesFill) {
            let title = layers.allSatisfy(\.isText) ? "Yazı rengi" : (layers.allSatisfy(\.isSlide) ? "Arka plan rengi" : "Dolgu rengi")
            sections.append(UIMenu(options: .displayInline, children: [colorMenu(title, layers)]))
        }
        if pickImage != nil {
            var pictures: [UIMenuElement] = []
            if layers.count == 1, let layer = layers.first, layer.takesImage {
                pictures.append(UIAction(title: layer.hasImage == true ? "Görseli değiştir…" : "Görselle doldur…",
                                         image: UIImage(systemName: "photo")) { [weak self] _ in
                    self?.choosePicture(mode: "replace", for: layer.id)
                })
            }
            pictures.append(UIAction(title: "Görsel ekle…", image: UIImage(systemName: "photo.badge.plus")) { [weak self] _ in
                self?.choosePicture(mode: "add", for: layers.first?.id)
            })
            sections.append(UIMenu(title: "Markanın medyasından", options: .displayInline, children: pictures))
        }
        if sections.isEmpty {
            sections.append(UIAction(title: "Biçim için bir katman seç", attributes: .disabled) { _ in })
        }
        return sections
    }

    private func sizeMenu(_ layers: [CanvasLayer]) -> UIMenu {
        let current = CanvasFormat.sharedSize(layers)
        var children: [UIMenuElement] = []
        if let current {
            children.append(UIMenu(options: .displayInline, children: [
                UIAction(title: "Büyüt", image: UIImage(systemName: "plus")) { [weak self] _ in
                    self?.format(["fontSize": CanvasFormat.bigger(current)])
                },
                UIAction(title: "Küçült", image: UIImage(systemName: "minus")) { [weak self] _ in
                    self?.format(["fontSize": CanvasFormat.smaller(current)])
                },
            ]))
        }
        var sizes = CanvasFormat.sizes
        if let current, !sizes.contains(current) { sizes = (sizes + [current]).sorted() }
        children.append(UIMenu(options: .displayInline, children: sizes.map { size in
            UIAction(title: "\(CanvasFormat.sizeText(size)) px", state: size == current ? .on : .off) { [weak self] _ in
                self?.format(["fontSize": size])
            }
        }))
        children.append(UIAction(title: "Boyut gir…", image: UIImage(systemName: "textformat.size")) { [weak self] _ in
            self?.askSize(current)
        })
        let subtitle = current.map { "\(CanvasFormat.sizeText($0)) px" }
        return UIMenu(title: "Yazı boyutu", subtitle: subtitle, image: UIImage(systemName: "textformat.size"), children: children)
    }

    private func alignMenu(_ layers: [CanvasLayer]) -> UIMenu {
        let current = CanvasFormat.sharedAlign(layers)
        return UIMenu(title: "Hizalama", subtitle: current?.label, image: UIImage(systemName: (current ?? .left).symbol),
                      children: CanvasTextAlign.allCases.map { align in
            UIAction(title: align.label, image: UIImage(systemName: align.symbol), state: align == current ? .on : .off) { [weak self] _ in
                self?.format(["textAlign": align.rawValue])
            }
        })
    }

    private func colorMenu(_ title: String, _ layers: [CanvasLayer]) -> UIMenu {
        let current = CanvasFormat.sharedFill(layers)
        guard !kitColors.isEmpty else {
            return UIMenu(title: title, image: UIImage(systemName: "paintpalette"), children: [
                UIAction(title: "Markanın onaylı kitinde renk yok", attributes: .disabled) { _ in },
            ])
        }
        let picks = kitColors.map { color in
            let use = (color.use ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let subtitle = use.isEmpty ? color.hex : "\(color.hex) · \(use.count > 48 ? String(use.prefix(47)) + "…" : use)"
            let action = UIAction(title: color.token, subtitle: subtitle, image: Self.swatch(color.hex),
                                  state: current == color.hex.uppercased() ? .on : .off) { [weak self] _ in
                self?.format(["fill": ["hex": color.hex, "token": color.token]])
            }
            action.accessibilityLabel = "\(color.token), \(color.hex)"
            return action
        }
        let currentColor = kitColors.first { $0.hex.uppercased() == current }
        return UIMenu(title: title, subtitle: currentColor?.token ?? current, image: current.flatMap(Self.swatch) ?? UIImage(systemName: "paintpalette"),
                      children: picks)
    }

    /// A round swatch of `hex` for the menu (drawn in its own colour, not tinted).
    static func swatch(_ hex: String) -> UIImage? {
        guard let rgb = CanvasFormat.rgb(hex) else { return nil }
        let size = CGSize(width: 22, height: 22)
        let image = UIGraphicsImageRenderer(size: size).image { _ in
            let path = UIBezierPath(ovalIn: CGRect(origin: .zero, size: size).insetBy(dx: 1, dy: 1))
            UIColor(red: rgb.red, green: rgb.green, blue: rgb.blue, alpha: 1).setFill()
            path.fill()
            UIColor.separator.setStroke()
            path.lineWidth = 1
            path.stroke()
        }
        return image.withRenderingMode(.alwaysOriginal)
    }

    /// "Boyut gir…": a size in px for the selected texts.
    private func askSize(_ current: Double?) {
        let alert = UIAlertController(title: "Yazı boyutu", message: "Piksel (1–2000).", preferredStyle: .alert)
        alert.addTextField { field in
            field.keyboardType = .decimalPad
            field.text = current.map(CanvasFormat.sizeText)
            field.placeholder = "72"
            field.clearButtonMode = .whileEditing
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: "Uygula", style: .default) { [weak self, weak alert] _ in
            guard let self else { return }
            guard let size = CanvasFormat.parseSize(alert?.textFields?.first?.text ?? "") else {
                Toast.show("Boyut 1 ile 2000 piksel arasında olmalı.", in: self.view, isError: true)
                return
            }
            self.format(["fontSize": size])
        })
        present(alert, animated: true)
    }

    /// One Biçim change on the selection (`editor.style`: one undo step).
    func format(_ params: [String: Any]) {
        guard let host, state.isReady, !state.readOnly else { return }
        var params = params
        params["ids"] = selection.map(\.id)
        Haptics.selection()
        Task {
            do {
                let answer = try await host.call("editor.style", params)
                selection = CanvasLayer.list(answer)
                render()
            } catch {
                Haptics.error()
                Toast.show(error.localizedDescription, in: view, isError: true)
            }
        }
    }

    /// The brand's media, then the chosen picture on the canvas.
    private func choosePicture(mode: String, for id: String?) {
        guard let pickImage else { return }
        pickImage(self) { [weak self] assetId in self?.placePicture(assetId: assetId, mode: mode, for: id) }
    }

    /// `editor.placeImage`: `replace` fills the layer `id` with the picture, `add` puts it as a new
    /// layer on that layer's slide (else the one in view).
    func placePicture(assetId: EntityID, mode: String, for id: String?) {
        guard let host, state.isReady, !state.readOnly else { return }
        var params: [String: Any] = ["assetId": assetId, "mode": mode]
        if let id { params["id"] = id }
        Toast.show(mode == "replace" ? "Görsel yerleştiriliyor…" : "Görsel ekleniyor…", in: view)
        Task {
            do {
                let answer = try await host.call("editor.placeImage", params) as? [String: Any]
                selection = CanvasLayer.list(answer?["selection"])
                Haptics.success()
                render()
            } catch {
                Haptics.error()
                Toast.show(error.localizedDescription, in: view, isError: true)
            }
        }
    }

    /// "Güvenli alanlar" in "…": the bands over the slides on or off (a view aid; never saved).
    private func toggleSafeAreas() {
        guard let host, state.isReady else { return }
        Haptics.selection()
        Task {
            if let answer = try? await host.call("editor.safeAreas", ["on": !state.safeAreas]) as? [String: Any],
               let on = answer["on"] as? Bool {
                state.safeAreas = on
            }
        }
    }

    /// Tests: the selection the chrome works on, the kit's colours it offers.
    var currentSelection: [CanvasLayer] { selection }
    var offeredKitColors: [CanvasKitColor] { kitColors }

    private func editText() {
        guard let layer = selection.first, layer.isText else { return }
        let sheet = WecraTextEditorViewController(text: layer.characters ?? "") { [weak self] text in
            self?.run("editor.setText", ["id": layer.id, "characters": text])
        }
        present(UINavigationController(rootViewController: sheet), animated: true)
    }

    private func showLayers() {
        guard let host else { return }
        let sheet = WecraLayersViewController(host: host)
        sheet.selected = Set(selection.map(\.id))
        sheet.editable = state.isReady && !state.readOnly
        layersSheet = sheet
        let nav = UINavigationController(rootViewController: sheet)
        if let presentation = nav.sheetPresentationController {
            presentation.detents = [.medium(), .large()]
            presentation.prefersGrabberVisible = true
            presentation.largestUndimmedDetentIdentifier = .medium
        }
        present(nav, animated: true)
    }

    private func shareSlides() {
        guard let host else { return }
        Task {
            do {
                let answer = try await host.call("editor.exportSlides")
                let slides = ((answer as? [[String: Any]]) ?? []).map {
                    (name: $0["name"] as? String ?? "kare", png: $0["png"] as? String ?? "")
                }
                // Megabytes of PNG: decoded and written off the main thread.
                let images = await Task.detached(priority: .userInitiated) {
                    slides.compactMap { slide -> URL? in
                        guard let png = Data(base64Encoded: slide.png) else { return nil }
                        let url = FileManager.default.temporaryDirectory.appending(path: "\(slide.name).png")
                        try? png.write(to: url, options: .atomic)
                        return url
                    }
                }.value
                guard !images.isEmpty else { return }
                let share = UIActivityViewController(activityItems: images, applicationActivities: nil)
                share.popoverPresentationController?.barButtonItem = moreItem
                present(share, animated: true)
            } catch {
                Toast.show(error.localizedDescription, in: view, isError: true)
            }
        }
    }

    /// Leaving the canvas: as on the Mac, unsaved edits become a version — or stay a draft and the
    /// user is told why.
    private func close() {
        guard !closing else { return }
        guard let host, state.isReady else { return dismissEditor() }
        closing = true
        state.saving = state.dirty
        render()
        Task { [weak self] in
            let answer = try? await host.call("editor.close", ["save": true])
            guard let self else { return }
            let result = answer as? [String: Any]
            let dirtyLeft = (result?["saved"] as? Bool) == false
            guard dirtyLeft else { return self.dismissEditor() }
            let reason = (result?["saveError"] as? String) ?? (result?["blocker"] as? String) ?? "Sürüm kaydedilemedi."
            let alert = UIAlertController(title: "Sürüm kaydedilmedi", message: "\(reason) Değişikliklerin bu iPhone'da taslak olarak duruyor; tuvali açınca geri gelir.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Tamam", style: .default) { [weak self] _ in self?.dismissEditor() })
            self.present(alert, animated: true)
        }
    }

    private func dismissEditor() {
        host?.tearDown()
        host = nil
        (navigationController ?? self).dismiss(animated: true)
        PhoneCanvasWorker.shared.editorDidClose()
    }

    /// The app leaves the foreground: the canvas is written to its draft now (the system may end
    /// the app later), with a little background time for it.
    @objc private func willResignActive() {
        guard let host, state.isReady, state.dirty else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Wecra taslağı") { [weak self] in
            guard let self else { return }
            UIApplication.shared.endBackgroundTask(self.backgroundTask)
            self.backgroundTask = .invalid
        }
        Task {
            _ = try? await host.call("editor.flushDraft")
            if backgroundTask != .invalid {
                UIApplication.shared.endBackgroundTask(backgroundTask)
                backgroundTask = .invalid
            }
        }
    }

    /// Tests: the page host.
    var pageHost: WecraWebHost? { host }
    var currentState: CanvasEditorState { state }
}

/// "Metni düzenle": the selected text's characters in a sheet (iOS's own keyboard, dictation and
/// autocorrect); "Bitti" writes them as one undo step (Wecra's `update_nodes`).
final class WecraTextEditorViewController: UIViewController {
    private let textView = UITextView()
    private let initial: String
    private let done: (String) -> Void

    init(text: String, done: @escaping (String) -> Void) {
        initial = text
        self.done = done
        super.init(nibName: nil, bundle: nil)
        title = "Metni düzenle"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.canvas
        textView.text = initial
        textView.font = IOSTheme.font(17)
        textView.backgroundColor = .clear
        textView.translatesAutoresizingMaskIntoConstraints = false
        textView.textContainerInset = UIEdgeInsets(top: 12, left: IOSTheme.gutter - 4, bottom: 12, right: IOSTheme.gutter - 4)
        view.addSubview(textView)
        NSLayoutConstraint.activate([
            textView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            textView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            textView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            textView.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Vazgeç", primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        let doneItem = UIBarButtonItem(title: "Bitti", primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            let text = self.textView.text ?? ""
            self.dismiss(animated: true)
            if text != self.initial { self.done(text) }
        })
        doneItem.style = .prominent
        navigationItem.rightBarButtonItem = doneItem
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        textView.becomeFirstResponder()
    }
}

/// "Katmanlar": the slides and their layers as Wecra's Layers lists them (top of the stack first);
/// tap selects and zooms to it, swipe hides / shows or deletes.
final class WecraLayersViewController: UITableViewController {
    private let host: WecraWebHost
    private var layers: [CanvasLayer] = []
    var editable = true
    var selected: Set<String> = [] {
        didSet { if isViewLoaded { tableView.reloadData() } }
    }

    init(host: WecraWebHost) {
        self.host = host
        super.init(style: .plain)
        title = "Katmanlar"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "layer")
        tableView.rowHeight = 44
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Bitti", primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        reload()
    }

    func reload() {
        Task {
            layers = CanvasLayer.list(try? await host.call("editor.layers"))
            tableView.reloadData()
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { layers.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "layer", for: indexPath)
        let layer = layers[indexPath.row]
        var content = cell.defaultContentConfiguration()
        content.image = UIImage(systemName: layer.symbol)
        content.imageProperties.tintColor = layer.visible ? IOSTheme.textPrimary : IOSTheme.textTertiary
        content.text = layer.name.isEmpty ? (layer.characters ?? layer.type) : layer.name
        content.textProperties.font = IOSTheme.font(15, layer.isSlide ? .semibold : .regular)
        content.textProperties.color = layer.visible ? IOSTheme.textPrimary : IOSTheme.textTertiary
        content.textProperties.numberOfLines = 1
        cell.contentConfiguration = content
        cell.indentationLevel = layer.depth ?? 0
        cell.indentationWidth = 16
        cell.accessoryView = layer.visible ? nil : UIImageView(image: UIImage(systemName: "eye.slash"))
        cell.backgroundColor = selected.contains(layer.id) ? IOSTheme.fill : .clear
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let layer = layers[indexPath.row]
        Haptics.selection()
        Task { _ = try? await host.call("editor.select", ["ids": [layer.id]]) }
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard editable else { return nil }
        let layer = layers[indexPath.row]
        let visibility = UIContextualAction(style: .normal, title: layer.visible ? "Gizle" : "Göster") { [weak self] _, _, finish in
            guard let self else { return finish(false) }
            Task {
                _ = try? await self.host.call("editor.select", ["ids": [layer.id], "zoom": false])
                _ = try? await self.host.call("editor.command", ["name": "TOGGLE_VISIBLE"])
                self.reload()
                finish(true)
            }
        }
        let delete = UIContextualAction(style: .destructive, title: "Sil") { [weak self] _, _, finish in
            guard let self else { return finish(false) }
            Task {
                _ = try? await self.host.call("editor.select", ["ids": [layer.id], "zoom": false])
                _ = try? await self.host.call("editor.command", ["name": "DELETE"])
                self.reload()
                finish(true)
            }
        }
        return UISwipeActionsConfiguration(actions: [delete, visibility])
    }
}
