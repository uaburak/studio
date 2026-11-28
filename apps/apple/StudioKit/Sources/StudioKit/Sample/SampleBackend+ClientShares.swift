import Foundation

/// "Müşteriye gönder" in memory, as the API answers it (apps/api/src/routes/client-shares.ts):
/// the share lives on the post (`Content.clientShare`), so the lists carry it like the server's.
extension SampleBackend {
    private func shareIndex(_ contentId: EntityID) throws -> Int {
        guard let index = data.contents.firstIndex(where: { $0.id == contentId }) else {
            throw StudioAPIError.server(status: 404, code: .notFound, message: "content not found", issues: [])
        }
        return index
    }

    private func status(_ content: Content, title: String? = nil, message: String? = nil, note: String? = nil) -> ClientShareStatus? {
        guard let share = content.clientShare, let ref = content.currentVersion else { return nil }
        return ClientShareStatus(
            contentId: content.id, brandId: content.brandId, versionId: ref.id, version: ref.version, contentHash: ref.contentHash,
            mode: share.mode, state: share.state, title: title, message: message, sharedAt: share.sharedAt ?? now, sharedBy: "Deniz",
            decidedAt: share.decidedAt, decidedBy: nil, stale: share.stale, decisionSource: share.decisionSource,
            decisionNote: note, visible: share.visible)
    }

    public func sendToClient(contentId: EntityID, _ input: ClientShareCreate) async throws -> ClientShareStatus {
        let index = try shareIndex(contentId)
        clientShareLog.append("send-\(contentId)-\(input.mode.rawValue)")
        guard data.contents[index].deletedAt == nil else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Post çöpte.", issues: [])
        }
        guard data.contents[index].currentVersion != nil else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Postun henüz bir sürümü yok; önce üretin.", issues: [])
        }
        let notes = data.contents[index].clientShare?.unansweredNotes ?? 0
        data.contents[index].clientShare = ContentClientShare(mode: input.mode, state: .pending, sharedAt: now, unansweredNotes: notes)
        return status(data.contents[index], title: input.title, message: input.message)!
    }

    public func clientShareStatus(contentId: EntityID) async throws -> ClientShareStatus? {
        status(data.contents[try shareIndex(contentId)])
    }

    public func withdrawClientShare(contentId: EntityID) async throws {
        let index = try shareIndex(contentId)
        clientShareLog.append("withdraw-\(contentId)")
        data.contents[index].clientShare = nil
    }

    public func recordVerbalApproval(contentId: EntityID, note: String?) async throws -> ClientShareStatus {
        let index = try shareIndex(contentId)
        clientShareLog.append("verbal-\(contentId)")
        let content = data.contents[index]
        guard content.deletedAt == nil, let ref = content.currentVersion else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Postun henüz bir sürümü yok; önce üretin.", issues: [])
        }
        if let share = content.clientShare, share.state == .approved, share.decisionSource != .agency, !share.stale {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Müşteri bu sürümü zaten onayladı.", issues: [])
        }
        let existing = content.clientShare
        data.contents[index].clientShare = ContentClientShare(
            mode: .approval, state: .approved, sharedAt: existing?.sharedAt ?? now, decidedAt: now, decisionSource: .agency,
            automatic: existing?.automatic ?? false, visible: existing?.visible ?? false, unansweredNotes: existing?.unansweredNotes ?? 0)
        let trimmed = ClientVerbalApproval(note: note).note
        clientNotes[contentId, default: []].append(ClientFeedback(
            id: nextId("cf"), contentId: contentId, version: ref.version, author: .init(kind: .agency, name: "Deniz"),
            kind: .approved, body: trimmed ?? "", mine: true, createdAt: now))
        return status(data.contents[index], note: trimmed)!
    }

    public func clientFeedback(contentId: EntityID) async throws -> [ClientFeedback] {
        _ = try shareIndex(contentId)
        return clientNotes[contentId] ?? []
    }

    public func replyToClient(contentId: EntityID, body: String) async throws -> [ClientFeedback] {
        let index = try shareIndex(contentId)
        clientShareLog.append("reply-\(contentId)")
        guard data.contents[index].clientShare != nil else {
            throw StudioAPIError.server(status: 409, code: .conflict, message: "Post müşteriye gönderilmedi; önce gönderin.", issues: [])
        }
        clientNotes[contentId, default: []].append(ClientFeedback(
            id: nextId("cf"), contentId: contentId, version: data.contents[index].currentVersion?.version,
            author: .init(kind: .agency, name: "Deniz"), kind: .comment, body: body, mine: true, createdAt: now))
        data.contents[index].clientShare?.unansweredNotes = 0
        return clientNotes[contentId] ?? []
    }

    /// Test seam: a customer decided or wrote, as the customer app would (the server then
    /// announces `client-shares`).
    public func setClientShare(_ share: ContentClientShare?, for contentId: EntityID) {
        guard let index = data.contents.firstIndex(where: { $0.id == contentId }) else { return }
        data.contents[index].clientShare = share
    }
}
