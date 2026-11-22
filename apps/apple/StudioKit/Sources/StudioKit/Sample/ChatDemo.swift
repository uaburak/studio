import Foundation

// The chat demo ("/demo" or "/test" in a new chat): a test conversation that builds itself, one
// step every two seconds, from `ChatDemoScript.json` — the same data-only script the Mac plays
// (apps/desktop/src/renderer/features/chat-demo). Nothing reaches the API: `ChatDemoService` is a
// `ConversationService` whose "server" is `ChatDemoEngine`, which turns the script's agent steps
// into ordinary conversation stream frames (decoded with `ConversationStreamMessage.decode` and
// reduced with `ConversationState.apply`, exactly like the socket's), and answers the chat's calls
// (send, answers, consent, plan, approvals, cancel) locally. The script's `about` lists every
// part and card kind it covers.

// MARK: - Script

public struct ChatDemoImage: Sendable, Hashable {
    public var id: EntityID
    public var title: String
    /// Gradient colours, `#RRGGBB`.
    public var from: String
    public var to: String
    public var width: Int
    public var height: Int
    public var filename: String
}

/// One step of the script (the raw JSON object, read through typed accessors).
public struct ChatDemoStep: Sendable, Hashable {
    public let raw: JSONValue

    public init(_ raw: JSONValue) { self.raw = raw }

    /// `do`: connection, presence, user, run, reply, part, set, stream, plan, planGeneration,
    /// system, pick, other, type, next, send, skip, consent, acceptPlan, approve, retry, stop.
    public var kind: String { raw["do"]?.stringValue ?? "" }
    /// Steps the simulated user plays (typing, answering cards, pressing buttons).
    public static let userKinds: Set<String> = [
        "user", "pick", "other", "type", "next", "send", "skip", "consent", "acceptPlan", "approve", "retry", "stop",
    ]
    public var isUserStep: Bool { Self.userKinds.contains(kind) }

    public var text: String? { raw["text"]?.stringValue }
    public var key: String? { raw["key"]?.stringValue }
    public var part: JSONValue? { raw["part"] }
    public var status: String? { raw["status"]?.stringValue }
    public var state: String? { raw["state"]?.stringValue }
    public var id: String? { raw["id"]?.stringValue }
    public var online: Bool? { Self.bool(raw["online"]) }
    public var allow: Bool? { Self.bool(raw["allow"]) }
    public var generate: Bool? { Self.bool(raw["generate"]) }
    public var pick: Int? { raw["pick"]?.doubleValue.map { Int($0) } }
    public var chunks: Int { max(1, raw["chunks"]?.doubleValue.map { Int($0) } ?? 4) }
    public var options: [String] { Self.strings(raw["options"]) }
    public var attach: [String] { Self.strings(raw["attach"]) }

    private static func bool(_ value: JSONValue?) -> Bool? {
        if case .bool(let b) = value { return b }
        return nil
    }

    private static func strings(_ value: JSONValue?) -> [String] {
        if case .array(let list) = value { return list.compactMap(\.stringValue) }
        return []
    }
}

public struct ChatDemoScript: Sendable {
    public let stepMs: Int
    public let conversationId: EntityID
    public let brandId: EntityID
    public let title: String
    public let createdAt: String
    public let images: [ChatDemoImage]
    /// `{ id, slug, label, imageAssetId, detail }`.
    public let products: [JSONValue]
    public let plans: [JSONValue]
    public let approvals: [JSONValue]
    public let steps: [ChatDemoStep]

    public init(json data: Data) throws {
        let root = try StudioJSON.decoder().decode(JSONValue.self, from: data)
        func list(_ key: String) -> [JSONValue] {
            if case .array(let items) = root[key] { return items }
            return []
        }
        stepMs = root["stepMs"]?.doubleValue.map { Int($0) } ?? 2000
        conversationId = root["conversation"]?["id"]?.stringValue ?? "demo-conversation"
        brandId = root["conversation"]?["brandId"]?.stringValue ?? "demo-brand"
        title = root["conversation"]?["title"]?.stringValue ?? "Test senaryosu"
        createdAt = root["createdAt"]?.stringValue ?? "2026-11-22T09:00:00.000Z"
        images = list("images").map { image in
            ChatDemoImage(
                id: image["id"]?.stringValue ?? "",
                title: image["title"]?.stringValue ?? "",
                from: image["from"]?.stringValue ?? "#888888",
                to: image["to"]?.stringValue ?? "#333333",
                width: image["width"]?.doubleValue.map { Int($0) } ?? 400,
                height: image["height"]?.doubleValue.map { Int($0) } ?? 500,
                filename: image["filename"]?.stringValue ?? "gorsel.png")
        }
        products = list("products")
        plans = list("plans")
        approvals = list("approvals")
        steps = list("steps").map(ChatDemoStep.init)
    }

    /// The script bundled with StudioKit (shared with the Mac).
    public static func bundled() throws -> ChatDemoScript {
        guard let url = Bundle.module.url(forResource: "ChatDemoScript", withExtension: "json") else {
            throw StudioAPIError.invalidConfiguration("ChatDemoScript.json is missing")
        }
        return try ChatDemoScript(json: Data(contentsOf: url))
    }

