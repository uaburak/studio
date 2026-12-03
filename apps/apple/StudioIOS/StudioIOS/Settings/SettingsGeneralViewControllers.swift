import StudioKit
import UIKit
import UserNotifications

/// Ayarlar → Görünüm: this iPhone's theme and greeting name, the Mac's theme and sidebar name.
final class SettingsAppearanceViewController: SettingsTableViewController {
    init(app: IOSAppModel) {
        super.init(app: app, title: "Görünüm")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async { await store.loadHost() }

    override func buildSections() -> [SettingsSection] {
        let settings = app.settings
        let typedName = settings.ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
        let accountName = app.presence?.claude?.greetingName
        let nameValue: String = if !typedName.isEmpty {
            typedName
        } else if let accountName {
            "Claude hesabından: \(accountName)"
        } else if let guess = settings.greetingName {
            "Mac'in adından: \(guess)"
        } else {
            "Ayarlanmadı"
        }
        var sections = [
            SettingsSection("Bu iPhone", footer: "Ad, ana ekrandaki selamlamada kullanılır. Boş bırakırsan Mac'teki Claude hesabındaki adın kullanılır.", rows: [
                .menu("Tema", value: settings.appearance.label, icon: "circle.lefthalf.filled", Self.choiceMenu(IOSAppearancePreference.allCases.map { ($0, $0.label) }, selected: settings.appearance) { [weak self] value in
                    self?.app.settings.appearance = value
                }),
                .navigate("Adın", value: nameValue, icon: "person.crop.circle") { [weak self] in
                    guard let self else { return }
                    self.prompt("Adın", message: "Ana ekrandaki selamlamada kullanılır.", text: self.app.settings.ownerName, placeholder: self.app.greetingName ?? "Adın") { name in
                        self.app.settings.ownerName = name.trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                },
            ]),
        ]
        let values = store.hostValues
        let canChange = store.canChange && values != nil
        sections.append(SettingsSection("Mac", footer: store.hostError ?? "Mac'teki Studio'nun teması ve kenar çubuğundaki adın. Sistem, macOS ayarını izler.", rows: [
            .menu("Tema", value: values?.appearance.label ?? "—", icon: "laptopcomputer", enabled: canChange, Self.choiceMenu(HostAppearance.knownCases.map { ($0, $0.label) }, selected: values?.appearance) { [weak self] value in
                self?.run { try await self?.store.changeHost(values: HostSettingsPatch(appearance: value)) }
            }),
            .navigate("Adın", value: values.map { $0.ownerName.isEmpty ? "Claude hesabından" : $0.ownerName } ?? "—", icon: "person.text.rectangle", enabled: canChange) { [weak self] in
                guard let self else { return }
                self.prompt("Mac'teki adın", message: "Kenar çubuğunda görünür. Boş bırakırsan Claude hesabındaki adın kullanılır.", text: values?.ownerName, placeholder: "Adın") { name in
                    self.run { try await self.store.changeHost(values: HostSettingsPatch(ownerName: name.trimmingCharacters(in: .whitespacesAndNewlines))) }
                }
            },
        ]))
        return sections
    }
}

/// Ayarlar → Bildirimler: this iPhone's permission and categories, the Mac's macOS notifications.
final class SettingsNotificationsViewController: SettingsTableViewController {
    init(app: IOSAppModel) {
        super.init(app: app, title: "Bildirimler")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async {
        async let auth: Void = app.notifier.refreshAuthorization()
        async let host: Void = store.loadHost()
        _ = await (auth, host)
    }

    private static func icon(_ category: ActivityNotice.Category) -> String {
        switch category {
        case .waiting: "hand.raised"
        case .production: "square.grid.2x2"
        case .publishing: "paperplane"
        case .replies: "bubble.left"
        }
    }

    override func buildSections() -> [SettingsSection] {
        var phone: [SettingsRow] = []
        let notifier = app.notifier
        let allowed: Bool
        switch notifier.authorization {
        case .denied:
            allowed = false
            phone.append(.navigate("Bildirimler kapalı", detail: "iOS Ayarlar → Studio → Bildirimler'den aç", icon: "bell.slash", tint: IOSTheme.accent) {
                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
            })
        case .notDetermined:
            allowed = false
            phone.append(.action("Bildirimlere izin ver", detail: "Post hazır olunca ve onayın beklenince haber ver", icon: "bell.badge") {
                Task { await notifier.requestAuthorization() }
            })
        default:
            allowed = true
        }
        for category in ActivityNotice.Category.allCases {
            phone.append(.toggle(category.label, icon: Self.icon(category), isOn: app.settings.isNoticeEnabled(category), enabled: allowed) { [weak self] on in
                self?.app.settings.setNotice(category, enabled: on)
            })
        }
        let values = store.hostValues
        return [
            SettingsSection("Bu iPhone", footer: "Uygulama açıkken ve kısa süre arka plandayken anında; kapalıyken iOS'un izin verdiği aralıklarla gelir.", rows: phone),
            SettingsSection("Mac", footer: store.hostError ?? "Yayınlandı / yayınlanamadı, uzun süren işler ve süresi dolmak üzere olan hesaplar.", rows: [
                .toggle("macOS bildirimleri", icon: "laptopcomputer", isOn: values?.notificationsEnabled ?? false, enabled: store.canChange && values != nil) { [weak self] on in
                    self?.run { try await self?.store.changeHost(values: HostSettingsPatch(notificationsEnabled: on)) }
                },
            ]),
        ]
    }
}

/// Ayarlar → Hakkında: this app's version, the Mac app's version and how it updates.
final class SettingsAboutViewController: SettingsTableViewController {
    init(app: IOSAppModel) {
        super.init(app: app, title: "Hakkında")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async { await store.loadHost() }

    override func buildSections() -> [SettingsSection] {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        var sections = [SettingsSection("Bu iPhone", rows: [.info("Studio", value: "\(version) (\(build))", icon: "iphone")])]
        // Wecra on the phone (apps/apple/README.md "Wecra iPhone'da"): the canvas and, while the
        // Mac is off, the canvas jobs.
        if WecraWebHost.isAvailable, !app.surface.isClient {
            let worker = PhoneCanvasWorker.shared
            let status: String = switch worker.state {
            case .connected: "Hub'a bağlı; Mac yokken tuval işlerini bu iPhone yapar."
            case .connecting, .waiting: "Hub'a bağlanıyor…"
            case .stopped: worker.isEnabled ? "Uygulama öndeyken ve bulutta oturum açıkken çalışır." : "Kapalı."
            }
            sections.append(SettingsSection("Wecra", footer: "Mac bağlıyken tuval işleri her zaman Mac'te kalır. Uygulama arka plana geçince süren iş birkaç saniye içinde bitmezse buluta geri bırakılır ve yeniden sıraya girer. \(status)", rows: [
                .info("Motor", value: WecraWebHost.builtVersion.map { "Wecra \($0)" } ?? "Wecra", icon: "square.on.square.intersection.dashed"),
                .toggle("Mac kapalıyken tuval işleri bu iPhone'da", isOn: worker.isEnabled, enabled: app.isCloud) { on in
                    PhoneCanvasWorker.shared.isEnabled = on
                },
            ]))
        }
        if let info = store.host?.state?.info {
            sections.append(SettingsSection("Mac", footer: info.updatesNote.isEmpty ? nil : info.updatesNote, rows: [
                .info("Studio", value: info.appVersion, icon: "laptopcomputer"),
                .info("Kurulum", value: info.mode == "dev" ? "Geliştirme kopyası" : "Studio.app"),
                .info("Mac", value: info.macName),
            ]))
        } else if let error = store.hostError {
            sections.append(SettingsSection("Mac", footer: error, rows: []))
        }
        return sections
    }
}

/// Depolama: what this iPhone keeps (pictures, videos, lists), its size limit and "Önbelleği
/// temizle". Kept copies save requests: a picture seen once is not downloaded again.
final class SettingsStorageViewController: SettingsTableViewController {
    static let limits: [(Int, String)] = [
        (256 * 1024 * 1024, "256 MB"), (512 * 1024 * 1024, "512 MB"),
        (1024 * 1024 * 1024, "1 GB"), (2 * 1024 * 1024 * 1024, "2 GB"),
    ]

    init(app: IOSAppModel) {
        super.init(app: app, title: "Depolama")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async { await app.refreshCacheSizes() }

    static func format(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }

    override func buildSections() -> [SettingsSection] {
        let sizes = app.cacheSizes
        let limit = app.settings.mediaCacheLimit
        let limitLabel = Self.limits.first { $0.0 == limit }?.1 ?? Self.format(limit)
        return [
            SettingsSection("Bu iPhone'da", footer: "Görseller ve videolar bir kez iner; sonraki bakışlarda telefondan gelir. Listeler de saklanır: uygulama açılınca önce bunlar görünür, sonra yalnızca değişenler sunucudan alınır.", rows: [
                .info("Görseller ve videolar", value: sizes.map { Self.format($0.media) } ?? "—", icon: "photo.on.rectangle"),
                .info("Postlar ve listeler", value: sizes.map { Self.format($0.data) } ?? "—", icon: "list.bullet.rectangle"),
                .menu("En çok", value: limitLabel, icon: "externaldrive", Self.choiceMenu(Self.limits, selected: limit) { [weak self] value in
                    guard let self else { return }
                    Task { await self.app.setMediaCacheLimit(value) }
                }),
            ]),
            SettingsSection(footer: "Silinenler gerektiğinde yeniden iner. Çıkış yapınca bu iPhone'daki kopyalar kendiliğinden silinir.", rows: [
                .action("Önbelleği temizle", icon: "trash", destructive: true) { [weak self] in
                    guard let self else { return }
                    self.confirm("Önbellek temizlensin mi?", message: "Görseller, videolar ve saklanan listeler bu iPhone'dan silinir.", action: "Temizle") {
                        Task { await self.app.clearCaches() }
                    }
                },
            ]),
        ]
    }
}
