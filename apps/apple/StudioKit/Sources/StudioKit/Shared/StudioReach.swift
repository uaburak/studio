import Foundation
import Security

/// How the widget, the share sheet and the background check reach Studio, in the app's order
/// (`StudioPathPlan`): the owner with a pairing tries the paired Mac first (`PairedMac`: last
/// address, LAN, then the tunnel; no Bonjour) and uses the cloud account only when the Mac does
/// not answer; a customer or an Admin uses the cloud account (one https address, no search); a
/// phone that is only paired uses the Mac.
public enum StudioReach {
    public struct Connection: Sendable {
        public var client: APIClient
        public var mode: ConnectionMode
        /// What to call the other end ("Studio" for the cloud, the Mac's name when paired).
        public var name: String
        /// Whose interface the account has (the Mac pairing is the owner's). The extensions use
        /// the owner's routes: a customer gets nothing there (403), so they stay quiet for it.
        public var surface: AppSurface = .owner
        /// The owner is on the cloud ("Mac kapalı"): the paired Mac did not answer, or the phone
        /// is not paired. The cloud's copy of the owner's data is old: nothing of it is shown.
        public var macOff = false

        /// Whether the widget and the share sheet may show (and send to) Studio's data through
        /// this connection: the Mac, or the cloud for an Admin. Not the owner on the cloud.
        public var showsStudioData: Bool { usesStudioRoutes && !macOff }

        /// Whether the widget, the share sheet and the background check may use Studio's
        /// owner / Admin routes (a customer's account reaches only `/api/client/*`).
        public var usesStudioRoutes: Bool { surface != .client }
    }

    /// The signed-in account, read from `accountStore` (Keychain locked → `.unreachable`).
    public static func accountSession(_ accountStore: any AccountSessionStore) throws(PairedMac.Failure) -> AccountSession? {
        do {
            return try accountStore.load()
        } catch let keychain as KeychainError where keychain.status == errSecInteractionNotAllowed {
            throw .unreachable("iPhone kilidi açılınca güncellenir.")
        } catch {
            if (error as NSError).code == Int(errSecInteractionNotAllowed) {
                throw .unreachable("iPhone kilidi açılınca güncellenir.")
            }
            return nil
        }
    }

    public static func connect(
        accountStore: any AccountSessionStore,
        deviceStore: any DeviceTokenStore,
        manual: URL? = nil,
        connector: MacConnector = StudioPathFinder.orderedConnector,
        session: URLSession = .shared
    ) async throws(PairedMac.Failure) -> Connection {
        let account = try accountSession(accountStore)
        let hasPairing = ((try? deviceStore.load()) ?? nil) != nil
        let plan = StudioPathPlan.make(account: account, hasPairing: hasPairing)
        switch plan {
        case .cloudOnly:
            guard let account else { throw .notPaired }
            return cloud(account, accountStore: accountStore, session: session)
        case .macThenCloud:
            // The Mac first; nothing goes to the cloud when it answers. A Mac that does not
            // (asleep, Studio closed, both phone switches off) is normal: the cloud, quietly.
            if let found = try? await PairedMac.connect(store: deviceStore, manual: manual, connector: connector, session: session) {
                return Connection(client: found.client, mode: .mac, name: found.credential.routes?.macName ?? found.credential.serverName)
            }
            guard let account else { throw .notPaired }
            var connection = cloud(account, accountStore: accountStore, session: session)
            connection.macOff = true
            return connection
        case .macOnly, .none:
            let found = try await PairedMac.connect(store: deviceStore, manual: manual, connector: connector, session: session)
            return Connection(client: found.client, mode: .mac, name: found.credential.routes?.macName ?? found.credential.serverName)
        }
    }

    private static func cloud(_ account: AccountSession, accountStore: any AccountSessionStore, session: URLSession) -> Connection {
        let client = APIClient(baseURL: account.serverURL, auth: AccountSessionAuth(store: accountStore), session: session)
        let surface = RoleSurface(access: account.effectiveAccess).kind
        return Connection(client: client, mode: .cloud, name: "Studio", surface: surface, macOff: surface == .owner)
    }

    /// The everyday stores of every target.
    public static func connect(container: StudioSharedContainer = .current, manual: URL? = nil) async throws(PairedMac.Failure) -> Connection {
        try await connect(
            accountStore: SharedAccountSessionStore.standard(container: container),
            deviceStore: SharedDeviceTokenStore.standard(container: container),
            manual: manual)
    }

    /// What the widget and the share sheet say while the owner's Mac is not connected.
    public static let macOffMessage = "Mac'e bağlı değil."

    /// The refusal an extension shows after a 401 (session ended / phone removed).
    public static func rejectedMessage(_ mode: ConnectionMode) -> String {
        mode == .cloud ? "Oturum süresi doldu. Studio'yu açıp yeniden giriş yap." : "Mac bu iPhone'u artık tanımıyor. Studio'yu açıp yeniden bağla."
    }
}
