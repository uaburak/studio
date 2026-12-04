import Foundation

// The two ways to Studio, in order (Mac-first plan, stage 7, 2026-12-04):
//
//   1. the paired Mac: Bonjour / LAN within ~2 s, the tunnel within ~6 s,
//   2. the cloud account, only when the Mac did not answer.
//
// The owner with both a pairing and an account gets this order. A customer is cloud only, and so
// is an Admin (the Mac pairing is the owner's). A Mac whose phone switches ("Aynı Wi-Fi",
// "Uzaktan erişim") are both off is simply not found: the phone goes to the cloud quietly.

/// Which ways the phone may use, decided from what it keeps (pure; tested).
public enum StudioPathPlan: Sendable, Equatable {
    /// Neither signed in nor paired.
    case none
    /// The cloud account only (a customer, an Admin, an owner without a pairing).
    case cloudOnly
    /// The paired Mac only (no account on this phone).
    case macOnly
    /// The owner with both: the Mac first, the cloud when the Mac does not answer.
    case macThenCloud

    public static func make(account: AccountSession?, hasPairing: Bool) -> StudioPathPlan {
        guard let account else { return hasPairing ? .macOnly : .none }
        guard hasPairing else { return .cloudOnly }
        // Only the owner reaches the Mac: a customer never, an Admin through the cloud.
        return RoleSurface(access: account.effectiveAccess).isOwner ? .macThenCloud : .cloudOnly
    }

    /// The Mac is tried (first).
    public var triesMac: Bool { self == .macOnly || self == .macThenCloud }

    /// The cloud is there when the Mac is not.
    public var fallsBackToCloud: Bool { self == .macThenCloud }

    /// Where a fresh start begins (the app at launch, an extension each time).
    public var firstMode: ConnectionMode {
        triesMac ? .mac : .cloud
    }

    /// The mode in use: `active` (what the app switched to) when the plan allows it, else the
    /// plan's only way.
    public func mode(active: ConnectionMode?) -> ConnectionMode {
        switch self {
        case .macThenCloud: active ?? .mac
        case .macOnly: .mac
        case .cloudOnly, .none: .cloud
        }
    }
}

/// What the ordered search concluded.
public enum StudioPathOutcome: Sendable, Equatable {
    /// The Mac answered here.
    case mac(MacRoute)
    /// Use the cloud account (the Mac did not answer, or the plan has no Mac).
    case cloud
    /// Nothing to use (Mac only and not found, or nothing kept).
    case none
}

/// Runs the plan: the Mac's addresses with the short limits, then the cloud. Making the cloud
/// connection sends nothing; only a Mac that did not answer leads there.
public struct StudioPathFinder: Sendable {
    /// LAN / Bonjour ~2 s, the tunnel ~6 s, the tunnel starting 0.8 s after the local tries
    /// (or as soon as all of them failed).
    public static let orderedConnector = MacConnector(
        localTimeout: .seconds(2), remoteTimeout: .seconds(6), remoteHeadStart: .milliseconds(800))

    public var connector: MacConnector

    public init(connector: MacConnector = StudioPathFinder.orderedConnector) {
        self.connector = connector
    }

    public func find(
        plan: StudioPathPlan, candidates: [MacRoute], macId: String?,
        extraLocal: (@Sendable () async -> [MacRoute])? = nil
    ) async -> StudioPathOutcome {
        switch plan {
        case .none: return .none
        case .cloudOnly: return .cloud
        case .macOnly, .macThenCloud:
            if let route = await connector.firstReachable(candidates, macId: macId, extraLocal: extraLocal) {
                return .mac(route)
            }
            return plan.fallsBackToCloud ? .cloud : .none
        }
    }
}

/// When the app looks for the Mac again while it works through the cloud.
public enum StudioPathPolicy {
    /// Coming to the foreground, a network change or "Tekrar dene": look for the Mac (quietly)
    /// when the owner is on the cloud only because the Mac did not answer. A Mac that refused
    /// this phone's key is not looked for again until a new pairing.
    public static func shouldLookForMac(plan: StudioPathPlan, mode: ConnectionMode, macRefused: Bool) -> Bool {
        plan == .macThenCloud && mode == .cloud && !macRefused
    }

    /// The Mac was lost (or never answered) in Mac mode: go on through the cloud without a
    /// warning when the plan has it; otherwise the Mac-only retries.
    public static func fallsBackToCloud(plan: StudioPathPlan, mode: ConnectionMode) -> Bool {
        plan == .macThenCloud && mode == .mac
    }
}

/// The small, calm line at the top: how the phone is talking to Studio right now. Shown for the
/// owner with a pairing (`plan.triesMac`); nil while searching and for everyone else.
public enum StudioPathBadge: Sendable, Equatable {
    /// "Mac'e bağlı · Aynı Wi-Fi".
    case macLocal
    /// "Mac'e bağlı · Uzaktan" (the tunnel or another internet address).
    case macRemote
    /// "Bulut · Mac kapalı".
    case cloudMacOff

    public var text: String {
        switch self {
        case .macLocal: "Mac'e bağlı · Aynı Wi-Fi"
        case .macRemote: "Mac'e bağlı · Uzaktan"
        case .cloudMacOff: "Bulut · Mac kapalı"
        }
    }

    /// SF Symbol for the line.
    public var symbol: String {
        switch self {
        case .macLocal: "wifi"
        case .macRemote: "globe"
        case .cloudMacOff: "cloud"
        }
    }

    public static func make(plan: StudioPathPlan, mode: ConnectionMode, phase: MacLinkPhase) -> StudioPathBadge? {
        guard plan.triesMac, case .connected(let route) = phase else { return nil }
        switch mode {
        case .mac: return route.isRemote ? .macRemote : .macLocal
        case .cloud: return plan.fallsBackToCloud ? .cloudMacOff : nil
        }
    }
}
