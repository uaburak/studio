import StudioKit
import UIKit

/// What the cloud calendar screen shows (kept apart from the view for tests).
@MainActor
@Observable
final class CloudScheduleModel {
    enum Phase: Equatable {
        case loading
        case loaded
        case failed(String)
    }

    private unowned let app: IOSAppModel
    private(set) var rows: [CloudScheduleRow] = []
    private(set) var phase: Phase = .loading
    /// Rows being changed (their buttons wait).
    private(set) var busy: Set<EntityID> = []

    init(app: IOSAppModel) {
        self.app = app
    }

    /// Read the cloud's pending publishes again, live.
    func load() async {
        if rows.isEmpty { phase = .loading }
        do {
            rows = try await app.loadCloudSchedules()
            phase = .loaded
        } catch {
            rows = []
            phase = .failed(IOSAppModel.describe(error))
        }
    }

    /// Move the row to `date`; returns why it did not work (nil: done, the list was read again).
    func reschedule(_ row: CloudScheduleRow, to date: Date) async -> String? {
        busy.insert(row.id)
        defer { busy.remove(row.id) }
        do {
            try await app.rescheduleCloud(row, to: date)
        } catch {
            await load()
            return IOSAppModel.describe(error)
        }
        await load()
        return nil
    }

    /// Cancel the row's publish; returns why it did not work (nil: done).
    func cancel(_ row: CloudScheduleRow) async -> String? {
        busy.insert(row.id)
        defer { busy.remove(row.id) }
        do {
            try await app.cancelCloud(row)
        } catch {
            await load()
            return IOSAppModel.describe(error)
        }
        rows.removeAll { $0.id == row.id }
        await load()
        return nil
    }

