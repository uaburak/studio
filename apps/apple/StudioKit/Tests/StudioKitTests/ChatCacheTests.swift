import Foundation
import Testing
@testable import StudioKit

/// Chats kept on the phone: an opened chat shows from disk at once (also offline) and its stream
/// resumes after the kept `seq`, so only what changed since comes from the server.
@Suite("Chats kept on disk")
struct ChatCacheTests {
    private static func tempDir() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("studio-chat-cache-\(UUID().uuidString)", isDirectory: true)
    }

    private static func snapshotObject() throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: Fixture.data("stream-conversation-snapshot")) as! [String: Any]
    }

    private static func frame(_ object: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
    }

    private static func snapshotState() throws -> ConversationState {
        guard case .snapshot(let snapshot) = try ConversationStreamMessage.decode(String(decoding: Fixture.data("stream-conversation-snapshot"), as: UTF8.self)) else {
            throw Fixture.FixtureError.missing("snapshot")
        }
        return ConversationState(snapshot: snapshot)
    }

    private static func service(dir: URL, connector: FakeConnector) -> (RemoteConversationService, StudioSync) {
        let client = APIClient(baseURL: URL(string: "https://\(uniqueHost())")!)
        let sync = StudioSync(client: client, store: LocalStore(directory: dir))
        let deps = StreamDependencies(connector: connector, pingInterval: nil, sleep: SleepRecorder().sleep, random: { 0.5 })
        return (RemoteConversationService(client: client, streamDependencies: deps, sync: sync), sync)
    }

    private static func after(_ url: URL) -> String? {
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "after" }?.value
    }

    @Test func aStateSurvivesTheRoundTrip() async throws {
        let state = try Self.snapshotState()
        let data = try StudioJSON.encoder().encode(state)
        let back = try StudioJSON.decoder().decode(ConversationState.self, from: data)
        #expect(back == state)
        // Milliseconds survive (they used to lose one: `.367` was written `.366`).
        for raw in ["2026-11-16T12:16:40.367Z", "2026-11-16T12:16:40.999Z", "2026-11-16T12:16:40.000Z"] {
            #expect(Timestamp.format(try #require(Timestamp.parse(raw))) == raw)
        }
    }

    @Test func aKeptChatOpensFromDiskWithoutPresenceAndTrimmed() async throws {
        let dir = Self.tempDir()
        let sync = StudioSync(client: APIClient(baseURL: URL(string: "https://x.test")!), store: LocalStore(directory: dir))
        var state = try Self.snapshotState()
        let template = state.messages[0]
        state.messages = (0..<(StudioSync.keptMessageLimit + 20)).map { index in
            var message = template
            message.id = String(format: "m%05d", index)
            return message
        }
        // The kept conversation list follows the chat's title.
        await sync.store.save(LocalStore.Snapshot(items: [state.conversation], syncToken: "s1.a"), SyncSpecs.conversations().key)
        state.conversation.title = "Yeni başlık"
        await sync.keepConversation(state)
        await sync.flushConversations()

        let relaunched = StudioSync(client: APIClient(baseURL: URL(string: "https://x.test")!), store: LocalStore(directory: dir))
        let kept = try #require(await relaunched.cachedConversation(state.conversation.id))
        #expect(kept.seq == state.seq)
        #expect(kept.presence == nil)
        #expect(kept.messages.count == StudioSync.keptMessageLimit)
        #expect(kept.messages.last?.id == state.messages.last?.id)
        #expect(kept.hasMoreMessages)
        #expect(await relaunched.cached(SyncSpecs.conversations())?.first?.title == "Yeni başlık")

        // Archived here: it leaves the phone.
        await relaunched.forgetConversation(state.conversation.id)
        #expect(await relaunched.cachedConversation(state.conversation.id) == nil)
        #expect(await relaunched.cached(SyncSpecs.conversations())?.isEmpty == true)
    }

    @Test func onlyTheMostRecentChatsAreKept() async throws {
        let sync = StudioSync(client: APIClient(baseURL: URL(string: "https://x.test")!), store: LocalStore(directory: Self.tempDir()))
        let base = try Self.snapshotState()
        let total = StudioSync.keptConversationLimit + 3
        for index in 0..<total {
            var state = base
            state.conversation.id = "c\(index)"
            await sync.keepConversation(state)
            await sync.flushConversations()
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(await sync.store.keys(prefix: "chat.").count == StudioSync.keptConversationLimit)
        #expect(await sync.cachedConversation("c0") == nil)
        #expect(await sync.cachedConversation("c2") == nil)
        #expect(await sync.cachedConversation("c3") != nil)
        #expect(await sync.cachedConversation("c\(total - 1)") != nil)
        // Signing out empties it, pending writes included.
        var late = base
        late.conversation.id = "late"
        await sync.keepConversation(late)
        await sync.clear()
        await sync.flushConversations()
        #expect(await sync.store.keys(prefix: "chat.").isEmpty)
    }

    /// First open: a snapshot, kept. Next open (a new launch): the kept chat at once, then the
    /// stream asks only for events after its seq; an update of an earlier message (an answered
    /// card, a finished streamed reply) is applied and kept too.
    @Test func theNextOpenResumesAfterTheKeptSeqAndFollowsUpdates() async throws {
        let dir = Self.tempDir()
        let object = try Self.snapshotObject()
        let conversationId = (object["conversation"] as! [String: Any])["id"] as! String
        let seq = object["seq"] as! Int

        let first = FakeConnector([.framesThenHang([try Self.frame(object)])])
        let (service, sync) = Self.service(dir: dir, connector: first)
        #expect(await service.keptConversation(conversationId) == nil)
        _ = await collect(service.observe(conversationId, startingFrom: nil)) { event, _ in
            if case .conversation = event { return true }
            return false
        }
        await sync.flushConversations()
        #expect(first.urls.count == 1)
        #expect(first.urls.first.flatMap(Self.after) == nil)

        // A new launch on the same folder.
        var messages = object["messages"] as! [[String: Any]]
        var updated = messages[messages.count - 1]
        updated["parts"] = [["type": "text", "text": "Plan hazır; görselleri sonra eklerim."]]
        let created: [String: Any] = [
            "id": "01a1e449-ffff-7000-8000-000000000001", "conversationId": conversationId, "role": "user",
            "status": "complete", "parts": [["type": "text", "text": "Teşekkürler"]],
            "createdAt": "2026-11-16T12:20:00.000Z", "updatedAt": "2026-11-16T12:20:00.000Z",
        ]
        messages.append(created)
        let frames = [
            try Self.frame(["type": "message.updated", "seq": seq + 1, "message": updated]),
            try Self.frame(["type": "message.created", "seq": seq + 2, "message": created]),
            try Self.frame(["type": "conversation.resumed", "seq": seq + 2, "replayed": 2, "presence": object["presence"]!]),
        ]
        let second = FakeConnector([.framesThenHang(frames)])
        let (relaunched, relaunchedSync) = Self.service(dir: dir, connector: second)
        let kept = try #require(await relaunched.keptConversation(conversationId))
        #expect(kept.seq == seq)
        #expect(kept.messages.count == 4)
        let events = await collect(relaunched.observe(conversationId, startingFrom: kept)) { event, _ in
            if case .conversation(let state) = event { return state.seq == seq + 2 && state.presence != nil }
            return false
        }
        await relaunchedSync.flushConversations()
        #expect(second.urls.count == 1)
        #expect(second.urls.first.flatMap(Self.after) == String(seq))
        let last = try #require(events.compactMap { if case .conversation(let s) = $0 { s } else { nil } }.last)
        #expect(last.messages.count == 5)
        #expect(last.messages[3].parts == [.text("Plan hazır; görselleri sonra eklerim.")])

        let onDisk = try #require(await relaunchedSync.cachedConversation(conversationId))
        #expect(onDisk.seq == seq + 2)
        #expect(onDisk.messages.map(\.id) == last.messages.map(\.id))
        #expect(onDisk.messages[3].parts == [.text("Plan hazır; görselleri sonra eklerim.")])
    }

    @Test func inMemoryServicesKeepNothing() async throws {
        let sample = SampleBackend()
        #expect(await sample.keptConversation("x") == nil)
    }
}