    /// "/demo" or "/test" (alone) in a new chat starts the demo instead of sending.
    public static func isCommand(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return t == "/demo" || t == "/test"
    }

    public static let idPrefix = "demo-"

    /// Ids of the demo's records (nothing with such an id exists on the server).
    public static func isDemoID(_ id: String?) -> Bool { id?.hasPrefix(idPrefix) ?? false }

    /// Every part type and card kind the steps show (`question:single`, `consent:pending:install_tool`…).
    public var coveredKinds: Set<String> {
        var kinds: Set<String> = []
        for step in steps {
            if step.kind == "stream" { kinds.insert("text") }
            guard step.kind == "part" || step.kind == "set", let part = step.part, let type = part["type"]?.stringValue else { continue }
            switch type {
            case "consent": kinds.insert("consent:\(part["state"]?.stringValue ?? ""):\(part["tool"]?.stringValue ?? "")")
            case "question": kinds.insert("question:\(part["mode"]?.stringValue ?? "")")
            case "progress": kinds.insert(part["stepId"]?.stringValue == "thinking" ? "progress:thinking" : "progress:plan")
            default: kinds.insert(type)
            }
        }
        return kinds
    }
}

public enum ChatDemoApprovalDecision: Sendable, Equatable {
    case approve(assetId: EntityID?)
    case reject
    case regenerate
}

// MARK: - Engine

/// The demo's local "server" (a value: tests drive it directly). Every change becomes a stream
/// frame applied with the real reducer; `drain()` hands the feed events to the service.
public struct ChatDemoEngine: Sendable {
    public let script: ChatDemoScript
    public private(set) var state: ConversationState
    public private(set) var live: LiveState = .connecting(attempt: 1)
    public private(set) var approvals: [EntityID: ApprovalRequest] = [:]
    /// Every call the chat made to this local server, in order.
    public private(set) var calls: [String] = []
    /// Pictures the next send attaches when it brings none (a "user" step's `attach`: the iPhone
    /// composer cannot attach the demo's local files).
    public var pendingAttachments: [EntityID] = []

    private var events: [ConversationFeedEvent] = []
    private var changedApprovals: [ApprovalRequest] = []
    private var counter = 0
    private var reply: EntityID?
    private var keys: [String: Int] = [:]
    private var queue: [OutgoingMessage] = []
    private var lastUser: OutgoingMessage?
    private var card: CardDraft?
    private let now: @Sendable () -> Date

    private struct Draft: Sendable {
        var optionIds: [String] = []
        var text = ""
        var skipped = false
    }

    private struct CardDraft: Sendable {
        var messageId: EntityID
        var page = 0
        var drafts: [String: Draft] = [:]
    }

    public init(script: ChatDemoScript, now: @escaping @Sendable () -> Date = { Date() }) {
        self.script = script
        self.now = now
        let at = Timestamp.format(now())
        let snapshot: JSONValue = .object([
            "type": .string("conversation.snapshot"),
            "seq": .number(0),
            "conversation": .object([
                "id": .string(script.conversationId),
                "brandId": .string(script.brandId),
                "title": .string(script.title),
                "status": .string("active"),
                "activeRunId": .null,
                "lastSeq": .number(0),
                "agentSession": .null,
                "lastActivityAt": .string(at),
                "createdAt": .string(at),
                "updatedAt": .string(at),
            ]),
            "messages": .array([]),
            "hasMoreMessages": .bool(false),
            "activeRun": .null,
            "plans": .array([]),
            "aliases": .array([]),
            "presence": Self.presence(online: true, at: at),
        ])
        guard let frame = Self.decodeFrame(snapshot), case .snapshot(let s) = frame else {
            preconditionFailure("chat demo snapshot does not decode")
        }
        state = ConversationState(snapshot: s)
        for raw in script.approvals {
            if let approval: ApprovalRequest = Self.decode(raw) { approvals[approval.id] = approval }
        }
    }

    /// Feed events since the last call.
    public mutating func drain() -> [ConversationFeedEvent] {
        defer { events = [] }
        return events
    }

    /// Approval requests changed since the last call.
    public mutating func drainApprovals() -> [ApprovalRequest] {
        defer { changedApprovals = [] }
        return changedApprovals
    }

    // MARK: JSON

    static func json<T: Encodable>(_ value: T) -> JSONValue {
        guard let data = try? StudioJSON.encoder().encode(value),
              let json = try? StudioJSON.decoder().decode(JSONValue.self, from: data)
        else { return .null }
        return json
    }

    static func decode<T: Decodable>(_ json: JSONValue) -> T? {
        guard let data = try? StudioJSON.encoder().encode(json) else { return nil }
        return try? StudioJSON.decoder().decode(T.self, from: data)
    }

    static func decodeFrame(_ json: JSONValue) -> ConversationStreamMessage? {
        guard let data = try? StudioJSON.encoder().encode(json), let text = String(data: data, encoding: .utf8) else { return nil }
        return try? ConversationStreamMessage.decode(text)
    }

