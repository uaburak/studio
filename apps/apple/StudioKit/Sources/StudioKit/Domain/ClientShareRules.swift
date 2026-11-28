import Foundation

// Sending posts to the brand's customers from the agency side (2026-11-29), as plain values the
// phone's screens and tests share — the same rules and words as the Mac
// (apps/desktop/src/renderer/features/client-share/model.ts): the customer's decision as a small
// coloured label, why a post cannot be sent, which posts a bulk send takes, the menu entries of a
// post, and the warning a schedule / publish-now confirmation shows for a post the customer has
// not approved. Nothing here blocks scheduling: a customer may approve verbally.

/// The label's colour: approved green, waiting orange, changes red, info neutral, stale yellow.
public enum ClientShareTone: String, Sendable, Hashable {
    case success, accent, danger, neutral, warning
}

public struct ClientShareLabel: Sendable, Hashable {
    public var text: String
    public var tone: ClientShareTone

    public init(_ text: String, _ tone: ClientShareTone) {
        self.text = text
        self.tone = tone
    }
}

/// A post a send leaves out, with the reason.
public struct ClientSkippedSend: Sendable, Hashable, Identifiable {
    public var id: EntityID
    public var title: String
    public var reason: String

    public init(id: EntityID, title: String, reason: String) {
        self.id = id
        self.title = title
        self.reason = reason
    }
}

/// What a bulk "Müşteriye gönder" did: how many went, which were left out and why.
public struct ClientBulkSendResult: Sendable, Hashable {
    public var mode: ClientShareMode
    public var sent: Int
    public var skipped: [ClientSkippedSend]

    public init(mode: ClientShareMode, sent: Int, skipped: [ClientSkippedSend]) {
        self.mode = mode
        self.sent = sent
        self.skipped = skipped
    }

    /// "3 post müşteriye onay için gönderildi." / "Hiçbir post gönderilmedi."
    public var headline: String { sent > 0 ? ClientShareRules.sentMessage(mode, count: sent) : "Hiçbir post gönderilmedi." }

    /// The headline and, below it, every left-out post with its reason.
    public var message: String {
        guard !skipped.isEmpty else { return headline }
        let lines = skipped.map { "• \($0.title): \($0.reason)" }
        return ([headline, "", "Atlananlar (\(skipped.count)):"] + lines).joined(separator: "\n")
    }
}

/// One customer entry of a post's menus (the grid tile, the opened post's "…").
public struct ClientShareMenuEntry: Sendable, Hashable {
    public enum Action: String, Sendable, Hashable { case send, verbal, notes, withdraw }

    public var action: Action
    public var title: String
    /// Why it is off, or a short note ("2 not bekliyor").
    public var detail: String?
    public var disabled: Bool
    public var destructive: Bool

    public init(action: Action, title: String, detail: String? = nil, disabled: Bool = false, destructive: Bool = false) {
        self.action = action
        self.title = title
        self.detail = detail
        self.disabled = disabled
        self.destructive = destructive
    }
}

public enum ClientShareRules {
    /// The customer's decision in words ("Müşteri onayı bekliyor" …); nil: never sent.
    public static func label(_ share: ContentClientShare?) -> ClientShareLabel? {
        guard let share else { return nil }
        if share.state == .approved && share.decisionSource == .agency { return ClientShareLabel("Müşteri onayladı (sözlü)", .success) }
        if share.mode == .info {
            return ClientShareLabel(share.automatic ? "Müşteri görüyor (otomatik)" : "Müşteriye bilgi için gönderildi", .neutral)
        }
        switch share.state {
        case .approved: return ClientShareLabel("Müşteri onayladı", .success)
        case .changesRequested: return ClientShareLabel("Müşteri revize istedi", .danger)
        default: return ClientShareLabel("Müşteri onayı bekliyor", .accent)
        }
    }

    /// What a tile shows: nothing for posts the customers only see automatically.
    public static func tileLabel(_ share: ContentClientShare?) -> ClientShareLabel? {
        guard let share, !(share.automatic && share.mode == .info) else { return nil }
        return label(share)
    }

    /// The post has a newer version than the one the customers saw.
    public static func staleLabel(_ share: ContentClientShare?) -> ClientShareLabel? {
        guard let share, share.stale, share.visible, !share.automatic else { return nil }
        return ClientShareLabel("Yeni sürüm müşteriye gitmedi", .warning)
    }

    /// Customer notes after the agency's last note ("2 not").
    public static func notesBadge(_ share: ContentClientShare?) -> String? {
        let count = share?.unansweredNotes ?? 0
        return count > 0 ? "\(count) not" : nil
    }

    /// The tile's one line: the label and the note count ("Müşteri onayı bekliyor · 2 not").
    public static func tileText(_ share: ContentClientShare?) -> (text: String, tone: ClientShareTone)? {
        let notes = notesBadge(share)
        if let label = tileLabel(share) { return (notes.map { "\(label.text) · \($0)" } ?? label.text, label.tone) }
        if let notes { return (notes, .neutral) }
        return nil
    }

    /// Why the post cannot be sent to the customers now; nil: it can.
    public static func sendBlocker(_ content: Content, generating: Bool = false) -> String? {
        if content.deletedAt != nil { return "Post silinmiş; önce geri al." }
        if content.currentVersion == nil { return "Postun henüz bir sürümü yok; önce üret." }
        if generating { return "Post üretiliyor; bitince gönderebilirsin." }
        return nil
    }

