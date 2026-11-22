import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// The question card on the phone: paging, "Diğer" text, Atla, one batch answer.
@Suite("StudioIOS question card")
@MainActor
struct IOSQuestionCardTests {
    private func makeApp() async -> (IOSAppModel, IOSConversationModel) {
        var data = SampleData(now: .now)
        let id = SampleData.lansmanConversation
        if var list = data.messages[id], let at = list.firstIndex(where: { $0.id == "m-l2" }) {
            list[at].parts.append(.question(QuestionPart(
                questionId: "kanal", header: "Kanal", prompt: "Hangi hesaplarda?", mode: .multiple,
                options: [QuestionOption(id: "ig", label: "Instagram", recommended: true, preview: "[ reels ]"), QuestionOption(id: "fb", label: "Facebook")],
                allowText: true)))
            data.messages[id] = list
        }
        let backend = SampleBackend(data: data, uploadDelay: .zero)
        let defaults = UserDefaults(suiteName: "studio.ios.tests.\(UUID().uuidString)")!
        let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(), useSampleData: true)
        let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend, notifier: IOSNotifier(delivering: .silent))
        await app.load()
        let model = app.conversationModel(id)
        let deadline = Date().addingTimeInterval(3)
        while model.state == nil && Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
        return (app, model)
    }

    private func questions(_ model: IOSConversationModel) throws -> (Message, [QuestionPart]) {
        let message = try #require(model.messages.first { $0.id == "m-l2" })
        let groups = QuestionCard.groups(message.parts)
        return (message, try #require(groups.first))
    }

    @Test func pagesChecksAndSendsTheWholeCardOnce() async throws {
        let (app, model) = await makeApp()
        // The model holds its app unowned: keep the app alive for the whole test.
        defer { withExtendedLifetime(app) {} }
        let (message, card) = try questions(model)
        #expect(card.map(\.questionId) == ["launch-date", "kanal"])
        let key = model.questionCardKey(message, card)

        // İleri without a pick: the problem shows inline, the page stays.
        await model.advanceQuestionCard(message, card, skip: false)
        #expect(model.questionErrors[key] == "Bir seçenek seç ya da Atla.")
        #expect(model.questionCards[key]?.page ?? 0 == 0)

        // "Diğer" with its text.
        model.chooseQuestionRow(message, card, card[0], rowId: QuestionCard.otherRowId)
        #expect(model.focusQuestionText == message.id + "launch-date")
        model.setQuestionText(message, card[0], "  22 Kasım ")
        await model.advanceQuestionCard(message, card, skip: false)
        #expect(model.questionCards[key]?.page == 1)
        #expect(model.questionErrors[key] == nil)

        // The view builds for the second page (pager, checkmarks, preview).
        model.chooseQuestionRow(message, card, card[1], rowId: "ig")
        let view = ChatViews.questionCard(message: message, questions: card, context: ChatCellContext(
            model: model, onMention: { _ in }, onAttachment: { _, _ in }, onOpenPost: { _ in }, onEditPlan: { _ in }))
        view.layoutIfNeeded()
        #expect(view.subviews.isEmpty == false)

        // Atla on the last question sends everything at once.
        await model.advanceQuestionCard(message, card, skip: true)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if let updated = model.messages.first(where: { $0.id == "m-l2" }),
               QuestionCard.groups(updated.parts).first?.allSatisfy({ $0.answer != nil }) == true { break }
            try? await Task.sleep(for: .milliseconds(20))
        }
        let updated = try #require(model.messages.first { $0.id == "m-l2" })
        let answered = try #require(QuestionCard.groups(updated.parts).first)
        #expect(answered[0].answer?.text == "22 Kasım")
        #expect(answered[0].answer?.optionIds == [])
        #expect(answered[1].answer?.isSkipped == true)
        #expect(model.questionCards[key] == nil)
        #expect(model.busyQuestions.isEmpty)
        let summary = ChatViews.questionCard(message: updated, questions: answered, context: ChatCellContext(
            model: model, onMention: { _ in }, onAttachment: { _, _ in }, onOpenPost: { _ in }, onEditPlan: { _ in }))
        #expect(summary is IOSCardView)
    }
}
