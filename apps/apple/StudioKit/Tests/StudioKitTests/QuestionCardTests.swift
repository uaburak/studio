import Foundation
import Testing
@testable import StudioKit

/// Multi-question cards: the new wire fields and the batch answer (`/answers`).
@Suite("Question cards")
struct QuestionCardTests {
    @Test func decodesCardFieldsAndOldPartsWithoutThem() throws {
        let json = #"""
        {"id":"m1","conversationId":"c1","role":"assistant","status":"complete","parts":[
          {"type":"question","questionId":"q1","header":"Motor","prompt":"Hangi motor?","mode":"single",
           "options":[{"id":"html","label":"HTML","description":"Hızlı","recommended":true,"preview":"┌─┐"},
                      {"id":"wecra","label":"Wecra","description":null}],
           "allowText":true,"answer":{"optionIds":[],"text":null,"answeredAt":"2026-11-16T10:00:00.000Z","skipped":true}},
          {"type":"question","questionId":"q0","prompt":"Eski?","mode":"single",
           "options":[{"id":"a","label":"A","description":null},{"id":"b","label":"B","description":null}],
           "allowText":false,"answer":null}
        ],"createdAt":"2026-11-16T10:00:00.000Z","updatedAt":"2026-11-16T10:00:00.000Z"}
        """#
        let message = try StudioJSON.decoder().decode(Message.self, from: Data(json.utf8))
        guard case .question(let card) = message.parts[0], case .question(let old) = message.parts[1] else {
            Issue.record("unexpected parts \(message.parts)")
            return
        }
        #expect(card.header == "Motor")
        #expect(card.options[0].isRecommended && card.options[0].preview == "┌─┐")
        #expect(!card.options[1].isRecommended && card.options[1].preview == nil)
        #expect(card.answer?.isSkipped == true)
        #expect(old.header == nil && old.answer == nil && old.options.allSatisfy { !$0.isRecommended })
    }

    @Test func skippedAnswersTakeNothing() {
        let q = QuestionPart(questionId: "q", prompt: "?", mode: .single, options: [
            QuestionOption(id: "a", label: "A"), QuestionOption(id: "b", label: "B"),
        ])
        #expect(q.check(optionIds: [], text: nil, skipped: true) == nil)
        #expect(q.check(optionIds: ["a"], text: nil, skipped: true) != nil)
        #expect(q.check(optionIds: [], text: nil) == "pick an option")
    }

    @Test func encodesTheBatchBody() throws {
        let body = QuestionAnswersCreate(
            answers: [QuestionAnswerCreate(questionId: "q1", optionIds: ["a"])],
            skipped: ["q2"])
        let data = try JSONEncoder().encode(body)
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        #expect((object?["skipped"] as? [String]) == ["q2"])
        #expect(((object?["answers"] as? [[String: Any]])?.first?["questionId"] as? String) == "q1")
    }

    @Test func cardModelRowsChoicesAndBatch() {
        let single = QuestionPart(questionId: "motor", header: "Motor", prompt: "Motor?", mode: .single, options: [
            QuestionOption(id: "wecra", label: "Wecra"),
            QuestionOption(id: "html", label: "HTML", recommended: true, preview: "[ ]"),
        ], allowText: true)
        let multi = QuestionPart(questionId: "yer", prompt: "Nerede?", mode: .multiple, options: [
            QuestionOption(id: "ig", label: "Instagram"), QuestionOption(id: "fb", label: "Facebook"),
        ], allowText: true)
        #expect(QuestionCard.rows(single).map(\.id) == ["html", "wecra", QuestionCard.otherRowId])
        #expect(QuestionCard.rows(QuestionPart(questionId: "t", prompt: "?", mode: .text, options: [])).isEmpty)

        var d = QuestionCard.choose(single, QuestionDraft(), rowId: "html")
        #expect(d.selected == ["html"] && !d.other)
        d = QuestionCard.choose(single, d, rowId: QuestionCard.otherRowId)
        #expect(d.selected.isEmpty && d.other)
        #expect(QuestionCard.problem(single, d) == "Kendi cevabını yaz ya da başka bir seçenek seç.")
        d.text = "  Kod  "
        #expect(QuestionCard.problem(single, d) == nil)

        var m = QuestionCard.choose(multi, QuestionDraft(), rowId: "ig")
        m = QuestionCard.choose(multi, m, rowId: "fb")
        m = QuestionCard.choose(multi, m, rowId: "ig")
        #expect(m.selected == ["fb"])
        #expect(QuestionCard.problem(multi, QuestionDraft()) == "Bir seçenek seç ya da Atla.")

        let body = QuestionCard.batch([single, multi], drafts: ["motor": d, "yer": QuestionDraft(skipped: true)])
        #expect(body.answers == [QuestionAnswerCreate(questionId: "motor", optionIds: [], text: "Kod")])
        #expect(body.skipped == ["yer"])

        let parts: [MessagePart] = [.text("a"), .question(single), .question(multi), .text("b"), .question(single)]
        #expect(QuestionCard.groups(parts).map { $0.map(\.questionId) } == [["motor", "yer"], ["motor"]])

        var answered = single
        answered.answer = QuestionAnswer(optionIds: ["html"], text: nil, answeredAt: .now)
        #expect(QuestionCard.summary(answered) == "HTML")
        answered.answer = QuestionAnswer(optionIds: [], text: nil, answeredAt: .now, skipped: true)
        #expect(QuestionCard.summary(answered) == "Atlandı")
    }

    @Test func sampleBackendAnswersACardAtOnceAndResumesOnce() async throws {
        var data = SampleData(now: .now)
        let options = [QuestionOption(id: "a", label: "A"), QuestionOption(id: "b", label: "B")]
        let message = Message(
            id: "m-card", conversationId: "c-card", role: .assistant,
            parts: [
                .question(QuestionPart(questionId: "q1", header: "Motor", prompt: "Motor?", mode: .single, options: options, allowText: true)),
                .question(QuestionPart(questionId: "q2", header: "Adet", prompt: "Adet?", mode: .multiple, options: options)),
            ],
            createdAt: .now, updatedAt: .now)
        data.messages["c-card"] = [message]
        let backend = SampleBackend(data: data, uploadDelay: .zero)

        // A bad answer writes nothing.
        await #expect(throws: StudioAPIError.self) {
            _ = try await backend.answerAll(conversationId: "c-card", messageId: "m-card", QuestionAnswersCreate(
                answers: [QuestionAnswerCreate(questionId: "q1", optionIds: ["a"]), QuestionAnswerCreate(questionId: "q2", optionIds: ["zz"])]))
        }
        let result = try await backend.answerAll(conversationId: "c-card", messageId: "m-card", QuestionAnswersCreate(
            answers: [QuestionAnswerCreate(questionId: "q1", optionIds: [], text: "Kendi cevabım")],
            skipped: ["q2"]))
        #expect(result.run != nil)
        guard case .question(let first) = result.message.parts[0], case .question(let second) = result.message.parts[1] else {
            Issue.record("unexpected parts")
            return
        }
        #expect(first.answer?.text == "Kendi cevabım" && first.answer?.isSkipped == false)
        #expect(second.answer?.isSkipped == true && second.answer?.optionIds == [])
    }
}
