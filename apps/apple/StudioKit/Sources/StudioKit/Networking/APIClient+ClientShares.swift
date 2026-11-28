import Foundation

/// The agency's side of the customer surface (apps/api/src/routes/client-shares.ts): send a post
/// to the brand's customers, withdraw it, record a verbal approval, read and answer their notes.
/// The owner, or an Admin on its own brands (another brand's post answers 404).
extension APIClient {
    /// `POST /api/contents/{id}/client-share`: the current version, for approval or information.
    /// Sending again replaces what they see and resets the decision. 409 without a version or in
    /// the trash.
    public func sendClientShare(contentId: EntityID, _ input: ClientShareCreate) async throws(StudioAPIError) -> ClientShareStatus {
        try await send(ClientShareStatus.self, .post, "/api/contents/\(Self.enc(contentId))/client-share", body: input)
    }

    /// `GET /api/contents/{id}/client-share`; nil when the post was never sent (404).
    public func clientShare(contentId: EntityID) async throws(StudioAPIError) -> ClientShareStatus? {
        do {
            return try await get(ClientShareStatus.self, "/api/contents/\(Self.enc(contentId))/client-share")
        } catch where error.code == .notFound {
            return nil
        }
    }

    /// `DELETE /api/contents/{id}/client-share` (204; not sent: 204 too). Their notes stay.
    public func withdrawClientShare(contentId: EntityID) async throws(StudioAPIError) {
        _ = try await data(for: try await makeRequest(.delete, "/api/contents/\(Self.enc(contentId))/client-share"))
    }

    /// `POST /api/contents/{id}/client-share/verbal-approval`: "Müşteri onayladı (sözlü)". 409
    /// when the customer already approved this version.
    public func recordVerbalApproval(contentId: EntityID, _ input: ClientVerbalApproval) async throws(StudioAPIError) -> ClientShareStatus {
        try await send(ClientShareStatus.self, .post, "/api/contents/\(Self.enc(contentId))/client-share/verbal-approval", body: input)
    }

    /// `POST /api/contents/{id}/client-feedback`: the agency's answer; the whole thread back.
    public func replyToClient(contentId: EntityID, body: String) async throws(StudioAPIError) -> [ClientFeedback] {
        try await send(ClientFeedbackList.self, .post, "/api/contents/\(Self.enc(contentId))/client-feedback",
                       body: ClientFeedbackCreate(body: body)).items
    }

    /// `GET /api/client-feedback?contentId`: one post's notes, decisions and replies (newest first).
    public func agencyClientFeedback(contentId: EntityID, limit: Int = 100) async throws(StudioAPIError) -> [ClientFeedback] {
        try await get(Page<ClientFeedback>.self, "/api/client-feedback", query: ["contentId": contentId, "limit": String(limit)]).items
    }
}