    static func presence(online: Bool, at: String) -> JSONValue {
        .object([
            "online": .bool(online),
            "lastSeenAt": .string(at),
            "workers": .array(online ? [.object([
                "workerId": .string("demo-mac"),
                "capabilities": .array([.string("chat.turn")]),
                "concurrency": .number(1),
                "connectedAt": .string(at),
                "lastSeenAt": .string(at),
                "draining": .bool(false),
            ])] : []),
            "currentJobs": .array([]),
            "queueLength": .number(0),
        ])
    }

    private var stamp: String { Timestamp.format(now()) }

    private mutating func nextId(_ kind: String) -> EntityID {
        counter += 1
        return "demo-\(kind)-\(counter)"
    }

    private mutating func push(_ frame: JSONValue) {
        guard let message = Self.decodeFrame(frame), let next = ConversationState.apply(state, message) else { return }
        state = next
        events.append(.conversation(state))
    }

    /// A sequenced event (the next seq).
    private mutating func event(_ fields: [String: JSONValue]) {
        var frame = fields
        frame["seq"] = .number(Double(state.seq + 1))
        push(.object(frame))
    }

    private func message(_ id: EntityID) -> Message? { state.messages.first { $0.id == id } }

    // MARK: Agent steps

    /// Play one of the script's agent steps (user steps: `playUser`).
    public mutating func playAgent(_ step: ChatDemoStep) {
        switch step.kind {
        case "connection":
            switch step.state {
            case "live": live = .live
            case "waiting": live = .waiting(failures: 1, retryIn: .seconds(2))
            case "polling": live = .polling
            default: live = .connecting(attempt: 1)
            }
            events.append(.state(live))
        case "presence":
            push(.object(["type": .string("presence"), "presence": Self.presence(online: step.online ?? true, at: stamp)]))
        case "run":
            setRun(step.status ?? "running")
        case "reply":
            if step.status == "streaming" { startReply() } else { endReply(step.status ?? "complete") }
        case "part":
            if let key = step.key, let part = step.part { addPart(key, part) }
        case "set":
            if let key = step.key, let part = step.part { setPart(key, part) }
        case "stream":
            if let key = step.key, let text = step.text { streamText(key, text) }
        case "plan":
            if let id = step.id { showPlan(id) }
        case "planGeneration":
            if let id = step.id { _ = setGeneration(id, status: step.status ?? "running") }
        case "system":
            let message = newMessage(role: "system", status: "complete", parts: [.object(["type": .string("text"), "text": .string(step.text ?? "")])], runId: nil)
            event(["type": .string("message.created"), "message": message])
        default:
            break
        }
    }

    private mutating func newMessage(role: String, status: String, parts: [JSONValue], runId: EntityID?) -> JSONValue {
        let at = stamp
        return .object([
            "id": .string(nextId("message")),
            "conversationId": .string(script.conversationId),
            "role": .string(role),
            "status": .string(status),
            "runId": runId.map(JSONValue.string) ?? .null,
            "parts": .array(parts),
            "mentions": .array([]),
            "entityMentions": .array([]),
            "createdAt": .string(at),
            "updatedAt": .string(at),
        ])
    }

    private mutating func newRun(_ status: String) -> JSONValue {
        let at = stamp
        let trigger = state.messages.last { $0.role == .user }?.id ?? "demo-none"
        return .object([
            "id": .string(nextId("run")),
            "conversationId": .string(script.conversationId),
            "triggerMessageId": .string(trigger),
            "jobId": .null,
            "status": .string(status),
            "attempt": .number(status == "running" ? 1 : 0),
            "model": .null,
            "effort": .null,
            "usage": .null,
            "error": .null,
            "createdAt": .string(at),
            "updatedAt": .string(at),
            "startedAt": status == "running" ? .string(at) : .null,
            "finishedAt": .null,
        ])
    }

    private mutating func setRun(_ status: String) {
        let active = state.activeRun
        if status == "queued" || status == "running" {
            if active?.status.rawValue == status { return }
            if let active {
                var run = Self.json(active)
                run = Self.merge(run, ["status": .string(status), "attempt": .number(1), "startedAt": status == "running" ? .string(stamp) : .null, "updatedAt": .string(stamp)])
                event(["type": .string("run.updated"), "run": run])
            } else {
                event(["type": .string("run.updated"), "run": newRun(status)])
            }
            return
        }
        guard let active else { return }
        let run = Self.merge(Self.json(active), ["status": .string(status), "updatedAt": .string(stamp), "finishedAt": .string(stamp)])
        event(["type": .string("run.updated"), "run": run])
        if let next = queue.first {
            queue.removeFirst()
            _ = send(next)
        }
    }

    static func merge(_ value: JSONValue, _ fields: [String: JSONValue]) -> JSONValue {
        guard case .object(var object) = value else { return value }
        for (key, field) in fields { object[key] = field }
        return .object(object)
    }

    private mutating func startReply() {
        let message = newMessage(role: "assistant", status: "streaming", parts: [], runId: state.activeRun?.id)
        reply = message["id"]?.stringValue
        keys = [:]
        event(["type": .string("message.created"), "message": message])
    }

