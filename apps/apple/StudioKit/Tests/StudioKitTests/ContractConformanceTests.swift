import Foundation
import Testing
@testable import StudioKit

/// The Swift models against samples built from the API's own schema (apps/mcp/openapi.json,
/// generated from packages/contract) by apps/apple/scripts/contract-samples.mjs — not from
/// hand-written JSON, which is how `editorDocument.formatVersion` (a key the API never sends)
/// slipped through. `minimal`: required fields only, nullable ones null; `full`: every field.
/// Each sample must decode, and survive a round trip through the phone's disk copy.
@Suite("Models decode what the contract allows")
struct ContractConformanceTests {
    private static func samples() throws -> [String: [String: JSONValue]] {
        let url = try #require(Bundle.module.url(forResource: "contract-samples", withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode([String: [String: JSONValue]].self, from: Data(contentsOf: url))
    }

    private static func check<T: Codable>(_ type: T.Type, _ name: String) throws {
        let all = try samples()
        let entry = try #require(all[name], "no sample for \(name)")
        for (mode, value) in entry {
            let data = try JSONEncoder().encode(value)
            let decoded: T
            do {
                decoded = try StudioJSON.decoder().decode(T.self, from: data)
            } catch {
                Issue.record("\(name) (\(mode)) does not decode: \(error)")
                continue
            }
            // What the phone writes to disk reads back.
            let stored = try StudioJSON.encoder().encode(decoded)
            #expect(throws: Never.self, "\(name) (\(mode)) does not survive the disk copy") {
                _ = try StudioJSON.decoder().decode(T.self, from: stored)
            }
        }
    }

    @Test func brand() throws { try Self.check(Brand.self, "Brand") }
    @Test func product() throws { try Self.check(BrandProduct.self, "BrandProduct") }
    @Test func asset() throws { try Self.check(Asset.self, "Asset") }
    @Test func content() throws { try Self.check(Content.self, "Content") }
    @Test func version() throws { try Self.check(ContentVersion.self, "ContentVersion") }
    @Test func versionSummary() throws { try Self.check(ContentVersionSummary.self, "ContentVersionSummary") }
    @Test func schedule() throws { try Self.check(Schedule.self, "Schedule") }
    @Test func plan() throws { try Self.check(Plan.self, "Plan") }
    @Test func planItem() throws { try Self.check(PlanItem.self, "PlanItem") }
    @Test func approval() throws { try Self.check(ApprovalRequest.self, "ApprovalRequest") }
    @Test func conversation() throws { try Self.check(Conversation.self, "Conversation") }
    @Test func job() throws { try Self.check(Job.self, "Job") }
    @Test func socialAccount() throws { try Self.check(SocialAccount.self, "SocialAccount") }
    @Test func oauthFlow() throws { try Self.check(OAuthFlow.self, "OAuthFlow") }
    @Test func oauthFlowStarted() throws { try Self.check(OAuthFlowStarted.self, "OAuthFlowStarted") }
    @Test func planScheduleResult() throws { try Self.check(PlanScheduleResult.self, "PlanScheduleResult") }
    @Test func musicTrack() throws { try Self.check(MusicTrack.self, "MusicTrack") }
    @Test func musicTrackList() throws { try Self.check(MusicTrackList.self, "MusicTrackList") }

    /// Every sample has the three shapes (`latest`: the newest value of every enum).
    @Test func everyModelHasItsLatestSample() throws {
        for (name, entry) in try Self.samples() {
            #expect(Set(entry.keys) == ["minimal", "full", "latest"], "\(name)")
        }
    }

    // MARK: Enums

    private static func enums() throws -> [String: [String]] {
        let url = try #require(Bundle.module.url(forResource: "contract-enums", withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode([String: [String]].self, from: Data(contentsOf: url))
    }

    /// A newer server's value decodes as `unknown` (never a failed list), but the phone cannot
    /// name it or act on it: every value the contract defines must be a known case here.
    @Test func openEnumsKnowEveryContractValue() throws {
        let all = try Self.enums()
        var missing: [String] = []
        func check<E: OpenEnum>(_ type: E.Type, _ name: String) {
            guard let values = all[name], !values.isEmpty else {
                missing.append("\(name): not in the contract")
                return
            }
            for value in values where E(rawValue: value) == nil || E(rawValue: value) == E.unknown {
                missing.append("\(name).\(value)")
            }
        }
        check(APIErrorCode.self, "ErrorCode")
        check(Platform.self, "Platform")
        check(AgentModel.self, "AgentModel")
        check(AgentEffort.self, "AgentEffort")
        check(JobStatus.self, "JobStatus")
        check(ContentType.self, "ContentType")
        check(ContentStatus.self, "ContentStatus")
        check(ContentVersionOrigin.self, "ContentVersionOrigin")
        check(ScheduleStatus.self, "ScheduleStatus")
        check(ScheduleDelivery.self, "ScheduleDelivery")
        check(PublishLogStatus.self, "PublishLogStatus")
        check(PublishingMode.self, "PublishingMode")
        check(SocialAccountStatus.self, "SocialAccountStatus")
        check(TokenHealthStatus.self, "TokenHealthStatus")
        check(AssetKind.self, "AssetKind")
        check(AssetSource.self, "AssetSource")
        check(BrandStatus.self, "BrandStatus")
        check(SeriesConsistency.self, "SeriesConsistency")
        check(BrandProfileStatus.self, "BrandProfileStatus")
        check(GenerationEngine.self, "GenerationEngine")
        check(BrandSkillOrigin.self, "BrandSkillOrigin")
        check(PlanStatus.self, "PlanStatus")
        check(PlanItemStatus.self, "PlanItemStatus")
        check(ImageSlotExpectation.self, "ImageSlotExpectation")
        check(PlanGenerateSkipReason.self, "PlanGenerateSkipReason")
        check(PlanScheduleSkipReason.self, "PlanScheduleSkipReason")
        check(OAuthPlatform.self, "OAuthPlatform")
        check(OAuthFlowStatus.self, "OAuthFlowStatus")
        check(MusicTempo.self, "MusicTempo")
        check(MusicTrackOrigin.self, "MusicTrackOrigin")
        check(MusicAnalysisStatus.self, "MusicAnalysisStatus")
        check(ApprovalKind.self, "ApprovalKind")
        check(ApprovalStatus.self, "ApprovalStatus")
        check(ConversationStatus.self, "ConversationStatus")
        check(ConversationAudience.self, "ConversationAudience")
        check(MessageRole.self, "MessageRole")
        check(MessageStatus.self, "MessageStatus")
        check(MessageAuthorKind.self, "MessageAuthorKind")
        check(QuestionMode.self, "QuestionMode")
        check(ProgressState.self, "ProgressState")
        check(ToolStepState.self, "ToolStepState")
        check(ConsentState.self, "ConsentState")
        check(AgentRunStatus.self, "AgentRunStatus")
        check(CheckStatus.self, "CheckStatus")
        check(CheckCategory.self, "CheckCategory")
        check(CheckStrictness.self, "CheckStrictness")
        check(CheckTrigger.self, "CheckTrigger")
        check(ClientShareMode.self, "ClientShareMode")
        check(ClientShareState.self, "ClientShareState")
        check(ClientDecisionSource.self, "ClientDecisionSource")
        check(ClientContentState.self, "ClientContentState")
        check(ClientFeedbackAuthor.self, "ClientFeedbackAuthor")
        check(ClientFeedbackKind.self, "ClientFeedbackKind")
        check(ClientMessageAuthor.self, "ClientMessageAuthor")
        check(TemplateKind.self, "TemplateKind")
        check(TemplateFieldKind.self, "TemplateFieldKind")
        check(TemplateFillMode.self, "TemplateFillMode")
        check(UserRole.self, "UserRole")
        check(UserStatus.self, "UserStatus")
        check(SessionPlatform.self, "SessionPlatform")
        check(AccessCapability.self, "AccessCapability")
        check(BrandUserRole.self, "BrandUserRole")
        check(DevicePlatform.self, "DevicePlatform")
        check(HostAppearance.self, "HostAppearance")
        check(HostKeyName.self, "HostKeyName")
        check(HostRoute.self, "HostRoute")
        check(HostSettingsChangeStatus.self, "HostSettingsChangeStatus")
        check(AIKeyProvider.self, "AiKeyProvider")
        check(AIProvider.self, "AiProvider")
        check(AIProviderState.self, "AiProviderState")
        check(AISpendProvider.self, "AiSpendProvider")
        check(ClaudeLimitMode.self, "ClaudeLimitMode")
        check(ClaudeLimitChoice.self, "ClaudeLimitChoice")
        check(ClaudeAccountStatus.self, "ClaudeAccountStatus")
        check(GeminiAccountStatus.self, "GeminiAccountStatus")
        check(GeminiMode.self, "GeminiMode")
        check(ToolID.self, "ToolId")
        check(ToolState.self, "ToolState")
        check(SpecialDayCategory.self, "SpecialDayCategory")
        check(SectorTag.self, "SectorTag")
        check(MentionEntityKind.self, "MentionEntityKind")
        #expect(missing.isEmpty, "values the phone does not know: \(missing.joined(separator: ", "))")
    }

    /// Job types are open (any string decodes); each one the contract defines has a Turkish label
    /// for the job lists instead of its raw name.
    @Test func everyJobTypeHasATurkishLabel() throws {
        let types = try #require(try Self.enums()["JobType"])
        #expect(types.contains("music.generate"))
        let raw = types.filter { JobType(rawValue: $0).label == $0 }
        #expect(raw.isEmpty, "no label: \(raw)")
    }

    /// Values a newer server may add decode as `unknown`, and the response around them survives.
    @Test func unknownValuesDecodeSafely() throws {
        let error = StudioAPIError.from(status: 409, body: Data(#"{"error":{"code":"quota_gone","message":"Yeni bir sınır doldu."}}"#.utf8))
        #expect(error.code == .unknown)
        #expect(error.errorDescription == "Yeni bir sınır doldu.")
        var job = try #require(try Self.samples()["Job"]?["full"])
        if case .object(var object) = job {
            object["type"] = .string("video.upscale")
            object["status"] = .string("paused")
            job = .object(object)
        }
        let decoded = try StudioJSON.decoder().decode(Job.self, from: JSONEncoder().encode(job))
        #expect(decoded.type.rawValue == "video.upscale")
        #expect(decoded.type.label == "video.upscale")
        #expect(decoded.status == .unknown)
        var flow = try #require(try Self.samples()["OAuthFlow"]?["full"])
        if case .object(var object) = flow {
            object["status"] = .string("waiting_for_2fa")
            object["platform"] = .string("tiktok")
            flow = .object(object)
        }
        let decodedFlow = try StudioJSON.decoder().decode(OAuthFlow.self, from: JSONEncoder().encode(flow))
        #expect(decodedFlow.status == .unknown && decodedFlow.status.isFinished)
        #expect(decodedFlow.platform == .unknown)
        var result = try #require(try Self.samples()["PlanScheduleResult"]?["latest"])
        if case .object(var object) = result {
            object["basis"] = .string("ai")
            result = .object(object)
        }
        #expect(try StudioJSON.decoder().decode(PlanScheduleResult.self, from: JSONEncoder().encode(result)).basis == .unknown)
    }
}
