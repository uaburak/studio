import Foundation
import Synchronization

// client-chat.ts: a customer talks with the agency's agent about its brands; the agency (owner or
// the brand's Admin) reads and answers in the same conversation. The customer gets reduced shapes
// (no agent session, costs, tool names, plans or cards); hidden parts keep their index.

/// `ClientMessageAuthor`: who wrote a message, as the customer sees it.
public enum ClientMessageAuthor: String, OpenEnum {
    case client, agency, assistant
    case unknown

    public var label: String {
        switch self {
        case .client: "Sen"
        case .agency: "Ajans"
        case .assistant: "Studio"
        case .unknown: "Mesaj"
        }
    }
}

/// `ClientConversation`.
public struct ClientConversation: Codable, Sendable, Hashable, Identifiable {
    public var id: EntityID
    public var brandId: EntityID
    /// "" until the first message names it.
    public var title: String
    public var status: ConversationStatus
    /// The agent is writing an answer.
    public var agentBusy: Bool
    public var lastSeq: Int
    public var lastActivityAt: Date
    public var createdAt: Date

    public init(id: EntityID, brandId: EntityID, title: String = "", status: ConversationStatus = .active, agentBusy: Bool = false, lastSeq: Int = 0, lastActivityAt: Date, createdAt: Date) {
        self.id = id
        self.brandId = brandId
        self.title = title
        self.status = status
        self.agentBusy = agentBusy
        self.lastSeq = lastSeq
        self.lastActivityAt = lastActivityAt
        self.createdAt = createdAt
    }

    public var displayTitle: String { title.isEmpty ? "Yeni sohbet" : title }
}

/// `ClientConversationCreate`.
public struct ClientConversationCreate: Codable, Sendable, Equatable {
    public var brandId: EntityID
    public var title: String

    public init(brandId: EntityID, title: String = "") {
        self.brandId = brandId
        self.title = title
    }
}

/// `ClientMessagePart` (index-preserving). A part this build cannot read counts as hidden.
public enum ClientMessagePart: Sendable, Hashable, Codable {
    case text(String)
    case attachment(assetId: EntityID, kind: AssetKind, mimeType: String, filename: String?)
    case contentRef(contentId: EntityID, note: String?)
    case status(label: String, state: String, detail: String?)
    case error(String)
    case hidden

    private enum CodingKeys: String, CodingKey { case type, text, assetId, kind, mimeType, filename, contentId, note, label, state, detail, message }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "text": self = .text(try c.decode(String.self, forKey: .text))
        case "attachment":
            self = .attachment(
                assetId: try c.decode(EntityID.self, forKey: .assetId), kind: try c.decodeIfPresent(AssetKind.self, forKey: .kind) ?? .other,
                mimeType: try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "", filename: try c.decodeIfPresent(String.self, forKey: .filename))
        case "content_ref": self = .contentRef(contentId: try c.decode(EntityID.self, forKey: .contentId), note: try c.decodeIfPresent(String.self, forKey: .note))
        case "status":
            self = .status(label: try c.decode(String.self, forKey: .label), state: try c.decodeIfPresent(String.self, forKey: .state) ?? "done",
                           detail: try c.decodeIfPresent(String.self, forKey: .detail))
        case "error": self = .error(try c.decodeIfPresent(String.self, forKey: .message) ?? "")
        default: self = .hidden
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try c.encode("text", forKey: .type)
            try c.encode(text, forKey: .text)
        case .attachment(let assetId, let kind, let mimeType, let filename):
            try c.encode("attachment", forKey: .type)
            try c.encode(assetId, forKey: .assetId)
            try c.encode(kind, forKey: .kind)
            try c.encode(mimeType, forKey: .mimeType)
            try c.encodeIfPresent(filename, forKey: .filename)
        case .contentRef(let contentId, let note):
            try c.encode("content_ref", forKey: .type)
            try c.encode(contentId, forKey: .contentId)
            try c.encodeIfPresent(note, forKey: .note)
        case .status(let label, let state, let detail):
            try c.encode("status", forKey: .type)
            try c.encode(label, forKey: .label)
            try c.encode(state, forKey: .state)
            try c.encodeIfPresent(detail, forKey: .detail)
        case .error(let message):
            try c.encode("error", forKey: .type)
            try c.encode(message, forKey: .message)
        case .hidden:
            try c.encode("hidden", forKey: .type)
        }
    }

    public var isHidden: Bool { self == .hidden }
}

