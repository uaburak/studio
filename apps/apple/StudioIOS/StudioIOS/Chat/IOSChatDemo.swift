import Observation
import StudioKit
import UIKit

/// "/demo" (or "/test") in a new chat on the iPhone: StudioKit's `ChatDemoService` plays the
/// shared script (one step every two seconds) into the real chat screen, and this driver plays
/// the simulated user through the conversation model — typing into the composer, picking a
/// question card's rows, typing into "Diğer", İleri / Gönder / Atla, consent, plan and approval
/// buttons, Durdur — exactly the calls a tap makes. Those calls reach the demo service, never
/// the API. The pictures are drawn here (no network).
@MainActor
@Observable
final class IOSChatDemo {
    private(set) var progress: ChatDemoService.Progress
    @ObservationIgnored let service: ChatDemoService
    @ObservationIgnored weak var model: IOSConversationModel?

    init(model: IOSConversationModel, service: ChatDemoService, speed: Double = 1) {
        self.model = model
        self.service = service
        progress = ChatDemoService.Progress(index: 0, total: service.script.steps.count, playing: false, speed: speed, generation: 0)
    }

    deinit {
        let service = service
        Task { await service.stop() }
    }

    var title: String {
        progress.finished ? "Test senaryosu · bitti" : "Test senaryosu · gerçek veri yok · \(progress.index)/\(progress.total)"
    }

    func begin() {
        guard let app = model?.app else { return }
        Self.seedImages(service.script.images, into: app.images)
        app.approvals.demoDecider = { [service] approval, decision in
            try? await service.decideApproval(approval.id, decision)
        }
        let service = service
        let speed = progress.speed
        Task {
            await service.setSpeed(speed)
            await service.setHandlers(
                onUserStep: { [weak self] step in await self?.play(step) ?? false },
                onProgress: { [weak self] progress in Task { @MainActor in self?.progress = progress } },
                onApprovals: { [weak self] list in Task { @MainActor in self?.apply(list) } })
            apply(await service.approvals())
            await service.play()
        }
    }

    func togglePlaying() {
        let playing = progress.playing
        Task { [service] in if playing { await service.stop() } else { await service.play() } }
    }

    func restart() {
        model?.resetDemoCards()
        Task { [service] in await service.restart() }
    }

    func setSpeed(_ speed: Double) {
        Task { [service] in await service.setSpeed(speed) }
    }

    private func apply(_ approvals: [ApprovalRequest]) {
        for approval in approvals { model?.app.approvals.apply(approval) }
    }

    /// Milliseconds of the script scaled by the speed.
    private func ms(_ fraction: Double) -> Duration {
        .milliseconds(Int(Double(service.script.stepMs) * fraction / max(progress.speed, 0.25)))
    }

    /// Types `text` a few letters at a time over `fraction` of a step.
    private func type(_ text: String, over fraction: Double, apply: (String) -> Void) async {
        let chars = Array(text)
        let pieces = max(1, min(chars.count, 20))
        for i in 1...pieces {
            try? await Task.sleep(for: ms(fraction / Double(pieces)))
            apply(String(chars.prefix(Int((Double(chars.count) * Double(i) / Double(pieces)).rounded(.up)))))
        }
    }

    /// The question card waiting for an answer: the adjacent question parts (as the cell groups
    /// them) holding the first unanswered one.
    private func openCard(_ model: IOSConversationModel) -> (message: Message, questions: [QuestionPart])? {
        for message in model.messages.reversed() {
            var run: [QuestionPart] = []
            for part in message.parts + [.text("")] {
                if case .question(let question) = part {
                    run.append(question)
                    continue
                }
                if run.contains(where: { $0.answer == nil }) { return (message, run) }
                run = []
            }
        }
        return nil
    }

