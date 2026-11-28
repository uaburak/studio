import Foundation
import Security

/// How the widget, the share sheet and the background check reach Studio: the cloud account when
/// the phone is signed in (one https address, no search), else the paired Mac (`PairedMac`:
/// last address, LAN, tunnel; no Bonjour).
public enum StudioReach {
    public struct Connection: Sendable {
        public var client: APIClient
        public var mode: ConnectionMode
        /// What to call the other end ("Studio" for the cloud, the Mac's name when paired).
        public var name: String
        /// Whose interface the account has (the Mac pairing is the owner's). The extensions use
        /// the owner's routes: a customer gets nothing there (403), so they stay quiet for it.
        public var surface: AppSurface = .owner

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
        connector: MacConnector = MacConnector(localTimeout: .seconds(2), remoteTimeout: .seconds(6), remoteHeadStart: .milliseconds(800)),
        session: URLSession = .shared
    ) async throws(PairedMac.Failure) -> Connection {
        if let account = try accountSession(accountStore) {
            let client = APIClient(baseURL: account.serverURL, auth: AccountSessionAuth(store: accountStore), session: session)
            let surface = RoleSurface(access: account.effectiveAccess).kind
            return Connection(client: client, mode: .cloud, name: "Studio", surface: surface)
        }
        let found = try await PairedMac.connect(store: deviceStore, manual: manual, connector: connector, session: session)
        return Connection(client: found.client, mode: .mac, name: found.credential.routes?.macName ?? found.credential.serverName)
    }

    /// The everyday stores of every target.
    public static func connect(container: StudioSharedContainer = .current, manual: URL? = nil) async throws(PairedMac.Failure) -> Connection {
        try await connect(
            accountStore: SharedAccountSessionStore.standard(container: container),
            deviceStore: SharedDeviceTokenStore.standard(container: container),
            manual: manual)
    }

    /// The refusal an extension shows after a 401 (session ended / phone removed).
    public static func rejectedMessage(_ mode: ConnectionMode) -> String {
        mode == .cloud ? "Oturum süresi doldu. Studio'yu açıp yeniden giriş yap." : "Mac bu iPhone'u artık tanımıyor. Studio'yu açıp yeniden bağla."
    }
}