/// `ClientMessage`.
public struct ClientMessage: Codable, Sendable, Hashable, Identifiable {
    public var id: EntityID
    public var conversationId: EntityID
    public var author: ClientMessageAuthor
    public var status: MessageStatus
    public var parts: [ClientMessagePart]
    public var createdAt: Date

    public init(id: EntityID, conversationId: EntityID, author: ClientMessageAuthor, status: MessageStatus = .complete, parts: [ClientMessagePart], createdAt: Date) {
        self.id = id
        self.conversationId = conversationId
        self.author = author
        self.status = status
        self.parts = parts
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey { case id, conversationId, author, status, parts, createdAt }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(EntityID.self, forKey: .id)
        conversationId = try c.decode(EntityID.self, forKey: .conversationId)
        author = try c.decode(ClientMessageAuthor.self, forKey: .author)
        status = try c.decodeIfPresent(MessageStatus.self, forKey: .status) ?? .complete
        parts = try c.decode([Lossy].self, forKey: .parts).map(\.part)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
    }

    private struct Lossy: Decodable {
        var part: ClientMessagePart
        init(from decoder: any Decoder) throws { part = (try? ClientMessagePart(from: decoder)) ?? .hidden }
    }

    /// The text parts joined (previews, copy).
    public var plainText: String {
        parts.compactMap { if case .text(let text) = $0 { text } else { nil } }.joined(separator: "\n")
    }

    /// Nothing the customer can see (every part hidden, or none yet).
    public var isEmptyForDisplay: Bool { parts.allSatisfy(\.isHidden) && status != .streaming }
}

/// `ClientMessageCreate`.
public struct ClientMessageCreate: Codable, Sendable, Equatable {
    public var text: String
    public var attachmentAssetIds: [EntityID]
    public var clientMessageId: String?

    public init(text: String, attachmentAssetIds: [EntityID] = [], clientMessageId: String? = UUID().uuidString) {
        self.text = text
        self.attachmentAssetIds = attachmentAssetIds
        self.clientMessageId = clientMessageId
    }
}

/// `ClientMessageResult`.
public struct ClientMessageResult: Codable, Sendable, Equatable {
    public var message: ClientMessage
    public var agentReplying: Bool
    public var replayed: Bool

    public init(message: ClientMessage, agentReplying: Bool, replayed: Bool = false) {
        self.message = message
        self.agentReplying = agentReplying
        self.replayed = replayed
    }
}

/// `AgencyReplyCreate`: the agency answers a customer (no agent run starts).
public struct AgencyReplyCreate: Codable, Sendable, Equatable {
    public var text: String
    public var clientMessageId: String?

    public init(text: String, clientMessageId: String? = UUID().uuidString) {
        self.text = text
        self.clientMessageId = clientMessageId
    }
}

/// `ClientConversationSummary`: customer conversations waiting for the agency.
public struct ClientConversationSummary: Codable, Sendable, Equatable {
    public struct Waiting: Codable, Sendable, Hashable {
        public var conversationId: EntityID
        public var brandId: EntityID?
        public var title: String
        public var since: Date

        public init(conversationId: EntityID, brandId: EntityID?, title: String, since: Date) {
            self.conversationId = conversationId
            self.brandId = brandId
            self.title = title
            self.since = since
        }
    }

    public var waitingCount: Int
    public var waiting: [Waiting]

    public init(waitingCount: Int, waiting: [Waiting]) {
        self.waitingCount = waitingCount
        self.waiting = waiting
    }

    public static let empty = ClientConversationSummary(waitingCount: 0, waiting: [])

    public func isWaiting(_ conversationId: EntityID) -> Bool { waiting.contains { $0.conversationId == conversationId } }
}

// MARK: - Stream

/// `ClientConversationStreamMessage`.
public enum ClientConversationStreamMessage: Sendable, Equatable {
    case snapshot(seq: Int, conversation: ClientConversation, messages: [ClientMessage], hasMoreMessages: Bool, online: Bool)
    case resumed(seq: Int, replayed: Int, online: Bool)
    case messageCreated(seq: Int, ClientMessage)
    case messageUpdated(seq: Int, ClientMessage)
    case partAdded(seq: Int, messageId: EntityID, index: Int, part: ClientMessagePart)
    case partUpdated(seq: Int, messageId: EntityID, index: Int, part: ClientMessagePart)
    case textDelta(seq: Int, messageId: EntityID, index: Int, text: String)
    case conversationUpdated(seq: Int, ClientConversation)
    /// A stored event the customer does not see (or one this build cannot read): only the seq.
    case hidden(seq: Int)
    case presence(online: Bool)
    case pong