    private mutating func endReply(_ status: String) {
        guard let reply, let message = message(reply), message.status == .streaming else { return }
        event(["type": .string("message.updated"), "message": Self.merge(Self.json(message), ["status": .string(status), "updatedAt": .string(stamp)])])
    }

    private mutating func replyId() -> EntityID {
        if let reply, message(reply) != nil { return reply }
        startReply()
        return reply ?? ""
    }

    private mutating func addPart(_ key: String, _ part: JSONValue) {
        let id = replyId()
        let index = message(id)?.parts.count ?? 0
        keys[key] = index
        event(["type": .string("part.added"), "messageId": .string(id), "index": .number(Double(index)), "part": part])
    }

    private mutating func setPart(_ key: String, _ part: JSONValue) {
        guard let index = keys[key], let reply else { return addPart(key, part) }
        event(["type": .string("part.updated"), "messageId": .string(reply), "index": .number(Double(index)), "part": part])
    }

    /// Grow the reply's text part `key` (a new part the first time).
    public mutating func streamText(_ key: String, _ text: String) {
        guard !text.isEmpty else { return }
        let id = replyId()
        let index: Int
        if let known = keys[key] {
            index = known
        } else {
            index = message(id)?.parts.count ?? 0
            keys[key] = index
        }
        event(["type": .string("text.delta"), "messageId": .string(id), "index": .number(Double(index)), "text": .string(text)])
    }

    private mutating func showPlan(_ id: EntityID) {
        guard let plan = script.plans.first(where: { $0["id"]?.stringValue == id }) else { return }
        let next = Self.merge(plan, ["runId": state.activeRun.map { .string($0.id) } ?? .null, "updatedAt": .string(stamp)])
        event(["type": .string("plan.updated"), "plan": next])
    }

    private mutating func setGeneration(_ id: EntityID, status: String) -> Plan? {
        guard let plan = state.plan(id: id), case .object(var object) = Self.json(plan), case .array(let items) = object["items"] else { return nil }
        object["items"] = .array(items.map { item in
            guard item["status"]?.stringValue == "accepted", item["generate"] != .bool(false), let itemId = item["id"]?.stringValue else { return item }
            return Self.merge(item, ["generation": .object(["jobId": .string("demo-job-\(itemId)"), "status": .string(status), "error": .null])])
        })
        object["updatedAt"] = .string(stamp)
        event(["type": .string("plan.updated"), "plan": .object(object)])
        return state.plan(id: id)
    }

    // MARK: The API the chat calls

    public mutating func send(_ outgoing: OutgoingMessage) -> UserMessageResult {
        calls.append("send")
        lastUser = outgoing
        let text = outgoing.text.trimmingCharacters(in: .whitespacesAndNewlines)
        var attachments = outgoing.attachments
        if attachments.isEmpty {
            attachments = pendingAttachments.map { OutgoingAttachment(assetId: $0, alias: nil) }
        }
        pendingAttachments = []
        let messageId = nextId("message")
        var parts: [JSONValue] = text.isEmpty ? [] : [.object(["type": .string("text"), "text": .string(text)])]
        var added: [JSONValue] = []
        var known = state.aliases
        for attachment in attachments {
            let image = script.images.first { $0.id == attachment.assetId }
            let alias: (id: EntityID, name: String)
            if let existing = known.first(where: { $0.assetId == attachment.assetId }) {
                alias = (existing.id, existing.alias)
            } else {
                let used = Set(known.map(\.alias)).union(added.compactMap { $0["alias"]?.stringValue })
                var name = attachment.alias ?? "image"
                var n = 1
                while used.contains(name) {
                    name = "image-\(n)"
                    n += 1
                }
                let at = stamp
                let id = nextId("alias")
                let raw: JSONValue = .object([
                    "id": .string(id), "conversationId": .string(script.conversationId), "alias": .string(name),
                    "previousAliases": .array([]), "assetId": .string(attachment.assetId), "kind": .string("image"),
                    "mimeType": .string("image/png"), "width": image.map { .number(Double($0.width)) } ?? .null,
                    "height": image.map { .number(Double($0.height)) } ?? .null, "filename": image.map { .string($0.filename) } ?? .null,
                    "contentPath": .string("/api/assets/\(attachment.assetId)/content"), "messageId": .string(messageId),
                    "createdAt": .string(at), "updatedAt": .string(at),
                ])
                added.append(raw)
                if let decoded: ConversationAlias = Self.decode(raw) { known.append(decoded) }
                alias = (id, name)
            }
            parts.append(.object([
                "type": .string("attachment"), "assetId": .string(attachment.assetId), "kind": .string("image"),
                "mimeType": .string("image/png"), "width": image.map { .number(Double($0.width)) } ?? .null,
                "height": image.map { .number(Double($0.height)) } ?? .null, "filename": image.map { .string($0.filename) } ?? .null,
                "alias": .string(alias.name), "aliasId": .string(alias.id),
            ]))
        }
        if !added.isEmpty {
            event(["type": .string("conversation.updated"), "conversation": Self.json(state.conversation), "aliases": .array(added)])
        }
        let mentions = MentionText.resolve(text, aliases: state.aliases.map(MentionText.Target.init))
        let at = stamp
        let message: JSONValue = .object([
            "id": .string(messageId), "conversationId": .string(script.conversationId), "role": .string("user"),
            "status": .string("complete"), "runId": .null, "parts": .array(parts), "mentions": Self.json(mentions),
            "entityMentions": .array(entityMentions(text)), "createdAt": .string(at), "updatedAt": .string(at),
        ])
        event(["type": .string("message.created"), "message": message])
        event(["type": .string("run.updated"), "run": newRun("queued")])
        let result: JSONValue = .object(["message": message, "run": Self.json(state.activeRun), "replayed": .bool(false)])
        guard let decoded: UserMessageResult = Self.decode(result) else {
            preconditionFailure("chat demo send result does not decode")
        }
        return decoded
    }

