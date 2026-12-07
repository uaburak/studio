// The multi-question card: paging, "Diğer" text, Atla, the batch payload, the keyboard and the
// answered summary; the transcript groups adjacent question parts into one card.
import type { QuestionPart } from "@studio/contract";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { QuestionCard } from "../../src/renderer/components/chat/question-card.tsx";
import {
  BRIEF_CARD_NOTE,
  batchOf,
  chooseRow,
  emptyDraft,
  isBriefCard,
  rowsOf,
} from "../../src/renderer/lib/question-card.ts";
import { buildTranscript } from "../../src/renderer/lib/transcript.ts";
import { message, T } from "./fixtures.ts";

const motor: QuestionPart = {
  type: "question",
  questionId: "motor",
  header: "Motor",
  prompt: "Hangi motorla üreteyim?",
  mode: "single",
  options: [
    { id: "wecra", label: "Wecra", description: "Tuvalde düzenlenir" },
    {
      id: "html",
      label: "HTML",
      description: "Hızlı ve ucuz",
      recommended: true,
      preview: "┌────┐\n│ 1  │\n└────┘",
    },
  ],
  allowText: true,
  answer: null,
};
const adet: QuestionPart = {
  type: "question",
  questionId: "adet",
  header: "Platform",
  prompt: "Nerede paylaşalım?",
  mode: "multiple",
  options: [
    { id: "ig", label: "Instagram", description: null },
    { id: "fb", label: "Facebook", description: null },
  ],
  allowText: true,
  answer: null,
};

function renderCard(
  questions: QuestionPart[],
  answerAll = vi.fn(async (): Promise<string | null> => null),
) {
  const m = message("a1", "assistant", questions);
  const view = render(
    <QuestionCard message={m} questions={questions} busy={false} controller={{ answerAll }} />,
  );
  return { ...view, m, answerAll };
}

describe("question card model", () => {
  it("puts the recommended option first and adds Diğer", () => {
    expect(rowsOf(motor).map((r) => r.id)).toEqual(["html", "wecra", "__diger__"]);
    expect(rowsOf({ ...motor, allowText: false }).map((r) => r.id)).toEqual(["html", "wecra"]);
    expect(rowsOf({ ...motor, mode: "text", options: [] })).toEqual([]);
  });

  it("builds the batch: options, Diğer text only when picked, skips", () => {
    const rows = rowsOf(adet);
    let d = chooseRow(adet, emptyDraft(), rows[0] as never);
    d = { ...chooseRow(adet, d, rows[2] as never), text: " ikisi de " };
    const unpicked = { ...emptyDraft(), selected: ["html"], text: "unutulan" };
    expect(batchOf([motor, adet], { motor: unpicked, adet: d })).toEqual({
      answers: [
        { questionId: "motor", optionIds: ["html"] },
        { questionId: "adet", optionIds: ["ig"], text: "ikisi de" },
      ],
      skipped: [],
    });
    expect(batchOf([motor], { motor: { ...emptyDraft(), skipped: true } })).toEqual({
      answers: [],
      skipped: ["motor"],
    });
  });
});