    /// The row's second line: "Bugün 14:00 · Marka · Instagram, Facebook".
    static func detail(_ row: CloudScheduleRow, now: Date = Date()) -> String {
        let platforms = row.platforms.map(\.displayName).joined(separator: ", ")
        return [TurkishFormat.relativeDayTime(row.scheduledAt, now: now), row.brandName, platforms]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// "Yayın takvimi" while the Mac is not connected: the cloud's scheduled publishes, read live
/// (nothing kept on the phone). A row's date can be moved and its publish cancelled; the cloud
/// publishes the rest on time also while the Mac is off.
final class CloudScheduleViewController: UITableViewController {
    private unowned let app: IOSAppModel
    let model: CloudScheduleModel
    private var observation: IOSObservationToken?

    init(app: IOSAppModel) {
        self.app = app
        self.model = CloudScheduleModel(app: app)
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    static let footer = "Bulut bu yayınları Mac kapalıyken de zamanında yapar. Tarih değişikliği ve iptal Mac açılınca ona da geçer."

    override func viewDidLoad() {
        super.viewDidLoad()
        title = MacGate.scheduleTitle
        navigationItem.largeTitleDisplayMode = .always
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            Task {
                await self.model.load()
                self.refreshControl?.endRefreshing()
            }
        }, for: .valueChanged)
        refreshControl = refresh
        observation = observeIOS { [weak self] in
            guard let self else { return }
            _ = self.model.rows
            _ = self.model.phase
            _ = self.model.busy
            self.render()
        }
        Task { await model.load() }
    }

    private func render() {
        tableView.reloadData()
        switch model.phase {
        case .loading where model.rows.isEmpty:
            contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        case .failed(let message):
            var config = UIContentUnavailableConfiguration.empty()
            config.image = UIImage(systemName: "icloud.slash")
            config.text = "Buluttan okunamadı"
            config.secondaryText = message
            var retry = UIButton.Configuration.gray()
            retry.title = MacGate.retryTitle
            config.button = retry
            config.buttonProperties.primaryAction = UIAction { [weak self] _ in
                guard let self else { return }
                Task { await self.model.load() }
            }
            contentUnavailableConfiguration = config
        case .loaded where model.rows.isEmpty:
            var config = UIContentUnavailableConfiguration.empty()
            config.image = UIImage(systemName: "calendar")
            config.text = "Zamanlanmış yayın yok"
            config.secondaryText = "Bulutta bekleyen bir yayın görünmüyor."
            contentUnavailableConfiguration = config
        default:
            contentUnavailableConfiguration = nil
        }
    }

    // MARK: Table

    override func numberOfSections(in tableView: UITableView) -> Int { 1 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { model.rows.count }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        model.rows.isEmpty ? nil : Self.footer
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        let row = model.rows[indexPath.row]
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.secondaryText = CloudScheduleModel.detail(row)
        content.secondaryTextProperties.color = IOSTheme.textSecondary
        content.textProperties.numberOfLines = 2
        cell.contentConfiguration = content
        let busy = model.busy.contains(row.id)
        if busy {
            let spinner = UIActivityIndicatorView(style: .medium)
            spinner.startAnimating()
            cell.accessoryView = spinner
        } else {
            cell.accessoryView = nil
            cell.accessoryType = .none
        }
        cell.selectionStyle = busy ? .none : .default
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let row = model.rows[indexPath.row]
        guard !model.busy.contains(row.id) else { return }
        let sheet = UIAlertController(title: row.title, message: CloudScheduleModel.detail(row), preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Tarihi değiştir", style: .default) { [weak self] _ in self?.changeDate(row) })
        sheet.addAction(UIAlertAction(title: "Yayını iptal et", style: .destructive) { [weak self] _ in self?.cancelPublish(row) })
        sheet.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        if let popover = sheet.popoverPresentationController, let cell = tableView.cellForRow(at: indexPath) {
            popover.sourceView = cell
            popover.sourceRect = cell.bounds
        }
        present(sheet, animated: true)
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        let row = model.rows[indexPath.row]
        let cancel = UIContextualAction(style: .destructive, title: "İptal et") { [weak self] _, _, done in
            self?.cancelPublish(row)
            done(true)
        }
        let move = UIContextualAction(style: .normal, title: "Tarih") { [weak self] _, _, done in
            self?.changeDate(row)
            done(true)
        }
        return UISwipeActionsConfiguration(actions: [cancel, move])
    }

    // MARK: Actions

    private func changeDate(_ row: CloudScheduleRow) {
        let picker = CloudReschedulePicker(row: row) { [weak self] date in
            guard let self else { return }
            Task {
                if let problem = await self.model.reschedule(row, to: date) {
                    self.presentError(problem)
                } else {
                    Haptics.success()
                    Toast.show("Yayın tarihi değişti", in: self.view)
                }
            }
        }
        presentSheet(picker, detents: [.medium(), .large()])
    }

    private func cancelPublish(_ row: CloudScheduleRow) {
        confirm(
            "Yayın iptal edilsin mi?",
            message: "“\(row.title)” \(TurkishFormat.relativeDayTime(row.scheduledAt)) yayınlanmayacak.",
            action: "Yayını iptal et"
        ) { [weak self] in
            guard let self else { return }
            Task {
                if let problem = await self.model.cancel(row) {
                    self.presentError(problem)
                } else {
                    Haptics.success()
                    Toast.show("Yayın iptal edildi", in: self.view)
                }
            }
        }
    }
}

/// The new publish time for a row (at least a minute ahead).
final class CloudReschedulePicker: UIViewController {
    let row: CloudScheduleRow
    let picker = UIDatePicker()
    private let onSave: (Date) -> Void

    init(row: CloudScheduleRow, onSave: @escaping (Date) -> Void) {
        self.row = row
        self.onSave = onSave
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Yeni yayın tarihi"
        view.backgroundColor = IOSTheme.canvas
        picker.datePickerMode = .dateAndTime
        picker.preferredDatePickerStyle = .inline
        picker.locale = Locale(identifier: "tr_TR")
        picker.minimumDate = Date().addingTimeInterval(120)
        picker.date = max(row.scheduledAt, Date().addingTimeInterval(3600))
        picker.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(picker)
        NSLayoutConstraint.activate([
            picker.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
            picker.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            picker.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Kaydet", primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            let date = self.picker.date
            self.dismiss(animated: true) { self.onSave(date) }
        })
    }
}