    /// `@slug` of the script's products, in text order (UTF-16 offsets, like the server).
    private func entityMentions(_ text: String) -> [JSONValue] {
        let ns = text as NSString
        var found: [(Int, JSONValue)] = []
        for product in script.products {
            guard let slug = product["slug"]?.stringValue, let id = product["id"]?.stringValue else { continue }
            let token = "@\(slug)"
            var from = 0
            while from < ns.length {
                let range = ns.range(of: token, range: NSRange(location: from, length: ns.length - from))
                if range.location == NSNotFound { break }
                found.append((range.location, .object([
                    "kind": .string("product"), "id": .string(id), "name": .string(slug),
                    "start": .number(Double(range.location)), "end": .number(Double(range.location + range.length)),
                ])))
                from = range.location + range.length
            }
        }
        return found.sorted { $0.0 < $1.0 }.map(\.1)
    }

    public mutating func answerAll(messageId: EntityID, _ body: QuestionAnswersCreate) throws -> QuestionAnswerResult {
        calls.append("answers")
        guard let message = message(messageId) else { throw StudioAPIError.invalidConfiguration("Test senaryosu: mesaj yok.") }
        let at = stamp
        var answers: [String: JSONValue] = [:]
        for a in body.answers {
            let text = a.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            answers[a.questionId] = .object(["optionIds": .array(a.optionIds.map(JSONValue.string)), "text": text.isEmpty ? .null : .string(text), "answeredAt": .string(at)])
        }
        for id in body.skipped {
            answers[id] = .object(["optionIds": .array([]), "text": .null, "answeredAt": .string(at), "skipped": .bool(true)])
        }
        for (index, part) in message.parts.enumerated() {
            guard case .question(let question) = part, question.answer == nil, let answer = answers[question.questionId] else { continue }
            let json = Self.merge(Self.json(part), ["answer": answer])
            event(["type": .string("part.updated"), "messageId": .string(messageId), "index": .number(Double(index)), "part": json])
        }
        card = nil
        guard let updated = self.message(messageId), let result: QuestionAnswerResult = Self.decode(.object(["message": Self.json(updated), "run": .null])) else {
            throw StudioAPIError.invalidConfiguration("Test senaryosu: cevap okunamadı.")
        }
        return result
    }

    public mutating func consent(messageId: EntityID, _ decision: ConsentDecisionCreate) throws -> ConsentDecisionResult {
        calls.append("consent")
        guard let message = message(messageId) else { throw StudioAPIError.invalidConfiguration("Test senaryosu: mesaj yok.") }
        for (index, part) in message.parts.enumerated() {
            guard case .consent(let consent) = part, consent.consentId == decision.consentId, consent.state == .pending else { continue }
            let json = Self.merge(Self.json(part), ["state": .string(decision.allow ? "allowed" : "denied"), "decidedAt": .string(stamp)])
            event(["type": .string("part.updated"), "messageId": .string(messageId), "index": .number(Double(index)), "part": json])
        }
        return ConsentDecisionResult(message: self.message(messageId) ?? message)
    }

    private func scriptPlan(_ id: EntityID) -> JSONValue? {
        if let plan = state.plan(id: id) { return Self.json(plan) }
        return script.plans.first { $0["id"]?.stringValue == id }
    }

    public mutating func acceptPlan(_ id: EntityID) throws -> Plan {
        calls.append("plan.accept")
        guard case .object(var object)? = scriptPlan(id), case .array(let items) = object["items"] else {
            throw StudioAPIError.invalidConfiguration("Test senaryosu: plan yok.")
        }
        object["status"] = .string("accepted")
        object["decidedAt"] = .string(stamp)
        object["updatedAt"] = .string(stamp)
        let firstPost = script.plans.isEmpty ? nil : "demo-content-1"
        object["items"] = .array(items.enumerated().map { index, item in
            Self.merge(item, ["status": .string("accepted"), "contentId": .string(index == 0 ? (firstPost ?? "demo-content-item-0") : "demo-content-item-\(index)")])
        })
        event(["type": .string("plan.updated"), "plan": .object(object)])
        guard let plan = state.plan(id: id) else { throw StudioAPIError.invalidConfiguration("Test senaryosu: plan yok.") }
        return plan
    }

    public mutating func generatePlan(_ id: EntityID) throws -> Plan {
        calls.append("plan.generate")
        guard let plan = setGeneration(id, status: "queued") else { throw StudioAPIError.invalidConfiguration("Test senaryosu: plan yok.") }
        return plan
    }