describe("QuestionCard", () => {
  it("shows the chip, the pager, rows with (Önerilen) and the picked option's preview", async () => {
    renderCard([motor, adet]);
    expect(screen.getByText("Cevabın bekleniyor")).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual([
      "HTML (Önerilen)Hızlı ve ucuz",
      "WecraTuvalde düzenlenir",
      "",
    ]);
    // "Diğer" is a mark and an input beside Atla / Gönder, not a labelled row.
    expect(radios[2]).toHaveAccessibleName("Diğer");
    expect(screen.getByRole("textbox", { name: "Diğer" })).toBeInTheDocument();
    await userEvent.click(radios[0] as HTMLElement);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    // No preview under the picked option (Burak: "ona gerek yok").
    expect(screen.queryByText(/│ 1/)).toBeNull();
    expect(screen.getByRole("button", { name: /İleri/ })).toBeInTheDocument();
  });

  it("pages through, keeps answers, and sends them all once with Gönder", async () => {
    const { m, answerAll } = renderCard([motor, adet]);
    // İleri without a pick: inline problem, stays.
    await userEvent.click(screen.getByRole("button", { name: /İleri/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("Bir seçenek seç ya da Atla.");
    await userEvent.click(screen.getByRole("radio", { name: /Wecra/ }));
    await userEvent.click(screen.getByRole("button", { name: /İleri/ }));
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByText("Nerede paylaşalım?")).toBeInTheDocument();
    // Multiple: checkboxes; Diğer opens its field.
    await userEvent.click(screen.getByRole("checkbox", { name: "Instagram" }));
    await userEvent.type(screen.getByPlaceholderText("Kendi cevabını yaz"), "TikTok");
    // Back and forth keeps the first answer.
    await userEvent.click(screen.getByRole("button", { name: "Önceki soru" }));
    expect(screen.getByRole("radio", { name: /Wecra/ })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(screen.getByRole("button", { name: "Sonraki soru" }));
    await userEvent.click(screen.getByRole("button", { name: /Gönder/ }));
    expect(answerAll).toHaveBeenCalledTimes(1);
    expect(answerAll).toHaveBeenCalledWith(m, {
      answers: [
        { questionId: "motor", optionIds: ["wecra"] },
        { questionId: "adet", optionIds: ["ig"], text: "TikTok" },
      ],
      skipped: [],
    });
  });

  it("says when the card is the generation's brief check (one card, skippable)", () => {
    const fiyat: QuestionPart = {
      type: "question",
      questionId: "brief-price.date-run1-1",
      header: "Kampanya",
      prompt: "“Kış indirimi”: fiyat ya da indirim oranı ve kampanyanın tarihi / koşulu ne olsun?",
      mode: "text",
      options: [],
      allowText: false,
      answer: null,
    };
    expect(isBriefCard([fiyat])).toBe(true);
    expect(isBriefCard([fiyat, motor])).toBe(false);
    renderCard([fiyat]);
    expect(screen.getByText(BRIEF_CARD_NOTE)).toBeTruthy();
    expect(screen.getByText("Kampanya")).toBeTruthy();
    renderCard([motor]);
    expect(screen.getAllByText(BRIEF_CARD_NOTE)).toHaveLength(1);
  });

  it("⇧↩ breaks the line in the Diğer field, ↩ goes on", async () => {
    const { answerAll } = renderCard([motor]);
    const input = screen.getByRole("textbox", { name: "Diğer" });
    await userEvent.type(input, "Bir{Shift>}{Enter}{/Shift}iki");
    expect(input).toHaveValue("Bir\niki");
    expect(answerAll).not.toHaveBeenCalled();
    await userEvent.type(input, "{Enter}");
    await waitFor(() => expect(answerAll).toHaveBeenCalledTimes(1));
  });

  it("typing in the Diğer input picks it; picking an option clears it", async () => {
    const { answerAll } = renderCard([motor]);
    const input = screen.getByRole("textbox", { name: "Diğer" });
    await userEvent.click(input);
    expect(screen.getByRole("radio", { name: "Diğer" })).toHaveAttribute("aria-checked", "true");
    await userEvent.type(input, "Kod");
    await userEvent.click(screen.getByRole("radio", { name: /HTML/ }));
    expect(input).toHaveValue("");
    await userEvent.type(input, "Kod");
    expect(screen.getByRole("radio", { name: /HTML/ })).toHaveAttribute("aria-checked", "false");
    await userEvent.click(screen.getByRole("button", { name: /Gönder/ }));
    expect(answerAll).toHaveBeenCalledWith(expect.anything(), {
      answers: [{ questionId: "motor", optionIds: [], text: "Kod" }],
      skipped: [],
    });
  });

  it("Diğer needs its text; Atla skips a question", async () => {
    const { answerAll } = renderCard([motor, adet]);
    await userEvent.type(screen.getByPlaceholderText("Kendi cevabını yaz"), "Kod motoru");
    await userEvent.click(screen.getByRole("button", { name: /İleri/ }));
    await userEvent.click(screen.getByRole("button", { name: "Atla" }));
    expect(answerAll).toHaveBeenCalledWith(expect.anything(), {
      answers: [{ questionId: "motor", optionIds: [], text: "Kod motoru" }],
      skipped: ["adet"],
    });
  });

  it("keys: ↓/↑ move between rows, Space picks, ⌘↩ goes on, ←/→ switch questions", async () => {
    const { answerAll } = renderCard([motor, adet]);
    const group = screen.getByRole("group", { name: "Ajanın sorusu" });
    const radios = screen.getAllByRole("radio");
    (radios[0] as HTMLElement).focus();
    fireEvent.keyDown(group, { key: "ArrowDown" });
    expect(radios[1]).toHaveFocus();
    fireEvent.keyDown(group, { key: "ArrowDown" });
    // Past the last row: the Diğer input; ↑ comes back.
    expect(screen.getByRole("textbox", { name: "Diğer" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Diğer" }), { key: "ArrowUp" });
    expect(radios[1]).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    fireEvent.keyDown(group, { key: "Enter", metaKey: true });
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Facebook" }));
    fireEvent.keyDown(screen.getByRole("group", { name: "Ajanın sorusu" }), {
      key: "Enter",
      metaKey: true,
    });
    await waitFor(() => expect(answerAll).toHaveBeenCalledTimes(1));
    expect(answerAll).toHaveBeenCalledWith(expect.anything(), {
      answers: [
        { questionId: "motor", optionIds: ["wecra"] },
        { questionId: "adet", optionIds: ["fb"] },
      ],
      skipped: [],
    });
  });

  it("shows the server's problem inline and is disabled while sending", async () => {
    let finish: (v: string | null) => void = () => undefined;
    const answerAll = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          finish = resolve;
        }),
    );
    renderCard([motor], answerAll);
    await userEvent.click(screen.getByRole("radio", { name: /HTML/ }));
    await userEvent.click(screen.getByRole("button", { name: /Gönder/ }));
    expect(screen.getByRole("button", { name: /Gönderiliyor/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Atla" })).toBeDisabled();
    finish("question motor was already answered");
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("question motor was already answered"),
    );
    expect(screen.getByRole("button", { name: /Gönder/ })).toBeEnabled();
  });

  it("answered: a compact read-only summary (old parts without the new fields too)", () => {
    const answered: QuestionPart[] = [
      { ...motor, answer: { optionIds: ["html"], text: null, answeredAt: T } },
      { ...adet, answer: { optionIds: [], text: null, answeredAt: T, skipped: true } },
      {
        type: "question",
        questionId: "old",
        prompt: "Eski soru?",
        mode: "text",
        options: [],
        allowText: false,
        answer: { optionIds: [], text: "Salı", answeredAt: T },
      },
    ];
    renderCard(answered);
    expect(screen.queryByText("Cevabın bekleniyor")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("HTML")).toBeInTheDocument();
    expect(screen.getByText("Atlandı")).toBeInTheDocument();
    expect(screen.getByText("“Salı”")).toBeInTheDocument();
    expect(screen.getByText("Eski soru?")).toBeInTheDocument();
  });

  it("an old single question without the new fields still answers", async () => {
    const old: QuestionPart = {
      type: "question",
      questionId: "q0",
      prompt: "Kaç post?",
      mode: "single",
      options: [
        { id: "8", label: "8", description: null },
        { id: "12", label: "12", description: null },
      ],
      allowText: false,
      answer: null,
    };
    const { answerAll } = renderCard([old]);
    expect(screen.queryByText(/1 \/ 1/)).toBeNull();
    expect(screen.queryByRole("radio", { name: "Diğer" })).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: "12" }));
    await userEvent.click(screen.getByRole("button", { name: /Gönder/ }));
    expect(answerAll).toHaveBeenCalledWith(expect.anything(), {
      answers: [{ questionId: "q0", optionIds: ["12"] }],
      skipped: [],
    });
  });
});

describe("transcript", () => {
  it("groups adjacent question parts into one card", () => {
    const items = buildTranscript({
      hasState: true,
      messages: [
        message("a1", "assistant", [
          { type: "text", text: "Birkaç sorum var." },
          motor,
          adet,
          { type: "text", text: "Sonra." },
        ]),
      ],
    });
    const assistant = items.find((i) => i.kind === "assistant");
    const blocks = assistant?.kind === "assistant" ? assistant.blocks : [];
    expect(blocks.map((b) => b.kind)).toEqual(["text", "question", "text"]);
    const card = blocks[1];
    expect(card?.kind === "question" && card.questions.map((q) => q.questionId)).toEqual([
      "motor",
      "adet",
    ]);
  });
});
