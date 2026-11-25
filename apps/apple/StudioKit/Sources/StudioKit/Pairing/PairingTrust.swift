import Foundation

/// Where a pairing invite came from.
public enum PairingInviteSource: Sendable, Equatable {
    /// A `studio://pair` link opened from outside the app (Messages, a web page, the Camera
    /// app). Anyone can send one, so it is never paired without asking.
    case link
    /// Read with the camera inside the app's own scanner (the user pointed it at a code).
    case scanned
}

/// Safety rules of pairing (G-01), kept free of UI and network so they can be tested.
public enum PairingTrust {
    /// The device token to send as `replacesToken` when claiming, or nil.
    ///
    /// `replacesToken` lets the Mac retire this phone's earlier device record. It is the
    /// phone's live, owner-level key, so it goes only to the Mac it belongs to: there must be
    /// a saved pairing with a known Mac id, the target must be one of that pairing's own
    /// addresses (the last one that answered, its LAN addresses or its tunnel), and when the
    /// target's Mac id is known it must equal the saved one. `requiresMacId` (QR / link path)
    /// also refuses a target whose Mac id is unknown. Otherwise nil: the old record stays on
    /// the Mac until it is removed there, which is harmless.
    public static func replacesToken(
        credential: DeviceCredential?, targetURL: URL, targetMacId: String?, requiresMacId: Bool
    ) -> String? {
        guard let credential, let savedId = nonEmpty(credential.macId) else { return nil }
        if let targetId = nonEmpty(targetMacId) {
            guard targetId == savedId else { return nil }
        } else if requiresMacId {
            return nil
        }
        guard isKnownAddress(targetURL, of: credential) else { return nil }
        return credential.token
    }

    /// True when `url` is one of the saved pairing's own addresses.
    public static func isKnownAddress(_ url: URL, of credential: DeviceCredential) -> Bool {
        var known = [credential.serverURL]
        if let routes = credential.routes {
            known += routes.lanURLs
            if let tunnel = routes.tunnelUrl { known.append(tunnel) }
        }
        let target = normalized(url)
        return target != nil && known.contains { normalized($0) == target }
    }

    /// Whether the user must confirm before anything is sent for `invite` (no request at
    /// all, not even a health probe, until they do). A link always asks; a code scanned in
    /// the app asks only when it would switch this phone to another Mac than the saved one.
    public static func needsConfirmation(
        invite: PairingInvite, credential: DeviceCredential?, source: PairingInviteSource
    ) -> Bool {
        switch source {
        case .link:
            return true
        case .scanned:
            guard let savedId = nonEmpty(credential?.macId) else { return false }
            return nonEmpty(invite.macId) != savedId
        }
    }

    /// The addresses an invite points at, as shown to the user before connecting
    /// (`192.168.1.20:8791`, `studio.ornek.com`).
    public static func displayAddresses(of invite: PairingInvite) -> [String] {
        var list = invite.routes.lanURLs.compactMap { url -> String? in
            guard let host = url.host() else { return nil }
            return url.port.map { "\(host):\($0)" } ?? host
        }
        if let tunnel = invite.tunnelURL, let host = tunnel.host() {
            list.append(tunnel.port.map { "\(host):\($0)" } ?? host)
        }
        return list
    }

    private static func nonEmpty(_ text: String?) -> String? {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }

    /// scheme://host:port, lowercased, default ports filled in; the path is ignored.
    private static func normalized(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), let host = url.host()?.lowercased(), !host.isEmpty else { return nil }
        let port = url.port ?? (scheme == "https" ? 443 : scheme == "http" ? 80 : -1)
        return "\(scheme)://\(host):\(port)"
    }
}