    public mutating func rejectPlan(_ id: EntityID) throws -> Plan {
        calls.append("plan.reject")
        guard let plan = scriptPlan(id) else { throw StudioAPIError.invalidConfiguration("Test senaryosu: plan yok.") }
        event(["type": .string("plan.updated"), "plan": Self.merge(plan, ["status": .string("rejected"), "decidedAt": .string(stamp)])])
        guard let next = state.plan(id: id) else { throw StudioAPIError.invalidConfiguration("Test senaryosu: plan yok.") }
        return next
    }

    public mutating func cancelRun(_ runId: EntityID) throws -> AgentRun {
        calls.append("cancel")
        guard let active = state.activeRun, active.id == runId else {
            throw StudioAPIError.invalidConfiguration("Test senaryosu: çalışan yanıt yok.")
        }
        endReply("cancelled")
        setRun("cancelled")
        var run = active
        run.status = .cancelled
        return run
    }

    public mutating func decideApproval(_ id: EntityID, _ decision: ChatDemoApprovalDecision) throws -> ApprovalRequest {
        guard let approval = approvals[id] else { throw StudioAPIError.invalidConfiguration("Test senaryosu: onay kaydı yok.") }
        let at = stamp
        var fields: [String: JSONValue] = ["decidedAt": .string(at), "updatedAt": .string(at)]
        switch decision {
        case .approve(let assetId):
            calls.append("approval.approve")
            fields["status"] = .string("approved")
            fields["approvedAssetId"] = (assetId ?? approval.assetIds.first).map(JSONValue.string) ?? .null
        case .reject:
            calls.append("approval.reject")
            fields["status"] = .string("rejected")
        case .regenerate:
            calls.append("approval.regenerate")
            fields["status"] = .string("superseded")
        }
        guard let next: ApprovalRequest = Self.decode(Self.merge(Self.json(approval), fields)) else {
            throw StudioAPIError.invalidConfiguration("Test senaryosu: onay kaydı okunamadı.")
        }
        approvals[id] = next
        changedApprovals.append(next)
        return next
    }

    /// The first approval card of the transcript still waiting for the owner.
    public var pendingApprovalId: EntityID? {
        for message in state.messages {
            for part in message.parts {
                if case .approvalRequest(let id) = part, approvals[id]?.status == .pending { return id }
            }
        }
        return nil
    }

    /// The open question card: the adjacent question parts holding the first unanswered one.
    public var openQuestionCard: (message: Message, questions: [QuestionPart])? {
        for message in state.messages.reversed() {
            var run: [QuestionPart] = []
            for part in message.parts + [.text("")] {
                if case .question(let question) = part {
                    run.append(question)
                    continue
                }
                if run.contains(where: { $0.answer == nil }) { return (message, run) }
                run = []
            }
        }
        return nil
    }

    // MARK: The simulated user, headless

    /// Play a user step without the screen. False: there was nothing to act on.
    @discardableResult
    public mutating func playUser(_ step: ChatDemoStep) -> Bool {
        switch step.kind {
        case "user":
            let message = OutgoingMessage(text: step.text ?? "")
            pendingAttachments = step.attach
            if state.activeRun != nil {
                queue.append(OutgoingMessage(text: message.text, attachments: step.attach.map { OutgoingAttachment(assetId: $0, alias: nil) }))
                pendingAttachments = []
            } else {
                _ = send(message)
            }
            return true
        case "pick", "other", "type", "next", "send", "skip":
            return fillCard(step)
        case "consent":
            for message in state.messages.reversed() {
                for part in message.parts {
                    if case .consent(let card) = part, card.state == .pending {
                        _ = try? consent(messageId: message.id, ConsentDecisionCreate(consentId: card.consentId, allow: step.allow ?? true))
                        return true
                    }
                }
            }
            return false
        case "acceptPlan":
            guard let plan = state.plans.first(where: { $0.status == .proposed || $0.status == .draft }) else { return false }
            _ = try? acceptPlan(plan.id)
            if step.generate ?? true { _ = try? generatePlan(plan.id) }
            return true
        case "approve":
            guard let id = pendingApprovalId, let approval = approvals[id] else { return false }
            let assetId = step.pick.flatMap { $0 - 1 < approval.assetIds.count && $0 >= 1 ? approval.assetIds[$0 - 1] : nil }
            _ = try? decideApproval(id, .approve(assetId: assetId))
            return true
        case "retry":
            guard let lastUser, state.activeRun == nil else { return false }
            _ = send(lastUser)
            return true
        case "stop":
            guard let run = state.activeRun else { return false }
            _ = try? cancelRun(run.id)
            return true
        default:
            return false
        }
    }

