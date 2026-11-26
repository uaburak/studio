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
}
