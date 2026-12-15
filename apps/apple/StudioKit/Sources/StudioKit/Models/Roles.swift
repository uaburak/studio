import Foundation

/// Roles (2026-12-14, Ayarlar → Kullanıcılar ve roller; contract roles.ts): two fixed roles, Admin
/// (`member` accounts) and Müşteri (`client` accounts), whose permissions say, area by area, what
/// an account may do. The owner (Süper admin) may do everything.
public enum RoleKind: String, Codable, Sendable, CaseIterable {
    case member
    case client

    public var accountRole: UserRole { self == .member ? .member : .client }
    /// The fixed role's id (migration 0190).
    public var roleId: EntityID { self == .member ? "role-admin" : "role-client" }
}

public enum PermissionAction: String, Codable, Sendable, CaseIterable {
    case view, create, edit, publish, delete
}

/// One row of the permissions table (Ayarlar → Kullanıcılar ve roller; contract roles.ts
/// `SIMPLE_PERMISSIONS`): the area actions it stands for on each role. A role without the row
/// shows "—".
public struct SimplePermission: Sendable, Equatable {
    public let id: String
    public let label: String
    public let detail: String?
    public let member: [String: [PermissionAction]]?
    public let client: [String: [PermissionAction]]?

    public func covered(_ kind: RoleKind) -> [String: [PermissionAction]]? {
        kind == .member ? member : client
    }

    private static let crud: [PermissionAction] = [.view, .create, .edit, .delete]

    public static let all: [SimplePermission] = [
        .init(id: "posts.view", label: "Postları ve takvimi görme", detail: nil,
              member: ["posts": [.view], "plans": [.view]], client: ["posts": [.view]]),
        .init(id: "posts.write", label: "Post ve plan oluşturma, düzenleme, silme", detail: nil,
              member: ["posts": [.create, .edit, .delete], "plans": [.create, .edit, .delete]], client: nil),
        .init(id: "posts.publish", label: "Onaylama, zamanlama, yayınlama", detail: "Müşteri için: paylaşılan postu onaylama",
              member: ["posts": [.publish], "plans": [.publish]], client: ["posts": [.publish]]),
        .init(id: "posts.changes", label: "Değişiklik isteme", detail: nil, member: nil, client: ["posts": [.edit]]),
        .init(id: "chat", label: "Sohbet", detail: "Admin: sohbet ajanı ve üretim işleri · Müşteri: ajansla yazışma",
              member: ["chat": crud], client: ["chat": [.view, .create]]),
        .init(id: "media", label: "Medya ve dosya yükleme", detail: nil,
              member: ["media": crud], client: ["uploads": [.view, .create]]),
        .init(id: "comments", label: "Yorumlar ve notlar", detail: nil,
              member: ["comments": crud], client: ["comments": [.view, .create]]),
        .init(id: "brand", label: "Marka ayarları", detail: "Marka kiti, ürünler, beceriler, şablonlar",
              member: ["brand": crud], client: nil),
        .init(id: "accounts", label: "Sosyal hesaplar", detail: nil, member: ["accounts": crud], client: nil),
        .init(id: "performance", label: "Performansı görme", detail: nil,
              member: ["performance": [.view]], client: ["performance": [.view]]),
    ]
}

/// Area id → the actions allowed there.
public typealias RolePermissions = [String: [PermissionAction]]

public enum Permissions {
    public static func allows(_ permissions: RolePermissions, _ area: String, _ action: PermissionAction) -> Bool {
        permissions[area]?.contains(action) ?? false
    }

    /// nil: the row does not exist for the role; else whether every action it covers is allowed.
    public static func allowed(_ permissions: RolePermissions, kind: RoleKind, _ row: SimplePermission) -> Bool? {
        guard let covered = row.covered(kind) else { return nil }
        return covered.allSatisfy { area, actions in actions.allSatisfy { allows(permissions, area, $0) } }
    }

    /// The permissions with every action of the row added (on) or removed (off); the server keeps
    /// the areas' order.
    public static func set(_ permissions: RolePermissions, kind: RoleKind, _ row: SimplePermission, on: Bool) -> RolePermissions {
        guard let covered = row.covered(kind) else { return permissions }
        var next = permissions
        for (area, actions) in covered {
            var have = next[area] ?? []
            for action in actions {
                if on, !have.contains(action) { have.append(action) }
                if !on { have.removeAll { $0 == action } }
            }
            next[area] = have.isEmpty ? nil : have
        }
        return next
    }
}

/// `Role`.
public struct Role: Codable, Sendable, Equatable, Identifiable {
    public var id: EntityID
    public var name: String
    public var description: String
    public var kind: RoleKind
    public var system: Bool
    public var permissions: RolePermissions
    public var userCount: Int
    public var createdAt: Date
    public var updatedAt: Date

    public init(id: EntityID, name: String, description: String = "", kind: RoleKind, system: Bool = false,
                permissions: RolePermissions = [:], userCount: Int = 0, createdAt: Date, updatedAt: Date) {
        self.id = id
        self.name = name
        self.description = description
        self.kind = kind
        self.system = system
        self.permissions = permissions
        self.userCount = userCount
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, description, kind, system, permissions, userCount, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(EntityID.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        kind = try c.decode(RoleKind.self, forKey: .kind)
        system = try c.decodeIfPresent(Bool.self, forKey: .system) ?? false
        // Unknown actions (a newer server) are skipped, not fatal.
        let raw = try c.decodeIfPresent([String: [String]].self, forKey: .permissions) ?? [:]
        permissions = raw.mapValues { $0.compactMap(PermissionAction.init(rawValue:)) }
        userCount = try c.decodeIfPresent(Int.self, forKey: .userCount) ?? 0
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        updatedAt = try c.decode(Date.self, forKey: .updatedAt)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(description, forKey: .description)
        try c.encode(kind, forKey: .kind)
        try c.encode(system, forKey: .system)
        try c.encode(permissions.mapValues { $0.map(\.rawValue) }, forKey: .permissions)
        try c.encode(userCount, forKey: .userCount)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct RoleList: Codable, Sendable, Equatable {
    public var items: [Role]
    public init(items: [Role]) { self.items = items }
}

/// `RoleUpdate`: the role's whole permission set.
public struct RoleUpdate: Encodable, Sendable, Equatable {
    public var permissions: RolePermissions

    public init(permissions: RolePermissions) { self.permissions = permissions }

    private enum CodingKeys: String, CodingKey { case permissions }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(permissions.mapValues { $0.map(\.rawValue) }, forKey: .permissions)
    }
}