    private mutating func fillCard(_ step: ChatDemoStep) -> Bool {
        guard let open = openQuestionCard else { return false }
        let questions = open.questions.filter { $0.answer == nil }
        if card?.messageId != open.message.id { card = CardDraft(messageId: open.message.id) }
        guard var current = card, !questions.isEmpty else { return false }
        let question = questions[min(current.page, questions.count - 1)]
        var draft = current.drafts[question.questionId] ?? Draft()
        var advance = true
        switch step.kind {
        case "pick":
            draft.optionIds = question.mode == .single ? Array(step.options.prefix(1)) : step.options
            advance = false
        case "other":
            if question.mode == .single { draft.optionIds = [] }
            draft.text = step.text ?? ""
            advance = false
        case "type":
            draft.text = step.text ?? ""
            advance = false
        case "skip":
            draft.skipped = true
        default:
            break
        }
        current.drafts[question.questionId] = draft
        card = current
        if !advance { return true }
        if step.kind != "send", current.page < questions.count - 1 {
            current.page += 1
            card = current
            return true
        }
        var answers: [QuestionAnswerCreate] = []
        var skipped: [String] = []
        for q in questions {
            let d = current.drafts[q.questionId] ?? Draft()
            let text = d.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if d.skipped || (d.optionIds.isEmpty && text.isEmpty) {
                skipped.append(q.questionId)
            } else {
                answers.append(QuestionAnswerCreate(questionId: q.questionId, optionIds: d.optionIds, text: text.isEmpty ? nil : text))
            }
        }
        _ = try? answerAll(messageId: open.message.id, QuestionAnswersCreate(answers: answers, skipped: skipped))
        return true
    }
}

// MARK: - Service

