#if canImport(UIKit)
import Foundation
import Observation
import os
import StudioKit
import UIKit

// MARK: - Studio iOS design tokens (black / white / grey; orange only for the primary action and "waiting on you")

public enum StudioTheme {
    public static let canvas = UIColor(light: 0xFFFFFF, dark: 0x161617)
    /// The drawer under the page: darker than the page in both modes (a clear grey in light mode).
    public static let drawer = UIColor(light: 0xE9E9EC, dark: 0x0A0A0B)
    public static let groupedBackground = UIColor(light: 0xF5F5F6, dark: 0x0E0E10)
    public static let elevated = UIColor(light: 0xFFFFFF, dark: 0x1E1E20)
    public static let fill = UIColor(light: 0xF2F2F3, dark: 0x262628)
    public static let fillStrong = UIColor(light: 0xE6E6E8, dark: 0x323235)
    public static let hairline = UIColor(light: 0xECECEE, dark: 0x2E2E31)
    public static let border = UIColor(light: 0xE4E4E7, dark: 0x3A3A3D)

    public static let textPrimary = UIColor(light: 0x101010, dark: 0xF2F2F3)
    public static let textSecondary = UIColor(light: 0x737379, dark: 0x9C9CA2)
    public static let textTertiary = UIColor(light: 0xA6A6AB, dark: 0x6E6E74)

    /// Studio orange (#FF6A00).
    public static let accent = UIColor(red: 1.0, green: CGFloat(0x6A) / 255.0, blue: 0.0, alpha: 1.0)
    public static let onAccent = UIColor.white
    /// Black in light mode, white in dark mode (secondary emphasis, selection).
    public static let ink = UIColor(light: 0x0A0A0A, dark: 0xF5F5F5)
    public static let onInk = UIColor(light: 0xFFFFFF, dark: 0x0A0A0A)

    public static let postDark = UIColor(hex: 0x0A0A0A)
    public static let postLight = UIColor(light: 0xFFFFFF, dark: 0xECECEE)
    public static let postMuted = UIColor(light: 0xF2F2F3, dark: 0x262628)

    public static let cardRadius: CGFloat = 20
    public static let gutter: CGFloat = 16

    /// A system font that follows Dynamic Type (scaled from `size` at the default size).
    public static func font(_ size: CGFloat, _ weight: UIFont.Weight = .regular, style: UIFont.TextStyle = .body) -> UIFont {
        UIFontMetrics(forTextStyle: style).scaledFont(for: .systemFont(ofSize: size, weight: weight))
    }

    /// New York (the system serif) that follows Dynamic Type: the drawer title, the greeting
    /// and assistant replies. Everything else stays SF.
    public static func serif(_ size: CGFloat, _ weight: UIFont.Weight = .regular, style: UIFont.TextStyle = .body) -> UIFont {
        let base = UIFont.systemFont(ofSize: size, weight: weight)
        let serif = base.fontDescriptor.withDesign(.serif).map { UIFont(descriptor: $0, size: size) } ?? base
        return UIFontMetrics(forTextStyle: style).scaledFont(for: serif)
    }

    public static func monoDigits(_ size: CGFloat, _ weight: UIFont.Weight = .regular) -> UIFont {
        UIFontMetrics(forTextStyle: .caption1).scaledFont(for: .monospacedDigitSystemFont(ofSize: size, weight: weight))
    }
}

extension UIColor {
    public convenience init(hex: UInt32, alpha: CGFloat = 1.0) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255.0,
            green: CGFloat((hex >> 8) & 0xFF) / 255.0,
            blue: CGFloat(hex & 0xFF) / 255.0,
            alpha: alpha
        )
    }

    public convenience init(light: UInt32, dark: UInt32, alpha: CGFloat = 1.0) {
        self.init { traits in
            UIColor(hex: traits.userInterfaceStyle == .dark ? dark : light, alpha: alpha)
        }
    }

    /// `#RRGGBB` (brand palettes).
    public convenience init?(hexString: String) {
        var raw = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("#") { raw.removeFirst() }
        guard raw.count == 6, let value = UInt32(raw, radix: 16) else { return nil }
        self.init(hex: value)
    }
}

// MARK: - @Observable binding for UIKit

/// Runs `apply` now and again (on the next main-actor turn) whenever an observed value it read changes.
@MainActor
public final class StudioObservationToken {
    private var cancelled = false
    private var scheduled = false
    private var applyBlock: (@MainActor () -> Void)?