    /// "Müşteriye tekrar gönder": the customers saw an older version, or asked for changes.
    public static func suggestsResend(_ share: ContentClientShare?) -> Bool {
        guard let share, !share.automatic, share.visible else { return false }
        return share.stale || share.state == .changesRequested
    }

    /// Sent before (not automatically): sending again replaces the version and the decision.
    public static func isResend(_ share: ContentClientShare?) -> Bool {
        guard let share else { return false }
        return share.visible && !share.automatic
    }

    /// "Sözlü onay kaydet" applies: not yet approved by the customer on the current version.
    public static func verbalApprovalAllowed(_ content: Content) -> Bool {
        if content.deletedAt != nil || content.currentVersion == nil { return false }
        if let share = content.clientShare, share.state == .approved, !share.stale { return false }
        return true
    }

    /// The customer entries of a post's menus, in order.
    public static func menuEntries(for content: Content, generating: Bool = false) -> [ClientShareMenuEntry] {
        let share = content.clientShare
        let blocker = sendBlocker(content, generating: generating)
        var entries = [ClientShareMenuEntry(
            action: .send, title: isResend(share) ? "Müşteriye tekrar gönder…" : "Müşteriye gönder…",
            detail: blocker, disabled: blocker != nil)]
        if verbalApprovalAllowed(content) {
            entries.append(ClientShareMenuEntry(action: .verbal, title: "Sözlü onay kaydet…"))
        }
        if let share {
            let count = share.unansweredNotes
            entries.append(ClientShareMenuEntry(
                action: .notes, title: count > 0 ? "Müşteri notları (\(count))" : "Müşteri notları",
                detail: notesBadge(share).map { "\($0) bekliyor" }))
            if !share.automatic {
                entries.append(ClientShareMenuEntry(
                    action: .withdraw, title: share.visible ? "Müşteriden geri çek…" : "Sözlü onay kaydını kaldır…", destructive: true))
            }
        }
        return entries
    }

    /// Which picked posts a bulk "Müşteriye gönder" takes, and why the others are left out.
    public static func bulkSendable(_ cards: [PostCard], generating: (PostCard) -> Bool) -> (take: [PostCard], skip: [ClientSkippedSend]) {
        var take: [PostCard] = []
        var skip: [ClientSkippedSend] = []
        for card in cards {
            if let reason = sendBlocker(card.content, generating: generating(card)) {
                skip.append(ClientSkippedSend(id: card.id, title: card.title, reason: reason))
            } else {
                take.append(card)
            }
        }
        return (take, skip)
    }

    /// The informational warning of a schedule / publish-now confirmation: posts sent for
    /// approval that the customer has not approved or asked to change. Never a gate (verbal
    /// approvals exist): "yine de devam edebilirsin".
    public static func scheduleWarning(_ posts: [Content]) -> String? {
        var waiting: [String] = []
        var changes: [String] = []
        for post in posts {
            guard let share = post.clientShare, share.mode == .approval, share.visible else { continue }
            if share.state == .pending { waiting.append(post.title) } else if share.state == .changesRequested { changes.append(post.title) }
        }
        guard waiting.count + changes.count > 0 else { return nil }
        if posts.count == 1 {
            return changes.isEmpty
                ? "Müşteri henüz onaylamadı; yine de devam edebilirsin."
                : "Müşteri revize istedi; yine de devam edebilirsin."
        }
        var parts: [String] = []
        if !waiting.isEmpty { parts.append("müşteri henüz onaylamadı: \(waiting.joined(separator: ", "))") }
        if !changes.isEmpty { parts.append("müşteri revize istedi: \(changes.joined(separator: ", "))") }
        let text = parts.joined(separator: "; ")
        return text.prefix(1).uppercased(with: TurkishFormat.locale) + text.dropFirst() + ". Yine de devam edebilirsin."
    }

    /// The toast / result line of a send.
    public static func sentMessage(_ mode: ClientShareMode, count: Int) -> String {
        let what = mode == .info ? "bilgi için" : "onay için"
        return count == 1 ? "Müşteriye \(what) gönderildi." : "\(count) post müşteriye \(what) gönderildi."
    }

    /// The explanation under the mode picker of the send sheet.
    public static func modeHint(_ mode: ClientShareMode) -> String {
        mode == .info
            ? "Müşteri postu yalnızca görür; onay beklenmez."
            : "Müşteri postu görür, onaylar ya da revize ister. Tekrar göndermek önceki kararı sıfırlar."
    }

    /// The send sheet's note when the brand has no customer account (sending still works).
    public static let noClientsNote = "Bu markada müşteri yok; Kullanıcılar sekmesinden ekle. Yine de gönderebilirsin, müşteri eklenince görür."

    /// Whether `users` has a customer who can see what is sent (invited or active).
    public static func hasClients(_ users: [BrandUser]) -> Bool {
        users.contains { $0.role == .client && $0.status != .disabled }
    }
}

extension PostCard {
    /// What the customers were sent and decided (the list's own summary; nil: never sent).
    public var clientShare: ContentClientShare? { content.clientShare }

    /// A generation or render of the post is running (its send waits until it is done).
    public var isGeneratingForClient: Bool {
        if state == .generating { return true }
        guard let job, job.status.isActive else { return false }
        return job.type == .contentGenerate || job.type == .contentRender || job.type == .canvasCreate || job.type == .canvasApply
    }
}

extension RoleSurface {
    /// Sending a post to the customers, recording a verbal approval, answering them: the owner
    /// on every brand, an Admin on its own brands; never a customer.
    public func canShareWithClients(brandId: EntityID?) -> Bool {
        !isClient && allows(brandId: brandId)
    }
}