    public var seq: Int? {
        switch self {
        case .snapshot(let seq, _, _, _, _), .resumed(let seq, _, _): seq
        case .messageCreated(let seq, _), .messageUpdated(let seq, _), .conversationUpdated(let seq, _), .hidden(let seq): seq
        case .partAdded(let seq, _, _, _), .partUpdated(let seq, _, _, _), .textDelta(let seq, _, _, _): seq
        case .presence, .pong: nil
        }
    }

    private enum CodingKeys: String, CodingKey { case type, seq, conversation, messages, hasMoreMessages, online, replayed, message, messageId, index, part, text }

    /// Throws only for text that is not a JSON frame at all. A frame of an unknown type that has a
    /// seq is stepped past as hidden; one without a seq is a pong (ignored).
    public static func decode(_ text: String) throws -> ClientConversationStreamMessage {
        let data = Data(text.utf8)
        let decoder = StudioJSON.decoder()
        do {
            return try decoder.decode(Wire.self, from: data).message
        } catch {
            struct Probe: Decodable { var seq: Int? }
            let probe = try decoder.decode(Probe.self, from: data)
            if let seq = probe.seq, seq > 0 { return .hidden(seq: seq) }
            return .pong
        }
    }

    private struct Wire: Decodable {
        var message: ClientConversationStreamMessage

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let type = try c.decode(String.self, forKey: .type)
            func seq() throws -> Int { try c.decode(Int.self, forKey: .seq) }
            switch type {
            case "conversation.snapshot":
                message = .snapshot(
                    seq: try seq(), conversation: try c.decode(ClientConversation.self, forKey: .conversation),
                    messages: try c.decode([ClientMessage].self, forKey: .messages),
                    hasMoreMessages: try c.decodeIfPresent(Bool.self, forKey: .hasMoreMessages) ?? false,
                    online: try c.decodeIfPresent(Bool.self, forKey: .online) ?? false)
            case "conversation.resumed":
                message = .resumed(seq: try seq(), replayed: try c.decodeIfPresent(Int.self, forKey: .replayed) ?? 0, online: try c.decodeIfPresent(Bool.self, forKey: .online) ?? false)
            case "message.created": message = .messageCreated(seq: try seq(), try c.decode(ClientMessage.self, forKey: .message))
            case "message.updated": message = .messageUpdated(seq: try seq(), try c.decode(ClientMessage.self, forKey: .message))
            case "part.added", "part.updated":
                let part = (try? c.decode(ClientMessagePart.self, forKey: .part)) ?? .hidden
                let id = try c.decode(EntityID.self, forKey: .messageId)
                let index = try c.decode(Int.self, forKey: .index)
                message = type == "part.added"
                    ? .partAdded(seq: try seq(), messageId: id, index: index, part: part)
                    : .partUpdated(seq: try seq(), messageId: id, index: index, part: part)
            case "text.delta":
                message = .textDelta(seq: try seq(), messageId: try c.decode(EntityID.self, forKey: .messageId), index: try c.decode(Int.self, forKey: .index), text: try c.decode(String.self, forKey: .text))
            case "conversation.updated": message = .conversationUpdated(seq: try seq(), try c.decode(ClientConversation.self, forKey: .conversation))
            case "event.hidden": message = .hidden(seq: try seq())
            case "presence": message = .presence(online: try c.decodeIfPresent(Bool.self, forKey: .online) ?? false)
            case "pong": message = .pong
            default:
                throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown frame \(type)")
            }
        }
    }
}

/// One customer conversation as the screen shows it, built from the stream (the same reducer for
/// the snapshot, the resume and every event). Messages oldest first.
public struct ClientChatState: Sendable, Equatable {
    public var conversation: ClientConversation
    public var messages: [ClientMessage]
    public var seq: Int
    public var hasMoreMessages: Bool
    /// The agency's agent is online.
    public var online: Bool

    public init(conversation: ClientConversation, messages: [ClientMessage] = [], seq: Int = 0, hasMoreMessages: Bool = false, online: Bool = false) {
        self.conversation = conversation
        self.messages = messages
        self.seq = seq
        self.hasMoreMessages = hasMoreMessages
        self.online = online
    }

