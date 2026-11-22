import Foundation
import Testing
@testable import StudioKit

/// The chat demo ("/demo"): the shared script, the local engine and the service's clock. No API
/// client exists in any of them; the frames go through the real decoder and reducer.
@Suite("Chat demo")
struct ChatDemoTests {
    static let noSleep: @Sendable (Duration) async throws -> Void = { _ in }

    static func consents(_ parts: [MessagePart]) -> [ConsentState] {
        parts.compactMap { part -> ConsentState? in
            if case .consent(let consent) = part { return consent.state }
            return nil
        }
    }

    @Test func scriptIsBundledAndCoversEveryCardKind() throws {
        let script = try ChatDemoScript.bundled()
        #expect(script.stepMs == 2000)
        #expect(script.steps.count > 80)
        let kinds = script.coveredKinds
        for kind in [
            "text", "attachment", "tool_step", "progress:thinking", "progress:plan",
            "question:single", "question:multiple", "question:text",
            "consent:pending:schedule_content", "consent:pending:install_tool", "consent:expired:schedule_content",
            "plan_proposal", "approval_request", "content_ref", "error",
        ] {
            #expect(kinds.contains(kind), "missing \(kind)")
        }
        #expect(ChatDemoScript.isCommand("/demo") && ChatDemoScript.isCommand(" /TEST "))
        #expect(!ChatDemoScript.isCommand("/demo lütfen") && !ChatDemoScript.isCommand("demo"))
        #expect(ChatDemoScript.isDemoID("demo-approval-1") && !ChatDemoScript.isDemoID("abc"))
    }

    @Test func stepsPlayInOrderWithoutTheScreen() async throws {
        let script = try ChatDemoScript.bundled()
        let service = ChatDemoService(script: script, sleep: Self.noSleep)
        await service.runToEnd()
        let progress = await service.progress
        #expect(progress.finished && !progress.playing)
        let userSteps = script.steps.filter(\.isUserStep).count
        #expect(await service.fallbacks == userSteps)

        let engine = await service.current
        let state = engine.state
        // Every frame decoded and applied (none stepped past as unreadable, no gap).
        #expect(state.skippedFrames == 0 && !state.stale)
        let parts = state.messages.flatMap(\.parts)
        let questions = parts.compactMap { if case .question(let q) = $0 { q } else { nil } }
        #expect(questions.count == 5 && questions.allSatisfy { $0.answer != nil })
        #expect(questions.first { $0.questionId == "q-ton" }?.answer?.optionIds == ["samimi"])
        #expect(questions.first { $0.questionId == "q-platform" }?.answer?.optionIds == ["ig", "fb"])
        #expect(questions.first { $0.questionId == "q-siklik" }?.answer?.text == "Haftada 4, cuma günleri Reels")
        #expect(questions.first { $0.questionId == "q-not" }?.answer?.text == "Kampanya kodu: ZEYTIN10")
        #expect(questions.first { $0.questionId == "q-muzik" }?.answer?.isSkipped == true)
        let consents = Self.consents(parts)
        #expect(consents == [.allowed, .allowed, .denied, .expired])
        #expect(state.plans.first?.status == .accepted)
        #expect(state.plans.first?.items.filter { $0.generation?.status == .succeeded }.count == 3)
        #expect(engine.approvals.values.allSatisfy { $0.status == .approved })
        #expect(engine.approvals["demo-approval-2"]?.approvedAssetId == "demo-gen-4")
        #expect(state.messages.filter { $0.status == .cancelled }.count == 1)
        #expect(state.messages.filter { $0.status == .failed }.count == 1)
        #expect(state.activeRun == nil)
        #expect(state.messages.last?.role == .system)
        #expect(engine.live == .live)

        // The user's first message: the attached picture, the @alias and the @product.
        let first = try #require(state.messages.first { $0.role == .user })
        #expect(first.parts.contains { if case .attachment(let a) = $0 { a.assetId == "demo-photo-1" } else { false } })
        #expect(first.mentions?.map(\.alias) == ["image"])
        #expect(first.entityMentions?.map(\.id) == ["demo-product-1"])
        // The message written while a reply ran went out after Durdur, then the retry's resend.
        let userTexts = state.messages.filter { $0.role == .user }.map(\.plainText)
        #expect(userTexts.filter { $0 == "Hasat Reels'ini de şimdi üret." }.count == 2)
        #expect(userTexts.last == "Dur, Reels'i yarın yaparız.")
        #expect(Set(engine.calls) == ["send", "answers", "consent", "plan.accept", "plan.generate", "approval.approve", "cancel"])
    }

    @Test func userStepsCanBePlayedByTheChatThroughTheService() async throws {
        let script = try ChatDemoScript.bundled()
        let service = ChatDemoService(script: script, sleep: Self.noSleep)
        // Like the iPhone's conversation model: consent cards answered through the service API.
        await service.setHandlers(onUserStep: { [service] step in
            guard step.kind == "consent" else { return false }
            let engine = await service.current
            for message in engine.state.messages.reversed() {
                for part in message.parts {
                    if case .consent(let consent) = part, consent.state == .pending {
                        _ = try? await service.decideConsent(
                            conversationId: script.conversationId, messageId: message.id,
                            ConsentDecisionCreate(consentId: consent.consentId, allow: step.allow ?? true))
                        return true
                    }
                }
            }
            return false
        })
        await service.runToEnd()
        let consentSteps = script.steps.filter { $0.kind == "consent" }.count
        #expect(await service.fallbacks == script.steps.filter(\.isUserStep).count - consentSteps)
        let parts = await service.current.state.messages.flatMap(\.parts)
        #expect(Self.consents(parts) == [.allowed, .allowed, .denied, .expired])
    }

    @Test func restartStartsAFreshConversationAndOtherCallsStayOffline() async throws {
        let script = try ChatDemoScript.bundled()
        let service = ChatDemoService(script: script, sleep: Self.noSleep)
        await service.runToEnd()
        #expect(await !service.current.state.messages.isEmpty)
        await service.stop()
        await service.restart()
        await service.stop()
        #expect(await service.progress.generation == 1)
        await #expect(throws: StudioAPIError.self) {
            _ = try await service.createConversation(brandId: nil, title: "x")
        }
        await #expect(throws: StudioAPIError.self) {
            _ = try await service.renameAlias(conversationId: script.conversationId, aliasId: "a", to: "b")
        }
        #expect(try await service.conversations().isEmpty)
    }

    @Test func observersGetTheStateAndEveryChange() async throws {
        let script = try ChatDemoScript.bundled()
        let service = ChatDemoService(script: script, sleep: Self.noSleep)
        let stream = service.observe(script.conversationId)
        var iterator = stream.makeAsyncIterator()
        #expect(await iterator.next() == .state(.connecting(attempt: 1)))
        guard case .conversation(let initial)? = await iterator.next() else {
            Issue.record("no initial state")
            return
        }
        #expect(initial.conversation.id == script.conversationId && initial.messages.isEmpty)
        await service.runToEnd()
        var last: ConversationState?
        var sawLive = false
        while let event = await iterator.next() {
            if case .conversation(let s) = event { last = s }
            if case .state(.live) = event { sawLive = true }
            if last?.messages.last?.role == .system, last?.activeRun == nil, sawLive { break }
        }
        #expect(sawLive)
        #expect(last?.messages.last?.plainText.hasPrefix("Test senaryosu bitti") == true)
    }
}
