import Foundation

/// Approval and `@` name defaults: other conformers keep compiling; lists come back empty and
/// decisions say they cannot be made here.
extension StudioDataService {
    public func approvals(brandId: EntityID?, contentId: EntityID?, conversationId: EntityID?, status: ApprovalStatusFilter) async throws -> [ApprovalRequest] { [] }
    public func approval(_ id: EntityID) async throws -> ApprovalRequest {
        throw StudioAPIError.server(status: 404, code: .notFound, message: "approval \(id) not found", issues: [])
    }
    public func approveApproval(_ id: EntityID, assetId: EntityID?) async throws -> ApprovalActionResult {
        throw StudioAPIError.invalidConfiguration("Onay bu bağlantıda verilemiyor.")
    }
    public func rejectApproval(_ id: EntityID, note: String?) async throws -> ApprovalActionResult {
        throw StudioAPIError.invalidConfiguration("Onay bu bağlantıda verilemiyor.")
    }
    public func regenerateApproval(_ id: EntityID, _ input: ApprovalRegenerate) async throws -> ApprovalActionResult {
        throw StudioAPIError.invalidConfiguration("Yeniden üretim bu bağlantıda başlatılamıyor.")
    }
    public func mentionCandidates(brandId: EntityID) async throws -> [EntityMentionCandidate] { [] }

    /// The brand's pending requests, newest first.
    public func pendingApprovals(brandId: EntityID?) async throws -> [ApprovalRequest] {
        try await approvals(brandId: brandId, contentId: nil, conversationId: nil, status: .pending)
    }
}

extension RemoteStudioDataService {
    public func approvals(brandId: EntityID?, contentId: EntityID?, conversationId: EntityID?, status: ApprovalStatusFilter) async throws -> [ApprovalRequest] {
        // The "Onay bekleyenler" list (a brand's pending requests) is kept on disk.
        if let sync, status == .pending, contentId == nil, conversationId == nil {
            return try await sync.sync(SyncSpecs.pendingApprovals(brandId: brandId))
        }
        return try await client.approvals(brandId: brandId, contentId: contentId, conversationId: conversationId, status: status)
    }
    public func approval(_ id: EntityID) async throws -> ApprovalRequest { try await client.approval(id) }
    public func approveApproval(_ id: EntityID, assetId: EntityID?) async throws -> ApprovalActionResult {
        let result = try await client.approveApproval(id, ApprovalApprove(assetId: assetId))
        await decided(id)
        return result
    }
    public func rejectApproval(_ id: EntityID, note: String?) async throws -> ApprovalActionResult {
        let result = try await client.rejectApproval(id, ApprovalReject(note: note))
        await decided(id)
        return result
    }

    /// A request decided here leaves the kept pending lists.
    private func decided(_ id: EntityID) async {
        guard let sync else { return }
        for key in await sync.store.keys(prefix: "approvals.") {
            await sync.store.remove([id], from: key, as: ApprovalRequest.self)
        }
    }
    public func regenerateApproval(_ id: EntityID, _ input: ApprovalRegenerate) async throws -> ApprovalActionResult {
        try await client.regenerateApproval(id, input)
    }
    public func mentionCandidates(brandId: EntityID) async throws -> [EntityMentionCandidate] {
        try await client.mentionCandidates(brandId: brandId)
    }
}
