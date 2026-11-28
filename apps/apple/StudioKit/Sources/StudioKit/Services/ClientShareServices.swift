import Foundation

/// "Müşteriye gönder" defaults: other conformers keep compiling and say it cannot be done here.
extension StudioDataService {
    public func sendToClient(contentId: EntityID, _ input: ClientShareCreate) async throws -> ClientShareStatus {
        throw StudioAPIError.invalidConfiguration("Müşteriye gönderim bu bağlantıda yapılamıyor.")
    }
    public func clientShareStatus(contentId: EntityID) async throws -> ClientShareStatus? { nil }
    public func withdrawClientShare(contentId: EntityID) async throws {
        throw StudioAPIError.invalidConfiguration("Müşteriye gönderim bu bağlantıda yapılamıyor.")
    }
    public func recordVerbalApproval(contentId: EntityID, note: String?) async throws -> ClientShareStatus {
        throw StudioAPIError.invalidConfiguration("Sözlü onay bu bağlantıda kaydedilemiyor.")
    }
    public func clientFeedback(contentId: EntityID) async throws -> [ClientFeedback] { [] }
    public func replyToClient(contentId: EntityID, body: String) async throws -> [ClientFeedback] {
        throw StudioAPIError.invalidConfiguration("Müşteriye yanıt bu bağlantıda yazılamıyor.")
    }
    public func contentsFully(brandId: EntityID) async throws -> [Content] { try await contents(brandId: brandId) }
}

extension RemoteStudioDataService {
    public func sendToClient(contentId: EntityID, _ input: ClientShareCreate) async throws -> ClientShareStatus {
        let status = try await client.sendClientShare(contentId: contentId, input)
        await keepShare(contentId: contentId, brandId: status.brandId) { ContentClientShare(status: status, unansweredNotes: $0?.unansweredNotes ?? 0) }
        return status
    }

    public func clientShareStatus(contentId: EntityID) async throws -> ClientShareStatus? {
        try await client.clientShare(contentId: contentId)
    }

    public func withdrawClientShare(contentId: EntityID) async throws {
        try await client.withdrawClientShare(contentId: contentId)
        guard let sync else { return }
        for key in await sync.store.keys(prefix: "contents.") {
            guard var rows = await sync.store.snapshot(key, as: Content.self)?.items,
                  let index = rows.firstIndex(where: { $0.id == contentId }) else { continue }
            rows[index].clientShare = nil
            await sync.store.upsert([rows[index]], into: key)
        }
    }

    public func recordVerbalApproval(contentId: EntityID, note: String?) async throws -> ClientShareStatus {
        let status = try await client.recordVerbalApproval(contentId: contentId, ClientVerbalApproval(note: note))
        await keepShare(contentId: contentId, brandId: status.brandId) { ContentClientShare(status: status, unansweredNotes: $0?.unansweredNotes ?? 0) }
        return status
    }

    public func clientFeedback(contentId: EntityID) async throws -> [ClientFeedback] {
        try await client.agencyClientFeedback(contentId: contentId).sorted { $0.createdAt < $1.createdAt }
    }

    public func replyToClient(contentId: EntityID, body: String) async throws -> [ClientFeedback] {
        let thread = try await client.replyToClient(contentId: contentId, body: body)
        // The note count on the card follows with the `client-shares` notice the reply causes.
        return thread.sorted { $0.createdAt < $1.createdAt }
    }

    public func contentsFully(brandId: EntityID) async throws -> [Content] {
        if let sync { return try await sync.sync(SyncSpecs.contents(brandId: brandId), full: true) }
        return try await client.contents(brandId: brandId)
    }

    /// The kept list row follows a share the phone wrote (the grid opens right from disk).
    private func keepShare(contentId: EntityID, brandId: EntityID, _ make: (ContentClientShare?) -> ContentClientShare) async {
        guard let sync else { return }
        let key = SyncSpecs.contents(brandId: brandId).key
        guard var row = await sync.store.snapshot(key, as: Content.self)?.items.first(where: { $0.id == contentId }) else { return }
        row.clientShare = make(row.clientShare)
        await sync.store.upsert([row], into: key)
    }
}