    /// Plays a user step on screen; false sends it to the demo engine instead.
    func play(_ step: ChatDemoStep) async -> Bool {
        guard let model else { return false }
        switch step.kind {
        case "user":
            let text = step.text ?? ""
            Task { [weak self, weak model] in
                guard let self, let model else { return }
                await self.type(text, over: 0.55) { model.composer.text = $0 }
                // A reply still runs: the message waits in the composer until it ends (Durdur).
                var waited = 0
                while model.activeRun != nil, waited < 600 {
                    try? await Task.sleep(for: .milliseconds(100))
                    waited += 1
                }
                await model.send()
            }
            return true
        case "pick", "other", "type", "next", "send", "skip":
            guard let card = openCard(model) else { return false }
            let page = min(model.questionCards[model.questionCardKey(card.message, card.questions)]?.page ?? 0, card.questions.count - 1)
            let question = card.questions[page]
            switch step.kind {
            case "pick":
                for (i, option) in step.options.enumerated() {
                    if i > 0 { try? await Task.sleep(for: ms(0.2)) }
                    model.chooseQuestionRow(card.message, card.questions, question, rowId: option)
                }
            case "other":
                model.chooseQuestionRow(card.message, card.questions, question, rowId: QuestionCard.otherRowId)
                await type(step.text ?? "", over: 0.6) { model.setQuestionTextVisibly(card.message, card.questions, question, $0) }
            case "type":
                await type(step.text ?? "", over: 0.6) { model.setQuestionTextVisibly(card.message, card.questions, question, $0) }
            default:
                await model.advanceQuestionCard(card.message, card.questions, skip: step.kind == "skip")
            }
            return true
        case "consent":
            for message in model.messages.reversed() {
                for part in message.parts {
                    if case .consent(let consent) = part, consent.state == .pending {
                        await model.decideConsent(message: message, consent: consent, allow: step.allow ?? true)
                        return true
                    }
                }
            }
            return false
        case "acceptPlan":
            guard let plan = model.state?.openPlan else { return false }
            if step.generate ?? true { await model.acceptAndGenerate(plan) } else { await model.acceptOnly(plan) }
            return true
        case "approve":
            let approvals = model.app.approvals
            let pending = model.messages.lazy.flatMap(\.parts).compactMap { part -> ApprovalRequest? in
                if case .approvalRequest(let id) = part, let approval = approvals.records[id], approval.isPending { return approval }
                return nil
            }.first
            guard let approval = pending else { return false }
            let assetId = step.pick.flatMap { $0 >= 1 && $0 <= approval.assetIds.count ? approval.assetIds[$0 - 1] : nil }
            return await approvals.approve(approval, assetId: assetId) == nil
        case "stop":
            guard model.activeRun != nil else { return false }
            await model.cancelRun()
            return true
        default:
            // "retry": the iPhone's error card has no retry button; the engine sends it again.
            return false
        }
    }

    // MARK: Pictures

    /// The script's pictures, drawn locally (a gradient with the title) into the image store.
    static func seedImages(_ images: [ChatDemoImage], into store: IOSImageStore) {
        for image in images {
            let size = CGSize(width: CGFloat(image.width) / 2, height: CGFloat(image.height) / 2)
            let rendered = UIGraphicsImageRenderer(size: size).image { context in
                let colors = [UIColor(demoHex: image.from).cgColor, UIColor(demoHex: image.to).cgColor] as CFArray
                if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
                    context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: 0, y: size.height), options: [])
                }
                let small: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 9, weight: .semibold), .foregroundColor: UIColor.white, .kern: 1.5]
                NSString(string: "TEST").draw(at: CGPoint(x: 14, y: 14), withAttributes: small)
                let big: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 17, weight: .bold), .foregroundColor: UIColor.white]
                NSString(string: image.title).draw(in: CGRect(x: 14, y: size.height - 52, width: size.width - 28, height: 44), withAttributes: big)
            }
            store.seed(rendered, for: image.id)
        }
    }
}

private extension UIColor {
    /// `#RRGGBB`.
    convenience init(demoHex hex: String) {
        let value = UInt32(hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")), radix: 16) ?? 0x888888
        self.init(
            red: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: 1)
    }
}

/// The demo's strip under the bar: what it is, the step, Durdur / Devam, Baştan, the speed.
final class IOSChatDemoBar: UIView {
    private let label = UILabel.studio("", size: 12, weight: .semibold, color: IOSTheme.accent, lines: 1, style: .caption1)
    private var playButton: UIButton!
    private var speedButton: UIButton!
    private weak var demo: IOSChatDemo?

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = IOSTheme.fill
        layer.cornerRadius = 18
        layer.cornerCurve = .continuous
        playButton = UIButton.studioPill(title: "Durdur", kind: .plain, image: "pause.fill") { [weak self] in self?.demo?.togglePlaying() }
        let restart = UIButton.studioPill(title: "Baştan", kind: .plain, image: "arrow.counterclockwise") { [weak self] in self?.demo?.restart() }
        restart.accessibilityLabel = "Baştan oynat"
        speedButton = UIButton.studioPill(title: "1×", kind: .plain) {}
        speedButton.showsMenuAsPrimaryAction = true
        speedButton.accessibilityLabel = "Hız"
        speedButton.menu = UIMenu(title: "Hız", children: [0.5, 1.0, 2.0].map { speed in
            UIAction(title: Self.speedLabel(speed)) { [weak self] _ in self?.demo?.setSpeed(speed) }
        })
        label.adjustsFontSizeToFitWidth = true
        label.minimumScaleFactor = 0.75
        let row = UIStackView.h([label, playButton, restart, speedButton], spacing: 2)
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2),
        ])
        isHidden = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    static func speedLabel(_ speed: Double) -> String { speed == 0.5 ? "0.5×" : "\(Int(speed))×" }

    func configure(_ demo: IOSChatDemo?) {
        self.demo = demo
        isHidden = demo == nil
        guard let demo else { return }
        let progress = demo.progress
        label.text = demo.title
        playButton.isHidden = progress.finished
        playButton.configuration?.title = progress.playing ? "Durdur" : "Devam"
        playButton.configuration?.image = UIImage(systemName: progress.playing ? "pause.fill" : "play.fill")
        speedButton.configuration?.title = Self.speedLabel(progress.speed)
    }
}