    public init(_ apply: @escaping @MainActor () -> Void) {
        self.applyBlock = apply
        run()
    }

    private func run() {
        guard !cancelled, let apply = applyBlock else { return }
        scheduled = false
        withObservationTracking {
            apply()
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, !self.cancelled, !self.scheduled else { return }
                self.scheduled = true
                await Task.yield()
                self.run()
            }
        }
    }

    public func cancel() {
        cancelled = true
        applyBlock = nil
    }
}

@MainActor
public func observeStudio(_ apply: @escaping @MainActor () -> Void) -> StudioObservationToken {
    StudioObservationToken(apply)
}

// MARK: - Small factories

extension UIButton {
    public enum PillKind { case primary, secondary, ink, plain }

    /// Capsule button: `primary` is the orange action, `secondary` a grey fill, `ink` black/white.
    public static func studioPill(title: String, kind: PillKind = .secondary, image: String? = nil, action: @escaping () -> Void) -> UIButton {
        let button = UIButton(configuration: pillConfiguration(title: title, kind: kind, image: image), primaryAction: UIAction { _ in action() })
        button.translatesAutoresizingMaskIntoConstraints = false
        button.setContentCompressionResistancePriority(.required, for: .horizontal)
        return button
    }

    public static func studioPill(title: String, primary: Bool, action: @escaping () -> Void) -> UIButton {
        studioPill(title: title, kind: primary ? .primary : .secondary, action: action)
    }

    public static func pillConfiguration(title: String, kind: PillKind, image: String? = nil) -> UIButton.Configuration {
        var config: UIButton.Configuration = kind == .plain ? .plain() : .filled()
        config.title = title
        config.cornerStyle = .capsule
        switch kind {
        case .primary:
            config.baseBackgroundColor = StudioTheme.accent
            config.baseForegroundColor = StudioTheme.onAccent
        case .secondary:
            config.baseBackgroundColor = StudioTheme.fill
            config.baseForegroundColor = StudioTheme.textPrimary
        case .ink:
            config.baseBackgroundColor = StudioTheme.ink
            config.baseForegroundColor = StudioTheme.onInk
        case .plain:
            config.baseForegroundColor = StudioTheme.textPrimary
        }
        if let image {
            config.image = UIImage(systemName: image, withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
            config.imagePadding = 6
        }
        config.contentInsets = NSDirectionalEdgeInsets(top: 9, leading: 15, bottom: 9, trailing: 15)
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = StudioTheme.font(14, .semibold, style: .callout)
            return outgoing
        }
        config.titleLineBreakMode = .byTruncatingTail
        return config
    }

    /// Re-style an existing pill (busy state, title change).
    public func setPill(title: String, kind: PillKind, busy: Bool = false, image: String? = nil) {
        var config = UIButton.pillConfiguration(title: title, kind: kind, image: image)
        config.showsActivityIndicator = busy
        configuration = config
    }

    /// A round icon button (36 pt) with an accessibility label.
    public static func studioIcon(_ systemName: String, label: String, size: CGFloat = 16, tint: UIColor = StudioTheme.textPrimary, action: (() -> Void)? = nil) -> UIButton {
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: systemName, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: .medium))
        config.baseForegroundColor = tint
        config.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 8)
        let button = action.map { handler in UIButton(configuration: config, primaryAction: UIAction { _ in handler() }) } ?? UIButton(configuration: config)
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = label
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 36),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 36),
        ])
        return button
    }
}

extension UILabel {
    public static func studio(_ text: String = "", size: CGFloat = 15, weight: UIFont.Weight = .regular, color: UIColor = StudioTheme.textPrimary, lines: Int = 1, style: UIFont.TextStyle = .body) -> UILabel {
        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.text = text
        label.font = StudioTheme.font(size, weight, style: style)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = color
        label.numberOfLines = lines
        return label
    }
}

extension UIStackView {
    public static func h(_ views: [UIView], spacing: CGFloat = 8, alignment: Alignment = .center) -> UIStackView {
        let stack = UIStackView(arrangedSubviews: views)
        stack.axis = .horizontal
        stack.spacing = spacing
        stack.alignment = alignment
        stack.translatesAutoresizingMaskIntoConstraints = false
        return stack
    }