    /// What applying a frame gives: the new state, or `resync` (a seq gap: start over with a
    /// snapshot; should not happen).
    public enum Outcome: Sendable, Equatable {
        case state(ClientChatState?)
        case resync
    }

    /// `current` nil: only a snapshot starts a state.
    public static func apply(_ current: ClientChatState?, _ frame: ClientConversationStreamMessage) -> Outcome {
        if case .snapshot(let seq, let conversation, let messages, let hasMore, let online) = frame {
            return .state(ClientChatState(conversation: conversation, messages: messages, seq: seq, hasMoreMessages: hasMore, online: online))
        }
        guard var state = current else { return .state(nil) }
        switch frame {
        case .presence(let online):
            state.online = online
            return .state(state)
        case .pong:
            return .state(state)
        case .resumed(let seq, _, let online):
            state.seq = max(state.seq, seq)
            state.online = online
            return .state(state)
        default:
            break
        }
        guard let seq = frame.seq else { return .state(state) }
        // Already applied (a replay after a resume): nothing changes.
        if seq <= state.seq { return .state(state) }
        if seq != state.seq + 1 { return .resync }
        state.seq = seq
        switch frame {
        case .messageCreated(_, let message), .messageUpdated(_, let message):
            state.upsert(message)
        case .partAdded(_, let messageId, let index, let part), .partUpdated(_, let messageId, let index, let part):
            guard let at = state.messages.firstIndex(where: { $0.id == messageId }) else { break }
            var parts = state.messages[at].parts
            while parts.count < index { parts.append(.hidden) }
            if index < parts.count { parts[index] = part } else { parts.append(part) }
            state.messages[at].parts = parts
        case .textDelta(_, let messageId, let index, let text):
            guard let at = state.messages.firstIndex(where: { $0.id == messageId }) else { break }
            var parts = state.messages[at].parts
            if index < parts.count, case .text(let current) = parts[index] {
                parts[index] = .text(current + text)
            } else if index >= parts.count {
                while parts.count < index { parts.append(.hidden) }
                parts.append(.text(text))
            }
            state.messages[at].parts = parts
        case .conversationUpdated(_, let conversation):
            state.conversation = conversation
        default:
            break
        }
        return .state(state)
    }

    mutating func upsert(_ message: ClientMessage) {
        if let index = messages.firstIndex(where: { $0.id == message.id }) {
            messages[index] = message
        } else {
            messages.append(message)
            messages.sort { $0.createdAt < $1.createdAt }
        }
    }

    /// A message this phone just sent (the stream brings the same one; no duplicate).
    public mutating func insertSent(_ message: ClientMessage) { upsert(message) }

    /// Messages with something to show.
    public var visibleMessages: [ClientMessage] { messages.filter { !$0.isEmptyForDisplay } }
}

/// What a customer conversation feed emits.
public enum ClientChatFeedEvent: Sendable, Equatable {
    case state(LiveState)
    case chat(ClientChatState)
}

/// `GET /api/client/conversations/{id}/stream?after=` with the same reconnect and resume rules as
/// the owner's conversation stream.
public struct ClientConversationStream: Sendable {
    public var deps: StreamDependencies
    private let target: @Sendable (_ after: Int?) async throws -> (URL, [String: String])

    public init(deps: StreamDependencies = StreamDependencies(), target: @escaping @Sendable (_ after: Int?) async throws -> (URL, [String: String])) {
        self.deps = deps
        self.target = target
    }

    public init(client: APIClient, conversationId: EntityID, deps: StreamDependencies = .cloud()) {
        self.init(deps: deps) { after in
            let url = try client.clientConversationStreamURL(conversationId, after: after)
            return (url, try await client.authHeaders())
        }
    }

