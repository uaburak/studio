import Foundation

/// Accounts (auth.ts): sign in, the session, step-up. `login` is public; the rest need the
/// session's bearer (`AccountSessionAuth`).
extension APIClient {
    /// `POST /api/auth/login`: 401 `unauthorized` ("Kullanıcı adı ya da parola hatalı."), 429 `rate_limited`.
    public func login(_ input: LoginRequest) async throws(StudioAPIError) -> SessionIssued {
        try await send(SessionIssued.self, .post, "/api/auth/login", body: input)
    }

    /// `GET /api/auth/me`.
    public func accountMe() async throws(StudioAPIError) -> AccountMe {
        try await get(AccountMe.self, "/api/auth/me")
    }

    /// `POST /api/auth/logout` (204): ends this session on the server.
    public func logout() async throws(StudioAPIError) {
        _ = try await data(for: try await makeRequest(.post, "/api/auth/logout", body: Data("{}".utf8)))
    }

    /// `GET /api/auth/sessions`: the account's live sessions, newest first.
    public func accountSessions() async throws(StudioAPIError) -> [AccountSessionInfo] {
        try await get(AccountSessionList.self, "/api/auth/sessions").items
    }

    /// `DELETE /api/auth/sessions/{id}` (204): end one of the account's sessions.
    public func endAccountSession(_ id: EntityID) async throws(StudioAPIError) {
        _ = try await data(for: try await makeRequest(.delete, "/api/auth/sessions/\(Self.enc(id))"))
    }

    /// `POST /api/auth/password` (204): every other session of the account ends; this one stays.
    /// A wrong current password answers 401 (not a dead session).
    public func changePassword(_ input: PasswordChange) async throws(StudioAPIError) {
        _ = try await data(for: try await makeRequest(.post, "/api/auth/password", body: try encode(input)))
    }

    /// `POST /api/auth/reauth`: the password checked again; sensitive actions are open for 10 minutes.
    public func reauth(password: String) async throws(StudioAPIError) -> ReauthResult {
        struct Body: Encodable { var password: String }
        return try await send(ReauthResult.self, .post, "/api/auth/reauth", body: Body(password: password))
    }
}

// MARK: - The owner's accounts (Ayarlar → Kullanıcılar ve roller)

/// Every account (`/api/users`): the owner, on the Mac or a phone connected to it (accounts
/// belong to the Mac; tests inject a stand-in). `owner` accounts are the Mac's alone (403 here).
public protocol UsersService: Sendable {
    func users() async throws -> [AccountUser]
    func createUser(_ input: UserCreate) async throws -> UserCreated
    func updateUser(id: EntityID, _ input: UserUpdate) async throws -> AccountUser
    func setUserPassword(id: EntityID, password: String) async throws -> AccountUser
    /// A new invite (also a password reset); earlier unused invites stop working.
    func inviteUser(id: EntityID) async throws -> UserWithInvite
    /// Deletes the account, its sessions, invites and brand links for good.
    func deleteUser(id: EntityID) async throws
}

extension APIClient: UsersService {
    public func users() async throws -> [AccountUser] {
        try await get(AccountUserList.self, "/api/users").items
    }

    public func createUser(_ input: UserCreate) async throws -> UserCreated {
        try await send(UserCreated.self, .post, "/api/users", body: input)
    }

    public func updateUser(id: EntityID, _ input: UserUpdate) async throws -> AccountUser {
        try await send(AccountUser.self, .patch, "/api/users/\(Self.enc(id))", body: input)
    }

    /// `POST /api/users/{id}/password`: the account's sessions end; the password is never kept.
    public func setUserPassword(id: EntityID, password: String) async throws -> AccountUser {
        try await send(AccountUser.self, .post, "/api/users/\(Self.enc(id))/password", body: UserPasswordSet(password: password))
    }

    public func inviteUser(id: EntityID) async throws -> UserWithInvite {
        try await send(UserWithInvite.self, .post, "/api/users/\(Self.enc(id))/invite")
    }

    public func deleteUser(id: EntityID) async throws {
        _ = try await data(for: try await makeRequest(.delete, "/api/users/\(Self.enc(id))"))
    }
}

/// The two fixed roles (the owner, on the Mac): what Admin and customer accounts may do.
public protocol RolesService: Sendable {
    func roles() async throws -> [Role]
    func updateRole(id: EntityID, permissions: RolePermissions) async throws -> Role
}

extension APIClient: RolesService {
    public func roles() async throws -> [Role] {
        try await get(RoleList.self, "/api/roles").items
    }

    public func updateRole(id: EntityID, permissions: RolePermissions) async throws -> Role {
        try await send(Role.self, .patch, "/api/roles/\(Self.enc(id))", body: RoleUpdate(permissions: permissions))
    }
}
