#if canImport(UIKit)
import Foundation
import Observation
import os
import StudioKit
import UIKit

public final class StudioStatusDotView: UIView {
    public var dotColor: UIColor {
        didSet { backgroundColor = dotColor }
    }

    public init(color: UIColor = StudioTheme.accent, size: CGFloat = 7) {
        self.dotColor = color
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = color
        layer.cornerRadius = size / 2
        isAccessibilityElement = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: size),
            heightAnchor.constraint(equalToConstant: size),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// Continuous-corner card with a hairline border.
public final class StudioCardView: UIView {
    public let stack = UIStackView()

    public init(padding: CGFloat = 16, spacing: CGFloat = 10, background: UIColor = StudioTheme.elevated) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = background
        layer.cornerRadius = StudioTheme.cardRadius
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = StudioTheme.border.cgColor

        stack.axis = .vertical
        stack.alignment = .fill
        stack.spacing = spacing
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        stack.pin(to: self, insets: UIEdgeInsets(top: padding, left: padding, bottom: padding, right: padding))

        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.layer.borderColor = StudioTheme.border.cgColor
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

public final class EmptyStateView: UIView {
    private let iconView = UIImageView()
    private let titleLabel = UILabel.studio("", size: 17, weight: .semibold, lines: 0, style: .headline)
    private let messageLabel = UILabel.studio("", size: 14, color: StudioTheme.textSecondary, lines: 0, style: .subheadline)
    private let buttonRow = UIStackView()

    public init() {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.tintColor = StudioTheme.textTertiary
        iconView.contentMode = .scaleAspectFit
        iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 34, weight: .light)
        titleLabel.textAlignment = .center
        messageLabel.textAlignment = .center
        buttonRow.axis = .horizontal
        buttonRow.spacing = 8
        let stack = UIStackView.v([iconView, titleLabel, messageLabel, buttonRow], spacing: 10, alignment: .center)
        stack.setCustomSpacing(16, after: messageLabel)
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -32),
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -20),
            stack.topAnchor.constraint(greaterThanOrEqualTo: topAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    public func configure(icon: String, title: String, message: String?, actions: [UIButton] = []) {
        iconView.image = UIImage(systemName: icon)
        titleLabel.text = title
        messageLabel.text = message
        messageLabel.isHidden = message?.isEmpty ?? true
        buttonRow.removeAllArranged()
        actions.forEach { buttonRow.addArrangedSubview($0) }
        buttonRow.isHidden = actions.isEmpty
    }
}

/// A short message that slides in at the bottom and leaves by itself.
@MainActor
public enum Toast {
    /// A toast with one button ("Geri al"); stays a little longer so there is time to tap it.
    public static func show(_ text: String, in view: UIView?, action: String, handler: @escaping @MainActor () -> Void) {
        guard let host = view?.window ?? view else { return }
        let label = UILabel.studio(text, size: 14, weight: .medium, color: StudioTheme.onInk, lines: 2, style: .subheadline)
        let pill = UIView()
        var config = UIButton.Configuration.plain()
        config.title = action
        config.baseForegroundColor = StudioTheme.accent
        config.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 8)
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = StudioTheme.font(14, .semibold, style: .subheadline)
            return outgoing
        }
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak pill] _ in
            handler()
            UIView.animate(withDuration: 0.2, animations: { pill?.alpha = 0 }, completion: { _ in pill?.removeFromSuperview() })
        })
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
        pill.translatesAutoresizingMaskIntoConstraints = false
        pill.backgroundColor = StudioTheme.ink
        pill.layer.cornerRadius = 22
        pill.layer.cornerCurve = .continuous
        let row = UIStackView.h([label, button], spacing: 8)
        pill.addSubview(row)
        row.pin(to: pill, insets: UIEdgeInsets(top: 4, left: 16, bottom: 4, right: 6))
        host.addSubview(pill)
        NSLayoutConstraint.activate([
            pill.centerXAnchor.constraint(equalTo: host.centerXAnchor),
            pill.leadingAnchor.constraint(greaterThanOrEqualTo: host.leadingAnchor, constant: 16),
            pill.bottomAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -96),
        ])
        pill.alpha = 0
        UIAccessibility.post(notification: .announcement, argument: "\(text). \(action) düğmesi.")
        UIView.animate(withDuration: 0.25) { pill.alpha = 1 }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(6))
            UIView.animate(withDuration: 0.25, animations: { pill.alpha = 0 }, completion: { _ in pill.removeFromSuperview() })
        }
    }

    public static func show(_ text: String, in view: UIView?, isError: Bool = false) {
        guard let host = view?.window ?? view else { return }
        let label = UILabel.studio(text, size: 14, weight: .medium, color: isError ? StudioTheme.onAccent : StudioTheme.onInk, lines: 3, style: .subheadline)
        label.textAlignment = .center
        let pill = UIView()
        pill.translatesAutoresizingMaskIntoConstraints = false
        pill.backgroundColor = isError ? StudioTheme.accent : StudioTheme.ink
        pill.layer.cornerRadius = 20
        pill.layer.cornerCurve = .continuous
        pill.addSubview(label)
        label.pin(to: pill, insets: UIEdgeInsets(top: 10, left: 16, bottom: 10, right: 16))
        host.addSubview(pill)
        NSLayoutConstraint.activate([
            pill.centerXAnchor.constraint(equalTo: host.centerXAnchor),
            pill.leadingAnchor.constraint(greaterThanOrEqualTo: host.leadingAnchor, constant: 24),
            pill.bottomAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -96),
        ])
        pill.alpha = 0
        pill.transform = CGAffineTransform(translationX: 0, y: 12)
        UIAccessibility.post(notification: .announcement, argument: text)
        UIView.animate(withDuration: 0.25) {
            pill.alpha = 1
            pill.transform = .identity
        }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.4))
            UIView.animate(withDuration: 0.25, animations: { pill.alpha = 0 }, completion: { _ in pill.removeFromSuperview() })
        }
    }
}

#endif
