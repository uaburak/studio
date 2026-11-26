import Foundation
import StudioKit
@_exported import StudioUI
import UIKit

// The design tokens, small factories, the picture store and its views live in StudioUI (shared with
// the customer app, StudioClient); these names keep the owner app's code as it was.

typealias IOSTheme = StudioTheme
typealias IOSObservationToken = StudioObservationToken
typealias IOSImageKey = StudioImageKey
typealias IOSImageStore = StudioImageStore
typealias IOSImageSignal = StudioImageSignal
typealias IOSPerf = StudioPerf
typealias IOSAssetImageView = StudioAssetImageView
typealias IOSImageImport = StudioImageImport
typealias IOSStatusDotView = StudioStatusDotView
typealias IOSCardView = StudioCardView

extension StudioImageStore {
    /// The owner app's model (videos and posters reach its media cache through it).
    var app: IOSAppModel? { owner as? IOSAppModel }
}

@MainActor
func observeIOS(_ apply: @escaping @MainActor () -> Void) -> IOSObservationToken {
    observeStudio(apply)
}

extension StatusTone {
    var uiColor: UIColor {
        switch self {
        case .attention: IOSTheme.accent
        case .primary: IOSTheme.ink
        case .muted: IOSTheme.textTertiary
        }
    }
}

enum IOSAppearancePreference: String, CaseIterable, Sendable {
    case system
    case light
    case dark

    var label: String {
        switch self {
        case .system: "Sistem"
        case .light: "Açık"
        case .dark: "Koyu"
        }
    }

    var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .system: .unspecified
        case .light: .light
        case .dark: .dark
        }
    }
}
