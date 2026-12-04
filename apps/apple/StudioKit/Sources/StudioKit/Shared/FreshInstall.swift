import Foundation
import Security

/// A clean start after the app is installed again.
///
/// iOS deletes the app's files and its `UserDefaults` with the app, but not its Keychain items:
/// a reinstalled Studio would find the old cloud session and the old Mac pairing and carry on as
/// if nothing happened. So the first launch after an install (no marker in the app's own
/// defaults) deletes what the app keeps in the Keychain (the cloud session, the Mac's device key
/// and pairing, in the app's own group and in the group shared with the extensions) and the
/// copies in the shared App Group container (the widget's snapshot, shares still uploading,
/// upload bodies, the shared defaults). The marker is set then; later launches do nothing.
///
/// An update over an existing install is not a new install: its own defaults are still there
/// (any `studio.` key), so it only gets the marker and keeps its sign-in and pairing.
public struct FreshInstallCleanup {
    /// Set once the first launch was handled.
    public static let markerKey = "studio.install.cleaned"

    public enum Outcome: Sendable, Equatable {
        /// A new install: the Keychain items and shared copies were deleted.
        case wiped
        /// An existing install updated in place: nothing deleted, the marker set.
        case kept
        /// Handled on an earlier launch: nothing done.
        case alreadyDone
    }

    /// The app's own defaults (deleted with the app, so the marker's absence means a new install).
    public var defaults: UserDefaults
    /// Deletes every Keychain item the app keeps.
    public var wipeKeychain: () -> Void
    /// Deletes the shared container's copies.
    public var wipeSharedFiles: () -> Void

    public init(defaults: UserDefaults, wipeKeychain: @escaping () -> Void, wipeSharedFiles: @escaping () -> Void) {
        self.defaults = defaults
        self.wipeKeychain = wipeKeychain
        self.wipeSharedFiles = wipeSharedFiles
    }

    /// Run on every launch, before anything reads the Keychain.
    @discardableResult
    public func runIfNeeded() -> Outcome {
        if defaults.bool(forKey: Self.markerKey) { return .alreadyDone }
        let updatedInPlace = Self.hasEarlierSettings(defaults)
        if !updatedInPlace {
            wipeKeychain()
            wipeSharedFiles()
        }
        defaults.set(true, forKey: Self.markerKey)
        return updatedInPlace ? .kept : .wiped
    }

    /// Whether the app's own defaults hold anything an earlier launch wrote (`studio.` keys).
    public static func hasEarlierSettings(_ defaults: UserDefaults) -> Bool {
        defaults.dictionaryRepresentation().keys.contains { $0.hasPrefix("studio.") && $0 != markerKey }
    }

    /// The real app: its Keychain items (every store, then every generic password of its groups)
    /// and the App Group's copies.
    public static func standard(defaults: UserDefaults = .standard, container: StudioSharedContainer = .current) -> FreshInstallCleanup {
        FreshInstallCleanup(
            defaults: defaults,
            wipeKeychain: {
                try? SharedAccountSessionStore.standard(container: container).delete()
                try? SharedDeviceTokenStore.standard(container: container).delete()
                StudioKeychain.deleteAll(service: container.baseBundleId, accessGroups: [nil, container.keychainGroup])
            },
            wipeSharedFiles: { wipeSharedContainer(container) })
    }

    /// The shared container's copies and the shared defaults (brand list, last brand, the extra
    /// address). The container itself stays (the system owns it).
    public static func wipeSharedContainer(_ container: StudioSharedContainer) {
        if let shared = container.sharedDefaults {
            for key in shared.dictionaryRepresentation().keys where key.hasPrefix("studio.") { shared.removeObject(forKey: key) }
        }
        guard let root = container.containerURL else { return }
        for name in sharedFolders {
            try? FileManager.default.removeItem(at: root.appendingPathComponent(name, isDirectory: true))
        }
    }

    /// Folders the app and its extensions write in the App Group (`WidgetSnapshotCache`,
    /// `ShareInbox`, the background upload bodies).
    public static let sharedFolders = ["Widget", "Shares", "Uploads"]
}

/// Deleting the app's Keychain items wholesale (a fresh install).
public enum StudioKeychain {
    /// Every generic password under `service`, then every generic password of each access group
    /// (nil: the app's own default group). iOS only: an app's Keychain there holds only its own
    /// items (on the Mac the same query would reach the user's login keychain).
    public static func deleteAll(service: String, accessGroups: [String?]) {
        #if os(iOS)
        for group in accessGroups {
            var byService: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
            ]
            if let group { byService[kSecAttrAccessGroup as String] = group }
            SecItemDelete(byService as CFDictionary)

            var all: [String: Any] = [kSecClass as String: kSecClassGenericPassword]
            if let group { all[kSecAttrAccessGroup as String] = group }
            SecItemDelete(all as CFDictionary)
        }
        #endif
    }
}