    public static func v(_ views: [UIView], spacing: CGFloat = 8, alignment: Alignment = .fill) -> UIStackView {
        let stack = UIStackView(arrangedSubviews: views)
        stack.axis = .vertical
        stack.spacing = spacing
        stack.alignment = alignment
        stack.translatesAutoresizingMaskIntoConstraints = false
        return stack
    }

    public func removeAllArranged() {
        for view in arrangedSubviews {
            removeArrangedSubview(view)
            view.removeFromSuperview()
        }
    }
}

extension UIView {
    /// Flexible spacer for stack views.
    public static func spacer() -> UIView {
        let view = UIView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.setContentHuggingPriority(.init(1), for: .horizontal)
        view.setContentHuggingPriority(.init(1), for: .vertical)
        view.setContentCompressionResistancePriority(.init(1), for: .horizontal)
        // Zero size unless the stack stretches it: no ambiguous height in a centered row.
        let width = view.widthAnchor.constraint(equalToConstant: 0)
        width.priority = .fittingSizeLevel
        let height = view.heightAnchor.constraint(equalToConstant: 0)
        height.priority = .fittingSizeLevel
        NSLayoutConstraint.activate([width, height])
        return view
    }

    public func pin(to other: UIView, insets: UIEdgeInsets = .zero) {
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            leadingAnchor.constraint(equalTo: other.leadingAnchor, constant: insets.left),
            trailingAnchor.constraint(equalTo: other.trailingAnchor, constant: -insets.right),
            topAnchor.constraint(equalTo: other.topAnchor, constant: insets.top),
            bottomAnchor.constraint(equalTo: other.bottomAnchor, constant: -insets.bottom),
        ])
    }

    /// Nearest view controller up the responder chain.
    public var owningViewController: UIViewController? {
        var responder: UIResponder? = next
        while let current = responder {
            if let vc = current as? UIViewController { return vc }
            responder = current.next
        }
        return nil
    }
}

public enum Haptics {
    @MainActor public static func success() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    @MainActor public static func warning() { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    @MainActor public static func error() { UINotificationFeedbackGenerator().notificationOccurred(.error) }
    @MainActor public static func tap() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    @MainActor public static func selection() { UISelectionFeedbackGenerator().selectionChanged() }
}

extension UIViewController {
    public func presentError(_ message: String, title: String = "Olmadı") {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Tamam", style: .default))
        present(alert, animated: true)
    }

    /// Confirmation with a destructive button.
    public func confirm(_ title: String, message: String? = nil, action: String, destructive: Bool = true, source: UIView? = nil, onCancel: (() -> Void)? = nil, onConfirm: @escaping () -> Void) {
        let sheet = UIAlertController(title: title, message: message, preferredStyle: source == nil ? .alert : .actionSheet)
        sheet.addAction(UIAlertAction(title: action, style: destructive ? .destructive : .default) { _ in onConfirm() })
        sheet.addAction(UIAlertAction(title: "Vazgeç", style: .cancel) { _ in onCancel?() })
        if let source, let popover = sheet.popoverPresentationController {
            popover.sourceView = source
            popover.sourceRect = source.bounds
        }
        present(sheet, animated: true)
    }

    /// One-field prompt (rename, URL).
    public func prompt(_ title: String, message: String? = nil, text: String?, placeholder: String? = nil, action: String = "Kaydet", keyboard: UIKeyboardType = .default, onSave: @escaping (String) -> Void) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = text
            field.placeholder = placeholder
            field.keyboardType = keyboard
            field.clearButtonMode = .whileEditing
            if keyboard == .URL {
                field.autocapitalizationType = .none
                field.autocorrectionType = .no
            }
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: action, style: .default) { [weak alert] _ in
            onSave(alert?.textFields?.first?.text ?? "")
        })
        present(alert, animated: true)
    }

    /// Present as a sheet with detents and a grabber.
    public func presentSheet(_ controller: UIViewController, detents: [UISheetPresentationController.Detent] = [.medium(), .large()], wrap: Bool = true) {
        let presented = wrap ? UINavigationController(rootViewController: controller) : controller
        if let sheet = presented.sheetPresentationController {
            sheet.detents = detents
            sheet.prefersGrabberVisible = true
            sheet.preferredCornerRadius = 24
            sheet.prefersScrollingExpandsWhenScrolledToEdge = true
        }
        present(presented, animated: true)
    }
}
#endif
