import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// "/demo" on the phone: a local test conversation played into the real conversation model, the
/// simulated user answering every card through the model's own actions, nothing sent to the
/// app's conversation service (the sample backend here) and nothing listed in the drawer.
@Suite("StudioIOS chat demo")
@MainActor
struct IOSChatDemoTests {
    private func makeApp() async -> (IOSAppModel, SampleBackend) {
        let backend = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
        let defaults = UserDefaults(suiteName: "studio.ios.tests.\(UUID().uuidString)")!
        let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(), useSampleData: true)
        let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend, notifier: IOSNotifier(delivering: .silent))
        await app.load()
        return (app, backend)
    }

    @Test func slashDemoOpensALocalConversationWithoutSending() async throws {
        let (app, backend) = await makeApp()
        defer { withExtendedLifetime(app) {} }
        let before = try await backend.conversations().count
        let model = app.newConversationModel()
        model.composer.text = "/demo"
        await model.send()
        #expect(model.isDemo)
        #expect(model.id == "demo-conversation")
        #expect(model.demo != nil)
        #expect(model.composer.text.isEmpty)
        #expect(!app.conversations.contains { $0.id == "demo-conversation" })
        #expect(try await backend.conversations().count == before)
        await model.demo?.service.stop()
    }

    @Test func playsEveryStepAndAnswersTheCardsThroughTheModel() async throws {
        let (app, backend) = await makeApp()
        defer { withExtendedLifetime(app) {} }
        let before = try await backend.conversations().count
        let model = app.newConversationModel()
        model.startDemo(speed: 40)
        let demo = try #require(model.demo)
        let deadline = Date().addingTimeInterval(40)
        while Date() < deadline {
            if demo.progress.finished, model.messages.last?.role == .system, model.activeRun == nil { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        #expect(demo.progress.finished)
        // Only "retry" goes to the engine (the phone's error card has no retry button).
        let retries = demo.service.script.steps.filter { $0.kind == "retry" }.count
        #expect(await demo.service.fallbacks == retries)

        let parts = model.messages.flatMap(\.parts)
        let questions = parts.compactMap { part -> QuestionPart? in
            if case .question(let q) = part { return q }
            return nil
        }
        #expect(questions.count == 5 && questions.allSatisfy { $0.answer != nil })
        #expect(questions.first { $0.questionId == "q-siklik" }?.answer?.text == "Haftada 4, cuma günleri Reels")
        #expect(questions.first { $0.questionId == "q-not" }?.answer?.text == "Kampanya kodu: ZEYTIN10")
        let consents = parts.compactMap { part -> ConsentState? in
            if case .consent(let c) = part { return c.state }
            return nil
        }
        #expect(consents == [.allowed, .allowed, .denied, .expired])
        #expect(model.state?.plans.first?.status == .accepted)
        for id in ["demo-approval-1", "demo-approval-2", "demo-approval-3"] {
            #expect(app.approvals.records[id]?.status == .approved)
        }
        #expect(app.approvals.records["demo-approval-2"]?.approvedAssetId == "demo-gen-4")
        // The demo's records never reach the app's lists or its conversation service.
        #expect(!app.approvals.pendingIds.contains { $0.hasPrefix("demo-") })
        #expect(!app.conversations.contains { $0.id == "demo-conversation" })
        #expect(try await backend.conversations().count == before)
        let calls = Set(await demo.service.current.calls)
        #expect(calls.isSuperset(of: ["send", "answers", "consent", "plan.accept", "plan.generate", "approval.approve", "cancel"]))
    }
}
