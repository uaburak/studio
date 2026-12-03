import StudioKit
import UIKit

/// "Onaylananları plana göre zamanla" (the Mac's Planlar sheet): the accounts, the server's
/// preflight for them (each post's day and best time, the checks' problems, how many unapproved
/// posts are left out) and only then "N postu zamanla". Same pieces as the post's Zamanla sheet.
final class PlanScheduleSheetViewController: UIViewController {
    private unowned let app: IOSAppModel
    let model: PlanScheduleModel
    private let accountsStack = UIStackView.v([], spacing: 0)
    private let previewStack = UIStackView.v([], spacing: 8)
    private var scheduleButton: UIButton!
    private var observation: IOSObservationToken?
    private var previewSignature: Int?

    init(app: IOSAppModel, plan: Plan) {
        self.app = app
        self.model = PlanScheduleModel(plan: plan, accounts: app.accounts, service: app.dataService)
        super.init(nibName: nil, bundle: nil)
        title = "Onaylananları zamanla"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.groupedBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Vazgeç", primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })

        let explanation = UILabel.studio(PlanScheduling.explanation, size: 13, color: IOSTheme.textSecondary, lines: 0, style: .footnote)
        let accountsCard = IOSCardView(padding: 8, spacing: 0)
        if model.offered.isEmpty {
            accountsCard.stack.addArrangedSubview(UILabel.studio(PlanScheduling.noAccounts, size: 14, color: IOSTheme.accent, lines: 0, style: .subheadline))
        }
        for account in model.offered {
            let toggle = UISwitch()
            toggle.isOn = model.selected.contains(account.id)
            toggle.onTintColor = IOSTheme.accent
            toggle.accessibilityLabel = "\(account.platform.displayName) \(account.handle)"
            toggle.addAction(UIAction { [weak self, weak toggle] _ in
                guard let self, let toggle else { return }
                Haptics.selection()
                self.model.setAccount(account.id, on: toggle.isOn)
            }, for: .valueChanged)
            let name = UILabel.studio("\(account.platform.displayName) · \(account.handle)", size: 15, style: .subheadline)
            let row = UIStackView.h([name, UIView.spacer(), toggle], spacing: 8)
            row.isLayoutMarginsRelativeArrangement = true
            row.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 8)
            accountsCard.stack.addArrangedSubview(row)
        }

        scheduleButton = UIButton.studioPill(title: model.scheduleTitle, kind: .primary) { [weak self] in self?.schedule() }
        let buttons = UIStackView.h([UIView.spacer(), scheduleButton], spacing: 8)
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.alwaysBounceVertical = true
        view.addSubview(scroll)
        scroll.pin(to: view)
        let stack = UIStackView.v([
            explanation,
            UILabel.studio("Hesaplar", size: 13, weight: .semibold, color: IOSTheme.textSecondary, style: .footnote),
            accountsCard, previewStack, buttons,
        ], spacing: 12)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: IOSTheme.gutter),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -IOSTheme.gutter),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 8),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -2 * IOSTheme.gutter),
        ])
        observation = observeIOS { [weak self] in self?.render() }
        model.refreshPreview()
    }

    private func render() {
        scheduleButton.setPill(title: model.scheduleTitle, kind: .primary, busy: model.isScheduling)
        scheduleButton.isEnabled = model.canSchedule
        var hasher = Hasher()
        hasher.combine(model.preview)
        hasher.combine(model.isChecking)
        hasher.combine(model.previewError)
        hasher.combine(model.selected.isEmpty)
        let signature = hasher.finalize()
        guard signature != previewSignature else { return }
        previewSignature = signature
        previewStack.removeAllArranged()
        if let error = model.previewError {
            previewStack.addArrangedSubview(UILabel.studio(error, size: 13, color: IOSTheme.accent, lines: 0, style: .footnote))
            return
        }
        guard let preview = model.preview else {
            if model.isChecking {
                let spinner = UIActivityIndicatorView(style: .medium)
                spinner.startAnimating()
                previewStack.addArrangedSubview(UIStackView.h([spinner, UILabel.studio("Ön kontrol yapılıyor…", size: 14, color: IOSTheme.textSecondary, style: .subheadline), UIView.spacer()], spacing: 8))
            }
            return
        }
        previewStack.alpha = model.isChecking ? 0.5 : 1
        previewStack.addArrangedSubview(UILabel.studio(preview.summary, size: 15, weight: .semibold, lines: 0, style: .subheadline))
        if preview.counts.notApproved > 0 {
            previewStack.addArrangedSubview(UILabel.studio(
                "\(preview.counts.notApproved) onaylanmamış post atlanacak; zamanlanması için önce onaylanmalı.",
                size: 13, color: IOSTheme.accent, lines: 0, style: .footnote))
        }
        if !preview.entries.isEmpty {
            let list = IOSCardView(padding: 12, spacing: 0)
            for (index, entry) in preview.entries.enumerated() {
                list.stack.addArrangedSubview(entryRow(entry))
                if index < preview.entries.count - 1 {
                    let line = UIView()
                    line.backgroundColor = IOSTheme.hairline
                    line.heightAnchor.constraint(equalToConstant: 1).isActive = true
                    list.stack.addArrangedSubview(line)
                }
            }
            previewStack.addArrangedSubview(list)
        }
        if !preview.basisNote.isEmpty {
            previewStack.addArrangedSubview(UILabel.studio("Saatler: \(preview.basisNote)", size: 12, color: IOSTheme.textTertiary, lines: 0, style: .caption1))
        }
    }

    private func entryRow(_ entry: PlanScheduleEntry) -> UIView {
        let skipped = entry.skipped != nil
        let problem = entry.problem
        let title = UILabel.studio(entry.title.isEmpty ? "Post" : entry.title, size: 15, color: skipped ? IOSTheme.textTertiary : IOSTheme.textPrimary, lines: 2, style: .subheadline)
        let detail = UILabel.studio(PlanScheduleModel.entryDetail(entry), size: 13, color: problem != nil ? IOSTheme.accent : skipped ? IOSTheme.textTertiary : IOSTheme.textSecondary, style: .footnote)
        detail.setContentCompressionResistancePriority(.required, for: .horizontal)
        var views: [UIView] = [UIStackView.h([title, UIView.spacer(), detail], spacing: 8)]
        if let problem {
            views.append(UILabel.studio(problem, size: 12, color: IOSTheme.textSecondary, lines: 0, style: .caption1))
        }
        let row = UIStackView.v(views, spacing: 2)
        row.isLayoutMarginsRelativeArrangement = true
        row.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 8, leading: 0, bottom: 8, trailing: 0)
        row.isAccessibilityElement = true
        row.accessibilityLabel = [entry.title, PlanScheduleModel.entryDetail(entry), problem].compactMap { $0 }.joined(separator: ", ")
        return row
    }

    private func schedule() {
        Task {
            guard let done = await model.schedule() else {
                if let error = model.error {
                    Haptics.error()
                    presentError(error)
                    model.error = nil
                }
                return
            }
            if done.counts.posts > 0 && done.counts.problems == 0 { Haptics.success() } else { Haptics.error() }
            let summary = done.summary
            let presenter = presentingViewController
            await app.posts.load()
            await app.calendar.load()
            dismiss(animated: true) {
                Toast.show(summary, in: presenter?.view, isError: done.counts.problems > 0 || done.counts.posts == 0)
            }
        }
    }
}