/// The demo as a `ConversationService`: the engine plus the clock (one step every
/// `stepMs / speed`). User steps go to `onUserStep` (the iPhone plays them on screen through the
/// conversation model) and to the engine when it declines. Calls that are not part of the chat
/// fail with "Test senaryosu · gerçek veri yok"; there is no API client at all.
public actor ChatDemoService: ConversationService {
    public typealias UserStepHandler = @Sendable (ChatDemoStep) async -> Bool

    public struct Progress: Sendable, Equatable {
        public var index: Int
        public var total: Int
        public var playing: Bool
        public var speed: Double
        /// Bumped by `restart` (a fresh conversation).
        public var generation: Int
        public var finished: Bool { index >= total }

        public init(index: Int, total: Int, playing: Bool, speed: Double, generation: Int) {
            self.index = index
            self.total = total
            self.playing = playing
            self.speed = speed
            self.generation = generation
        }
    }

    public nonisolated let script: ChatDemoScript
    private var engine: ChatDemoEngine
    private var observers: [UUID: AsyncStream<ConversationFeedEvent>.Continuation] = [:]
    private var task: Task<Void, Never>?
    private var index = 0
    private var speed = 1.0
    private var generation = 0
    private var onUserStep: UserStepHandler?
    private var onProgress: (@Sendable (Progress) -> Void)?
    private var onApprovals: (@Sendable ([ApprovalRequest]) -> Void)?
    private let sleep: @Sendable (Duration) async throws -> Void
    private let now: @Sendable () -> Date
    /// User steps the handler declined (played by the engine instead).
    public private(set) var fallbacks = 0

    public init(
        script: ChatDemoScript,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.script = script
        self.sleep = sleep
        self.now = now
        engine = ChatDemoEngine(script: script, now: now)
    }

    public var current: ChatDemoEngine { engine }

    public var progress: Progress {
        Progress(index: index, total: script.steps.count, playing: task != nil, speed: speed, generation: generation)
    }

    public func setHandlers(
        onUserStep: UserStepHandler?,
        onProgress: (@Sendable (Progress) -> Void)? = nil,
        onApprovals: (@Sendable ([ApprovalRequest]) -> Void)? = nil
    ) {
        self.onUserStep = onUserStep
        self.onProgress = onProgress
        self.onApprovals = onApprovals
    }

    // MARK: Clock

    public func play() {
        guard task == nil, index < script.steps.count else { return }
        let run = generation
        task = Task { await self.loop(generation: run) }
        report()
    }

    public func stop() {
        task?.cancel()
        task = nil
        report()
    }

    /// A fresh conversation from the first step.
    public func restart() {
        task?.cancel()
        task = nil
        generation += 1
        index = 0
        fallbacks = 0
        engine = ChatDemoEngine(script: script, now: now)
        for continuation in observers.values {
            continuation.yield(.state(engine.live))
            continuation.yield(.conversation(engine.state))
        }
        onApprovals?(Array(engine.approvals.values))
        play()
    }

    public func setSpeed(_ value: Double) {
        speed = max(0.25, value)
        report()
    }

    /// Plays every remaining step and returns when the script ends (tests).
    public func runToEnd() async {
        play()
        await task?.value
    }

    private var stepDuration: Duration { .milliseconds(Int(Double(script.stepMs) / speed)) }

    private func loop(generation run: Int) async {
        while index < script.steps.count {
            do { try await sleep(stepDuration) } catch { return }
            guard !Task.isCancelled, run == generation else { return }
            let step = script.steps[index]
            index += 1
            await play(step, generation: run)
            report()
        }
        if run == generation { task = nil }
        report()
    }

    private func play(_ step: ChatDemoStep, generation run: Int) async {
        if step.kind == "stream", let key = step.key, let text = step.text {
            let chunks = step.chunks
            let size = Int((Double(text.count) / Double(chunks)).rounded(.up))
            let pieces = stride(from: 0, to: text.count, by: max(1, size)).map { start -> String in
                let from = text.index(text.startIndex, offsetBy: start)
                let to = text.index(from, offsetBy: min(size, text.count - start))
                return String(text[from..<to])
            }
            for (i, piece) in pieces.enumerated() {
                if i > 0 {
                    let gap = Double(script.stepMs) / speed * 0.8 / Double(pieces.count)
                    do { try await sleep(.milliseconds(Int(gap))) } catch { return }
                    guard run == generation else { return }
                }
                engine.streamText(key, piece)
                flush()
            }
            return
        }
        guard step.isUserStep else {
            engine.playAgent(step)
            flush()
            return
        }
        if step.kind == "user" { engine.pendingAttachments = step.attach }
        var handled = false
        if let onUserStep { handled = await onUserStep(step) }
        guard run == generation else { return }
        if !handled {
            fallbacks += 1
            engine.playUser(step)
        }
        flush()
    }

    private func flush() {
        let events = engine.drain()
        for event in events {
            for continuation in observers.values { continuation.yield(event) }
        }
        let approvals = engine.drainApprovals()
        if !approvals.isEmpty { onApprovals?(approvals) }
    }

    private func report() {
        onProgress?(progress)
    }

    // MARK: ConversationService

    public nonisolated func observe(_ id: EntityID) -> AsyncStream<ConversationFeedEvent> {
        AsyncStream(bufferingPolicy: .bufferingNewest(512)) { continuation in
            let token = UUID()
            Task { await self.addObserver(token, continuation) }
            continuation.onTermination = { _ in Task { await self.removeObserver(token) } }
        }
    }

    private func addObserver(_ token: UUID, _ continuation: AsyncStream<ConversationFeedEvent>.Continuation) {
        observers[token] = continuation
        continuation.yield(.state(engine.live))
        continuation.yield(.conversation(engine.state))
    }

    private func removeObserver(_ token: UUID) {
        observers[token] = nil
    }

    private static let offline = StudioAPIError.invalidConfiguration("Test senaryosu · gerçek veri yok")

    public func conversations() async throws -> [Conversation] { [] }
    public func createConversation(brandId: EntityID?, title: String?) async throws -> Conversation { throw Self.offline }
    public func renameConversation(_ id: EntityID, title: String) async throws -> Conversation { throw Self.offline }
    public func archiveConversation(_ id: EntityID) async throws -> Conversation { throw Self.offline }

    public func send(_ message: OutgoingMessage, to conversationId: EntityID) async throws -> UserMessageResult {
        defer { flush() }
        return engine.send(message)
    }

    public func answer(conversationId: EntityID, messageId: EntityID, _ answer: QuestionAnswerCreate) async throws -> QuestionAnswerResult {
        defer { flush() }
        return try engine.answerAll(messageId: messageId, QuestionAnswersCreate(answers: [answer]))
    }

    public func answerAll(conversationId: EntityID, messageId: EntityID, _ answers: QuestionAnswersCreate) async throws -> QuestionAnswerResult {
        defer { flush() }
        return try engine.answerAll(messageId: messageId, answers)
    }

    public func decideConsent(conversationId: EntityID, messageId: EntityID, _ decision: ConsentDecisionCreate) async throws -> ConsentDecisionResult {
        defer { flush() }
        return try engine.consent(messageId: messageId, decision)
    }

    public func cancelRun(_ runId: EntityID) async throws -> AgentRun {
        defer { flush() }
        return try engine.cancelRun(runId)
    }

    public func aliases(conversationId: EntityID) async throws -> [ConversationAlias] { engine.state.aliases }
    public func renameAlias(conversationId: EntityID, aliasId: EntityID, to name: String) async throws -> ConversationAlias { throw Self.offline }

    public func acceptAndGenerate(_ plan: Plan, model: AgentModel?, effort: AgentEffort?) async throws -> Plan {
        defer { flush() }
        _ = try engine.acceptPlan(plan.id)
        return try engine.generatePlan(plan.id)
    }

    public func acceptPlan(_ plan: Plan) async throws -> Plan {
        defer { flush() }
        return try engine.acceptPlan(plan.id)
    }

    public func rejectPlan(_ planId: EntityID, reason: String?) async throws -> Plan {
        defer { flush() }
        return try engine.rejectPlan(planId)
    }

    public func generatePlan(_ planId: EntityID, model: AgentModel?, effort: AgentEffort?) async throws -> Plan {
        defer { flush() }
        return try engine.generatePlan(planId)
    }

    public func uploadImage(_ file: UploadFile, brandId: EntityID, progress: @escaping @Sendable (Double) -> Void) async throws -> Asset {
        throw Self.offline
    }

    /// An approval card's decision (the iPhone's approvals model routes demo ids here).
    public func decideApproval(_ id: EntityID, _ decision: ChatDemoApprovalDecision) async throws -> ApprovalRequest {
        defer { flush() }
        return try engine.decideApproval(id, decision)
    }

    public func approvals() -> [ApprovalRequest] { Array(engine.approvals.values) }
}
