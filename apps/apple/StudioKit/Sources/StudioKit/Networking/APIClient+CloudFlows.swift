import Foundation

/// Plan → takvim in one step, the cloud's account connect flow and the music library
/// (apps/api/src/routes/plans.ts, oauth-flows.ts, music.ts).
extension APIClient {
    // MARK: Plan → calendar

    /// `POST /api/plans/{id}/schedule`: the plan's APPROVED posts on its dates at the brand's
    /// best times; `dryRun` answers the preflight without writing anything. The owner, an Admin
    /// on its own brands.
    public func schedulePlan(_ id: EntityID, _ input: PlanScheduleInput) async throws(StudioAPIError) -> PlanScheduleResult {
        try await send(PlanScheduleResult.self, .post, "/api/plans/\(Self.enc(id))/schedule", body: input)
    }

    // MARK: Account connect flow (cloud mode; the owner)

    /// `GET /api/social-accounts/oauth/config`: the IDs the cloud keeps and whether it holds
    /// their secrets (never a secret's value).
    public func oauthAppConfig() async throws(StudioAPIError) -> OAuthAppConfig {
        try await get(OAuthAppConfig.self, "/api/social-accounts/oauth/config")
    }

    /// `POST /api/social-accounts/oauth/start` (step-up: a `403 reauth_required` asks for the
    /// password through the session hooks). An older live flow of the owner is cancelled.
    public func startOAuthFlow(_ input: OAuthFlowStart) async throws(StudioAPIError) -> OAuthFlowStarted {
        try await send(OAuthFlowStarted.self, .post, "/api/social-accounts/oauth/start", body: input)
    }

    /// `GET /api/social-accounts/oauth/{id}`: followed only while the login page is open.
    public func oauthFlow(_ id: EntityID) async throws(StudioAPIError) -> OAuthFlow {
        try await get(OAuthFlow.self, "/api/social-accounts/oauth/\(Self.enc(id))")
    }

    /// `POST /api/social-accounts/oauth/{id}/confirm` (Meta, step-up): connect the picked Pages.
    public func confirmOAuthFlow(_ id: EntityID, _ input: OAuthFlowConfirm) async throws(StudioAPIError) -> OAuthFlow {
        try await send(OAuthFlow.self, .post, "/api/social-accounts/oauth/\(Self.enc(id))/confirm", body: input)
    }

    /// `POST /api/social-accounts/oauth/{id}/cancel`: the API wipes what the flow held.
    public func cancelOAuthFlow(_ id: EntityID) async throws(StudioAPIError) -> OAuthFlow {
        try await send(OAuthFlow.self, .post, "/api/social-accounts/oauth/\(Self.enc(id))/cancel")
    }

    // MARK: Music library

    /// `GET /api/music/tracks?brandId=`: the brand's tracks and the general ones, newest first.
    public func musicTracks(brandId: EntityID) async throws(StudioAPIError) -> MusicTrackList {
        try await get(MusicTrackList.self, "/api/music/tracks", query: ["brandId": brandId])
    }
}
