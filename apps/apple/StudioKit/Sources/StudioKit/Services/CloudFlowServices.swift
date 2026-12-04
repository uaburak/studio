import Foundation

/// Plan → takvim, account connect and music defaults: other conformers keep compiling and say
/// it cannot be done here (the music list is empty).
extension StudioDataService {
    public func schedulePlan(_ planId: EntityID, _ input: PlanScheduleInput) async throws -> PlanScheduleResult {
        throw StudioAPIError.invalidConfiguration("Plan bu bağlantıda zamanlanamıyor.")
    }
    public func oauthAppConfig() async throws -> OAuthAppConfig {
        throw StudioAPIError.invalidConfiguration("Hesap bu bağlantıda bağlanamıyor.")
    }
    public func startOAuthFlow(_ input: OAuthFlowStart) async throws -> OAuthFlowStarted {
        throw StudioAPIError.invalidConfiguration("Hesap bu bağlantıda bağlanamıyor.")
    }
    public func oauthFlow(_ id: EntityID) async throws -> OAuthFlow {
        throw StudioAPIError.invalidConfiguration("Hesap bu bağlantıda bağlanamıyor.")
    }
    public func confirmOAuthFlow(_ id: EntityID, selections: [MetaPageSelection]) async throws -> OAuthFlow {
        throw StudioAPIError.invalidConfiguration("Hesap bu bağlantıda bağlanamıyor.")
    }
    public func cancelOAuthFlow(_ id: EntityID) async throws -> OAuthFlow {
        throw StudioAPIError.invalidConfiguration("Hesap bu bağlantıda bağlanamıyor.")
    }
    public func musicTracks(brandId: EntityID) async throws -> MusicTrackList { MusicTrackList(items: []) }
}

extension RemoteStudioDataService {
    public func schedulePlan(_ planId: EntityID, _ input: PlanScheduleInput) async throws -> PlanScheduleResult {
        try await client.schedulePlan(planId, input)
    }
    public func oauthAppConfig() async throws -> OAuthAppConfig { try await client.oauthAppConfig() }
    public func startOAuthFlow(_ input: OAuthFlowStart) async throws -> OAuthFlowStarted {
        try await client.startOAuthFlow(input)
    }
    public func oauthFlow(_ id: EntityID) async throws -> OAuthFlow { try await client.oauthFlow(id) }
    public func confirmOAuthFlow(_ id: EntityID, selections: [MetaPageSelection]) async throws -> OAuthFlow {
        try await client.confirmOAuthFlow(id, OAuthFlowConfirm(selections: selections))
    }
    public func cancelOAuthFlow(_ id: EntityID) async throws -> OAuthFlow { try await client.cancelOAuthFlow(id) }
    public func musicTracks(brandId: EntityID) async throws -> MusicTrackList { try await client.musicTracks(brandId: brandId) }
}
