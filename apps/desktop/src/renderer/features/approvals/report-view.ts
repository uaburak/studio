// The check report of a product picture, read for people (2026-12-07, Burak: "bu bilgiler daha
// anlaşılır olmalı, maddeleri güzel ayır"): one verdict instead of two contradicting marks, one
// short sentence, each problem on its own line in plain Turkish ("Ürün üst metne giriyor"),
// label mistakes as "Beklenen / Görselde" pairs, and every try as its own row.
import type {
  ApprovalAttempt,
  ApprovalCheckItem,
  ApprovalCheckReport,
  ApprovalRequest,
} from "@studio/contract";

export type Verdict = "ready" | "look" | "asks" | "rejected" | "replaced";

/** One verdict for the card and its row: ready, needs a look, still asks, or decided otherwise. */
export function verdictOf(approval: ApprovalRequest): Verdict {
  if (approval.status === "pending") return "asks";
  if (approval.status === "rejected") return "rejected";
  if (approval.status === "superseded") return "replaced";
  const report = approval.checkReport;
  return report && (!report.passed || report.needsReview) ? "look" : "ready";
}

export const VERDICT_TEXT: Record<Verdict, string> = {
  ready: "hazır",
  look: "bakman gerekiyor",
  asks: "onay bekliyor",
  rejected: "reddedildi",
  replaced: "yeniden üretildi",
};

export interface LabelPair {
  expected: string;
  seen: string;
}

/** One problem, split for reading: its kind ("Yerleşim"), the sentence, label pairs if any. */
export interface Problem {
  kind: string;
  text: string;
  pairs: LabelPair[];
}

const capital = (text: string) =>
  text ? text.charAt(0).toLocaleUpperCase("tr-TR") + text.slice(1) : text;

/** "yerleşim hatası" → "Yerleşim"; "istenmeyen yazı/logo" → "İstenmeyen yazı/logo". */
function kindOf(raw: string): string {
  return capital(raw.trim().replace(/\s+hatası$/i, ""));
}

const PAIR_WROTE = /'([^']{2,200})' yazısı '([^']{1,200})' olmuş/g;
const PAIR_SEEN = /Beklenen '([^']{2,200})', görselde[^']*'([^']{1,200})'/g;

function labelPairs(text: string): LabelPair[] {
  const pairs: LabelPair[] = [];
  for (const re of [PAIR_WROTE, PAIR_SEEN]) {
    for (const m of text.matchAll(re)) {
      const expected = (m[1] ?? "").trim();
      const seen = (m[2] ?? "").trim();
      if (expected && !pairs.some((p) => p.expected === expected)) pairs.push({ expected, seen });
    }
  }
  return pairs;
}

/** A problem line of the worker ("yerleşim hatası: ürün üstteki metin bandına giriyor (…)"). */
export function readProblem(line: string): Problem {
  const at = line.indexOf(": ");
  const head = at > 0 && at <= 40 ? line.slice(0, at) : "";
  const body = (head ? line.slice(at + 2) : line).trim();
  const kind = head ? kindOf(head) : "Sorun";
  const pairs = labelPairs(body);
  if (pairs.length > 0) {
    return {
      kind,
      text:
        pairs.length === 1
          ? "Etiketteki bir satır bozulmuş"
          : `Etikette ${pairs.length} satır bozulmuş`,
      pairs,
    };
  }
  // "etiket yazısı: …" inside the body repeats the kind: drop it.
  const text = body
    .replace(/^etiket yazısı:\s*/i, "")
    .replace(/…$/, "")
    .trim();
  return { kind, text: capital(text), pairs: [] };
}

/** A failed check item as a problem ("yerleşim hatası" + its note). */
export function itemProblem(item: ApprovalCheckItem): Problem {
  const generic = /hatası$/i.test(item.aspect.trim());
  if (item.note) {
    const read = readProblem(`${item.aspect}: ${item.note}`);
    return generic ? read : { ...read, kind: capital(item.aspect.trim()) };
  }
  return { kind: kindOf(item.aspect), text: "Kontrolden geçmedi", pairs: [] };
}

/** The problems of the picture that is shown (the failed items of the report). */
export function shownProblems(report: ApprovalCheckReport): Problem[] {
  return report.items.filter((i) => !i.ok).map(itemProblem);
}

/** A warning inside a passed item ("Uyarı: ürün kutusunun üstünden %4 taşıyor; …"). */
export function itemWarning(item: ApprovalCheckItem): string | null {
  const at = item.note.indexOf("Uyarı:");
  if (at < 0) return null;
  return capital(
    item.note
      .slice(at + "Uyarı:".length)
      .trim()
      .replace(/\.$/, ""),
  );
}

export function chosenAttempt(report: ApprovalCheckReport): ApprovalAttempt | null {
  return report.attempts?.find((a) => a.outcome === "chosen") ?? null;
}

/** One sentence: what happened over the tries and what the shown picture is. */
export function reportSentence(report: ApprovalCheckReport | null): string {
  if (!report) return "Yapay zekâ kontrolü çalışmadı; görsele kendin bak.";
  const tries = report.attempts?.length ?? 1;
  const chosen = chosenAttempt(report);
  if (report.passed && !report.needsReview) {
    if (tries <= 1) return "Ürün referans fotoğraflarıyla aynı; kontrol temiz.";
    return `${chosen?.attempt ?? tries}. denemede kontrolden geçti; ürün referansla aynı.`;
  }
  if (tries > 1)
    return `${tries} denemenin hiçbiri tam geçmedi; en iyisi${chosen ? ` (${chosen.attempt}. deneme)` : ""} kullanıldı.`;
  return "Kontrol bir sorun buldu; görsele bir bak.";
}

export const OUTCOME_TEXT: Record<ApprovalAttempt["outcome"], string> = {
  chosen: "seçildi",
  retried: "yeniden üretildi",
  discarded: "kullanılmadı",
};
