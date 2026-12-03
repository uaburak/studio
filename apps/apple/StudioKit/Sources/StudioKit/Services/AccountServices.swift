import Foundation

/// Account defaults: other conformers keep compiling and say there is no account here.
extension StudioDataService {
    public func accountMe() async throws -> AccountMe {
        throw StudioAPIError.invalidConfiguration("Bu bağlantıda hesap yok.")
    }
    public func accountSessions() async throws -> [AccountSessionInfo] { [] }
    public func endAccountSession(_ id: EntityID) async throws {
        throw StudioAPIError.invalidConfiguration("Oturum bu bağlantıda kapatılamıyor.")
    }
    public func changePassword(current: String, new: String) async throws {
        throw StudioAPIError.invalidConfiguration("Parola bu bağlantıda değiştirilemiyor.")
    }
    public func signOut() async throws {}
    public func reauthenticate(password: String) async throws -> ReauthResult {
        throw StudioAPIError.invalidConfiguration("Bu bağlantıda hesap yok.")
    }
    public func deleteAccount(password: String) async throws {
        throw StudioAPIError.invalidConfiguration("Bu bağlantıda silinecek bir hesap yok.")
    }
}

extension RemoteStudioDataService {
    public func accountMe() async throws -> AccountMe { try await client.accountMe() }
    public func accountSessions() async throws -> [AccountSessionInfo] { try await client.accountSessions() }
    public func endAccountSession(_ id: EntityID) async throws { try await client.endAccountSession(id) }
    public func changePassword(current: String, new: String) async throws {
        try await client.changePassword(PasswordChange(currentPassword: current, newPassword: new))
    }
    public func signOut() async throws { try await client.logout() }
    public func reauthenticate(password: String) async throws -> ReauthResult { try await client.reauth(password: password) }
    public func deleteAccount(password: String) async throws { try await client.deleteAccount(password: password) }
}