    public func events(startingFrom initial: ClientChatState? = nil) -> AsyncStream<ClientChatFeedEvent> {
        AsyncStream(bufferingPolicy: .bufferingNewest(512)) { continuation in
            let task = Task {
                await run(initial: initial) { continuation.yield($0) }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    func run(initial: ClientChatState?, emit: @escaping @Sendable (ClientChatFeedEvent) -> Void) async {
        let state = Mutex<ClientChatState?>(initial)
        let target = self.target
        await SocketLoop.run(
            deps: deps,
            target: {
                let after = state.withLock { $0.map(\.seq) }
                return try await target(after)
            },
            onState: { emit(.state($0)) },
            onFrame: { text in
                guard let frame = try? ClientConversationStreamMessage.decode(text) else { return .keepReading }
                let result = state.withLock { current -> (ClientChatState?, Bool, Bool) in
                    switch ClientChatState.apply(current, frame) {
                    case .resync:
                        current = nil
                        return (nil, false, true)
                    case .state(let next):
                        let changed = next != current
                        current = next ?? current
                        return (next, changed, false)
                    }
                }
                if result.2 { return .reconnect }
                if let next = result.0, result.1 { emit(.chat(next)) }
                return .keepReading
            })
    }
}

// MARK: - API

/// The agency's side of customer conversations (the owner and the brand's Admins).
public protocol AgencyClientChatService: Sendable {
    /// The customer conversations the account sees, most recently active first.
    func clientConversationList() async throws -> [Conversation]
    func clientConversationSummary() async throws -> ClientConversationSummary
    func agencyReply(conversationId: EntityID, text: String) async throws -> Message
    func markClientConversationRead(_ conversationId: EntityID) async throws -> Conversation
}

extension APIClient: AgencyClientChatService {
    public func clientConversationList() async throws -> [Conversation] {
        try await conversations(audience: .client)
    }

    public func agencyReply(conversationId: EntityID, text: String) async throws -> Message {
        try await agencyReply(conversationId: conversationId, AgencyReplyCreate(text: text))
    }
}

extension APIClient {
    // Customer side (`/api/client/conversations…`).

    public func clientConversations(brandId: EntityID? = nil) async throws(StudioAPIError) -> [ClientConversation] {
        try await all(ClientConversation.self, "/api/client/conversations", query: ["brandId": brandId], maxPages: 3)
    }

    public func createClientConversation(_ input: ClientConversationCreate) async throws(StudioAPIError) -> ClientConversation {
        try await send(ClientConversation.self, .post, "/api/client/conversations", body: input)
    }

    public func clientConversation(_ id: EntityID) async throws(StudioAPIError) -> ClientConversation {
        try await get(ClientConversation.self, "/api/client/conversations/\(Self.enc(id))")
    }

    /// Newest first (page backwards with `cursor`).
    public func clientMessages(conversationId: EntityID, limit: Int = 50, cursor: String? = nil) async throws(StudioAPIError) -> Page<ClientMessage> {
        try await get(Page<ClientMessage>.self, "/api/client/conversations/\(Self.enc(conversationId))/messages", query: ["limit": String(limit), "cursor": cursor])
    }

    public func sendClientMessage(conversationId: EntityID, _ input: ClientMessageCreate) async throws(StudioAPIError) -> ClientMessageResult {
        try await send(ClientMessageResult.self, .post, "/api/client/conversations/\(Self.enc(conversationId))/messages", body: input)
    }

    public func clientConversationStreamURL(_ id: EntityID, after: Int?) throws(StudioAPIError) -> URL {
        try webSocketURL("/api/client/conversations/\(Self.enc(id))/stream", query: ["after": after.map(String.init)])
    }

    // Agency side.

    /// `GET /api/conversations?audience=client|all`.
    public func conversations(audience: ConversationAudience?, brandId: EntityID? = nil, status: ConversationStatus? = .active) async throws(StudioAPIError) -> [Conversation] {
        try await all(Conversation.self, "/api/conversations", query: ["brandId": brandId, "status": status?.rawValue, "audience": audience?.rawValue])
    }

    /// `GET /api/conversations/client-summary`.
    public func clientConversationSummary() async throws(StudioAPIError) -> ClientConversationSummary {
        try await get(ClientConversationSummary.self, "/api/conversations/client-summary")
    }

    /// `POST /api/conversations/{id}/agency-reply`: the agency's own answer (no agent run).
    public func agencyReply(conversationId: EntityID, _ input: AgencyReplyCreate) async throws(StudioAPIError) -> Message {
        try await send(Message.self, .post, "/api/conversations/\(Self.enc(conversationId))/agency-reply", body: input)
    }

    /// `POST /api/conversations/{id}/client-read`: read without answering.
    public func markClientConversationRead(_ conversationId: EntityID) async throws(StudioAPIError) -> Conversation {
        try await send(Conversation.self, .post, "/api/conversations/\(Self.enc(conversationId))/client-read")
    }
}
