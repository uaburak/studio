import Foundation
import Testing
@testable import StudioKit

// The role audit of 2026-11-28: the extensions (widget, share sheet, background check) know whose
// interface the signed-in account has, and an Admin's one-line agent status reads the reduced
// presence (anonymous workers, no Mac name, jobs or queue).

private let token = "sus_" + String(repeating: "c", count: 43)

private func session(role: UserRole, access: AccessInfo?) -> AccountSession {
    AccountSession(token: token, serverURL: URL(string: "https://studio.example.com")!, userId: "u1", email: "a@b.com", name: "Ayşe",
                   role: role, expiresAt: Date().addingTimeInterval(86_400), access: access)
}

@Suite("Role audit")
struct RoleAuditTests {
    @Test func extensionsKnowTheAccountsSurface() async throws {
        for (role, expected) in [(UserRole.owner, AppSurface.owner), (.member, .admin), (.client, .client)] {
            let accounts = InMemoryAccountSessionStore(session(role: role, access: .fallback(role: role, brands: [AccessBrand(id: "b1", name: "Gituar")])))
            let found = try await StudioReach.connect(accountStore: accounts, deviceStore: InMemoryDeviceTokenStore(nil))
            #expect(found.mode == .cloud)
            #expect(found.surface == expected)
            #expect(found.usesStudioRoutes == (expected != .client))
        }
    }

    @Test func aRecordFromBeforeTheRoleModelFallsBackToItsRole() async throws {
        let accounts = InMemoryAccountSessionStore(session(role: .client, access: nil))
        let found = try await StudioReach.connect(accountStore: accounts, deviceStore: InMemoryDeviceTokenStore(nil))
        #expect(found.surface == .client)
        #expect(!found.usesStudioRoutes)
    }

    @Test func anUnknownRoleNeverGetsTheAgencysScreens() throws {
        let json = #"{"role":"auditor","roleLabel":"Denetçi","allBrands":false,"brands":[],"capabilities":["something.new"]}"#
        let access = try StudioJSON.decoder().decode(AccessInfo.self, from: Data(json.utf8))
        #expect(access.role == .unknown)
        #expect(RoleSurface(access: access).kind == .client)
        #expect(!RoleSurface(access: access).hasAgentChat)
        // Unless the server gives it the studio.
        let studio = AccessInfo(role: .unknown, allBrands: false, capabilities: [.studio])
        #expect(RoleSurface(access: studio).kind == .admin)
    }

    @Test func adminsAgentLineReadsTheReducedPresence() {
        let now = Date()
        let worker = ConnectedWorker(workerId: "worker-1", capabilities: ["chat.turn"], connectedAt: now, lastSeenAt: now)
        let ready = WorkerPresence(online: true, lastSeenAt: now, workers: [worker], currentJobs: [], queueLength: 0)
        #expect(AssistantStatus.agentLine(ready) == "Ajan hazır")
        let noChat = WorkerPresence(
            online: true, lastSeenAt: now,
            workers: [ConnectedWorker(workerId: "worker-1", capabilities: ["content.generate"], connectedAt: now, lastSeenAt: now)],
            currentJobs: [], queueLength: 0)
        #expect(AssistantStatus.agentLine(noChat) == "Ajan şu an sohbete cevap veremiyor")
        let offline = WorkerPresence(online: false, lastSeenAt: nil, workers: [], currentJobs: [], queueLength: 0)
        #expect(AssistantStatus.agentLine(offline) == "Ajan şu an çevrimdışı; mesajlar sırada bekler")
        #expect(AssistantStatus.agentLine(nil) == "Bağlanılıyor")
        // Never the owner's machine or queue.
        #expect(!AssistantStatus.agentLine(ready).contains("Mac"))
    }

    @Test func reducedPresenceStillLetsChatTurnsRun() throws {
        // What the server sends an Admin (lib/presence-scope.ts): anonymous workers, readiness only.
        let json = #"""
        {"online":true,"lastSeenAt":"2026-11-28T10:00:00.000Z","workers":[{"workerId":"worker-1","capabilities":["chat.turn"],"concurrency":1,"connectedAt":"2026-11-28T10:00:00.000Z","lastSeenAt":"2026-11-28T10:00:00.000Z","draining":false}],"currentJobs":[],"queueLength":0,"claude":{"status":"signed_in","email":null,"plan":null,"cliVersion":null,"loginUrl":null,"detail":null,"checkedAt":"2026-11-28T10:00:00.000Z"}}
        """#
        let presence = try StudioJSON.decoder().decode(WorkerPresence.self, from: Data(json.utf8))
        #expect(presence.canRun(.chatTurn))
        #expect(AssistantStatus.isAvailable(.sonnet, presence: presence))
    }
}
