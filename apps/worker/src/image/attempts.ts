/**
 * Tries of one product picture (docs/URETIM-RESIM.md "Ürün postu hattı", step 3): after every
 * paid generation the result is checked — the label read back (OCR, Turkish-aware), the vision
 * model's report against the reference photos, the product's box ratio / colours / cut edges /
 * second copy (`geometry.ts`), stray text in a composited scene — and judged here:
 *
 * - **passed**: no problem found, and the check could actually look (a picture nobody could
 *   check is never "passed");
 * - **retry**: problems that another try can fix, while tries are left (`maxAttempts`, default 3)
 *   and the budget allows (each try reserves the month's budget first; a refused reservation ends
 *   the tries, the best picture so far is kept);
 * - **stop**: passed, out of tries, out of budget, or nothing to check with (retrying blind only
 *   costs money).
 *
 * The next try gets a corrective prompt that names what broke and why. The best try is shown
 * (fewest / lightest problems, then the label's read score); when every try failed it is marked
 * "kontrol gerekli" with a plain report ("etiket okunamıyor: beklenen X, okunan Y").
 */
import type {
  ApprovalAttempt,
  ApprovalCheckItem,
  ApprovalCheckReport,
  ProductImageStrategy,
} from "@studio/contract";
import type { GeometryFinding } from "./geometry.ts";
import { type LabelCheck, labelTokens } from "./label-check.ts";
import { reportSummary } from "./verify.ts";
import {
  highFixText,
  liftOf,
  type PlacementAdjust,
  SEVERITY_MAX,
  shrinkOf,
  type ZoneFinding,
} from "./zone.ts";

/** How a try's placement was measured (zone.ts; handler `zoneOf`). */
export type ZoneMeasuredBy = "vision" | "model" | "vision_top" | null;

export type ProblemCode =
  | "label"
  | "shape"
  | "color"
  | "extra_text"
  | "cropped"
  | "ghost"
  | "placement"
  | "blank_band"
  | "other";

export interface AttemptProblem {
  code: ProblemCode;
  /** Turkish: "'NITRO-PLUS' yazısı 'NITRO-PIUS' olmuş". */
  note: string;
  /** English, for the corrective prompt (optional: a default per code is used). */
  fix?: string;
  /**
   * How far off (0…1, a headline-band intrusion up to SEVERITY_MAX; zone fit): added to the
   * penalty so the closest try wins.
   */
  severity?: number;
  /** Zone fit: > 0 the product stood too high by this share of the frame, < 0 too low. */
  vertical?: number;
  /** Zone fit, too high / too big: the measured product against the aimed box (zone.ts). */
  adjust?: PlacementAdjust;
}

export interface AttemptEvaluation {
  passed: boolean;
  /** False when nothing could look at the picture (no OCR, no model): retrying is blind. */
  verifiable: boolean;
  problems: AttemptProblem[];
  /** Lower is better (weighted problems). */
  penalty: number;
  /** The label's read score (0…1), when the label was read. */
  labelScore: number | null;
  /**
   * Report aspects not counted as faults (a label the model could only not READ — small print —
   * or the real product's own label in a composite): shown as fine in the report.
   */
  forgiven: string[];
  /**
   * The layout's placement could not be measured on this try (zone.ts: neither a fitting Vision
   * box nor the product's own box): not a fault, but not a fit either. `penalty` carries
   * `UNMEASURED_PLACEMENT_PENALTY` so such a try never beats a measured try with a small deviation
   * just because nothing was measured.
   */
  placementUncertain?: boolean;
}

/**
 * The penalty of a try whose placement could not be measured: as much as a placement fault of
 * medium size (weight 3 + one note 0.1 + severity 0.5). A measured try off by a little (severity
 * under 0.5, i.e. a few percent of the frame) still wins; one far off loses.
 */
export const UNMEASURED_PLACEMENT_PENALTY = 3.6;

/** How much a problem weighs when choosing the best try. */
export const PROBLEM_WEIGHT: Record<ProblemCode, number> = {
  label: 5,
  ghost: 4,
  cropped: 4,
  shape: 3,
  placement: 3,
  blank_band: 3,
  color: 2,
  extra_text: 2,
  other: 1,
};

export const PROBLEM_LABEL_TR: Record<ProblemCode, string> = {
  label: "etiket hatası",
  shape: "şekil/oran hatası",
  color: "renk hatası",
  extra_text: "istenmeyen yazı/logo",
  cropped: "ürün kesilmiş",
  ghost: "ikinci ürün",
  placement: "yerleşim hatası",
  blank_band: "boş/düz bant",
  other: "kalite sorunu",
};

/** The vision model's report aspects (verify.ts CHECK_ASPECTS) → problem codes. */
const ASPECT_CODES: Record<string, ProblemCode> = {
  "etiket yazısı": "label",
  logo: "label",
  "şekil ve oranlar": "shape",
  kapak: "shape",
  renkler: "color",
  "desen ve doku": "color",
  "eklenen ya da eksik öğe": "extra_text",
  "gerçekçilik ve kalite": "other",
};

/** Report items that say the check could not look (not a fault of the picture). */
function notChecked(item: ApprovalCheckItem): boolean {
  return (
    item.aspect.trim().toLocaleLowerCase("tr-TR") === "görsel kontrol" ||
    item.note.startsWith("Kontrol bu başlığı değerlendirmedi")
  );
}

/** "etiket okunamıyor: beklenen 'NITRO-PLUS 9+B', okunan 'NITRO PIUS'". */
export function labelProblemNote(check: LabelCheck): string {
  const expected = check.missing.length > 0 ? check.missing : check.expected;
  const exp = expected
    .slice(0, 3)
    .map((l) => `'${l}'`)
    .join(", ");
  const found = check.found
    .slice(0, 4)
    .map((l) => `'${l}'`)
    .join(", ");
  if (check.status === "unreadable") {
    return `etiket okunamıyor: beklenen ${exp || "(yok)"}, okunan ${found || "hiçbir yazı"}`;
  }
  return `etiket farklı: beklenen ${exp}, okunan ${found || "hiçbir yazı"}`;
}

/**
 * Judge one try. `labelCheck` is the composite's read-back (strategy B); `checkReport` the vision
 * model's report (with the OCR comparison folded in, verify.ts); `geometry` the deterministic
 * shape checks (strategy A, when the helper ran); `strayText` text read in a composited scene
 * outside the product.
 */
export function evaluateAttempt(input: {
  strategy: ProductImageStrategy;
  labelCheck?: LabelCheck | undefined;
  checkReport: ApprovalCheckReport | null;
  geometry?: readonly GeometryFinding[];
  strayText?: readonly string[];
  /** The zone checks (zone.ts): the product's box against the layout, blank overlay bands. */
  zone?: readonly ZoneFinding[];
  /** The zone's placement could not be (fully) measured: penalised as uncertain, not a fault. */
  zoneUncertain?: boolean;
  /**
   * The products' names and the brand: a label note whose only differences are secondary
   * (`minorLabelNote`) is a warning, never a fault, as long as these read right.
   */
  names?: readonly string[];
}): AttemptEvaluation {
  const problems: AttemptProblem[] = [];
  let looked = false;
  // No vision model could compare the picture ("Görsel kontrol"): never "passed", never retried.
  let blind = false;
  let labelScore: number | null = null;

  const label = input.labelCheck;
  if (
    label &&
    (label.status === "ok" || label.status === "mismatch" || label.status === "unreadable")
  ) {
    looked = true;
    labelScore = label.score;
    // A composite pastes the product's own pixels: its label cannot be wrong, only small or soft
    // for OCR — never a reason to try again (unreadable ≠ wrong).
    if (label.status !== "ok" && input.strategy !== "composite") {
      problems.push({ code: "label", note: labelProblemNote(label) });
    }
  }
  const forgiven: string[] = [];

  const report = input.checkReport;
  if (report) {
    for (const item of report.items) {
      if (notChecked(item)) {
        if (item.aspect.trim().toLocaleLowerCase("tr-TR") === "görsel kontrol" && !item.ok)
          blind = true;
        continue;
      }
      looked = true;
      if (item.ok) continue;
      const code = ASPECT_CODES[item.aspect.trim().toLocaleLowerCase("tr-TR")] ?? "other";
      // In a composite the product is the real photo: the model's doubts about the product's own
      // label / shape / colour are about the paste (size, light), the label read decides those.
      if (
        input.strategy === "composite" &&
        (code === "label" || code === "shape" || code === "color")
      ) {
        forgiven.push(item.aspect);
        continue;
      }
      // Only a main text read WRONG fails the label; text too small to read does not.
      if (code === "label" && unreadableOnly(item.note)) {
        forgiven.push(item.aspect);
        continue;
      }
      // Only an embossed / secondary word differs, the name and the brand read right.
      if (code === "label" && minorLabelNote(item.note, input.names ?? [])) {
        forgiven.push(item.aspect);
        continue;
      }
      problems.push({ code, note: `${item.aspect.toLocaleLowerCase("tr-TR")}: ${item.note}` });
    }
  }

  for (const finding of input.geometry ?? []) {
    looked = true;
    problems.push({ code: finding.code, note: finding.note, fix: finding.fix });
  }

  for (const finding of input.zone ?? []) {
    looked = true;
    problems.push({
      code: finding.code,
      note: finding.note,
      fix: finding.fix,
      severity: finding.severity,
      ...(finding.vertical !== undefined ? { vertical: finding.vertical } : {}),
      ...(finding.adjust ? { adjust: finding.adjust } : {}),
    });
  }

  const stray = (input.strayText ?? []).filter((t) => t.trim());
  if (stray.length > 0) {
    problems.push({
      code: "extra_text",
      note: `sahnede ürün dışında yazı var (${stray
        .slice(0, 3)
        .map((t) => `“${t}”`)
        .join(", ")})`,
    });
  }

  // One note per code is enough for the weight; keep every note for the report.
  const codes = new Set(problems.map((p) => p.code));
  const penalty =
    [...codes].reduce((sum, c) => sum + PROBLEM_WEIGHT[c], 0) +
    problems.length * 0.1 +
    problems.reduce((sum, p) => sum + Math.max(0, Math.min(SEVERITY_MAX, p.severity ?? 0)), 0) +
    (input.zoneUncertain ? UNMEASURED_PLACEMENT_PENALTY : 0);
  return {
    passed: looked && !blind && problems.length === 0,
    verifiable: looked && !blind,
    problems,
    penalty: Math.round(penalty * 100) / 100,
    labelScore,
    forgiven,
    ...(input.zoneUncertain ? { placementUncertain: true } : {}),
  };
}

const UNREADABLE =
  /okun(a|u)m|okunmuyor|okunam|seçilemiyor|seçilmiyor|seçilemez|net değil|net olarak|bulanık|küçük|ince yazı|mikro|görünmüyor|belirsiz|illegible|unreadable|too small|not legible/i;
const WRONG =
  /yerine|olmuş|yanlış|farklı|bozuk|karış|değişmiş|beklenen|görselde '|eksik harf|fazla harf|harfleri/i;

/**
 * The model's label note only says text could not be READ (small print, soft), not that a main
 * text reads wrong: "'TECHNOLOGY' ve '1L' okunamıyor" → true; "'ALGROW' yerine 'ALGRAW'" → false.
 */
export function unreadableOnly(note: string): boolean {
  const text = note.trim();
  if (!text) return false;
  return UNREADABLE.test(text) && !WRONG.test(text);
}

/**
 * Embossed / moulded lettering on the container itself (not the printed label): the model cannot
 * keep it letter for letter and the owner does not count it ("'Stoller USA' kabartması 'Stoller'
 * olmuş", 2026-12-06, two 20 L jerrycans).
 */
const EMBOSS =
  /kabartma|kabartı|kabarık|emboss|gofre|kalıp yazı|kalıba basıl|plasti\p{L}* (?:üzerindeki|üstündeki|gövdesindeki)/iu;

/** Quoted words in a note: 'X', ‘X’, "X", “X”. */
const QUOTED = /['‘’"“”]([^'‘’"“”]{1,80})['‘’"“”]/g;

/** A short secondary word (country, company suffix: "USA", "TR", "LTD") may drop from a line. */
const MINOR_WORD_MAX = 3;

/**
 * Is expected → read a difference the owner does not count, the product's name and the brand
 * reading right? Numbers never (a dose, a weight). Yes when the reading only ADDS words of the
 * product's name ("Algrow" → "Algrow NT", the product IS Algrow NT), or only DROPS one short word
 * that is no name ("Stoller USA" → "Stoller") while a name word stays. A dropped or changed word
 * of the name, or of a type line ("ORGANİK GÜBRE"), stays a fault.
 */
export function minorLabelPair(expected: string, read: string, names: readonly string[]): boolean {
  const xs = labelTokens(expected);
  const ys = labelTokens(read);
  if (xs.length === 0) return false;
  const nameTokens = new Set(names.flatMap(labelTokens));
  // Exact words only: one letter changed ("ALGROW" → "ALGRAW") is a wrong word, never minor.
  const has = (list: readonly string[], t: string) => list.includes(t);
  const missing = xs.filter((t) => !has(ys, t));
  const extra = ys.filter((t) => !has(xs, t));
  if ([...missing, ...extra].some((t) => /\p{N}/u.test(t))) return false;
  if (missing.length === 0) return extra.every((t) => nameTokens.has(t));
  if (extra.length > 0 || missing.length > 1) return false;
  const [word] = missing as [string];
  return (
    !nameTokens.has(word) &&
    [...word].length <= MINOR_WORD_MAX &&
    xs.some((t) => nameTokens.has(t) && has(ys, t))
  );
}

/**
 * The vision model's (and OCR's) label note says only secondary things: every clause (split at
 * ";") is about embossed lettering, about text too small to read, or a quoted pair that is a
 * minor difference (`minorLabelPair`); a clause repeating an embossed pair counts as that pair.
 * Any other clause (a name or a main line read wrong) keeps the fault.
 */
export function minorLabelNote(note: string, names: readonly string[]): boolean {
  const clauses = note
    .split(/;|\n/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;
  const pairOf = (clause: string): [string, string] | null => {
    const quoted = [...clause.matchAll(QUOTED)].map((m) => (m[1] ?? "").trim());
    return quoted.length === 2 ? [quoted[0] as string, quoted[1] as string] : null;
  };
  const key = (p: [string, string]) =>
    `${labelTokens(p[0]).join(" ")}→${labelTokens(p[1]).join(" ")}`;
  const embossed = new Set(
    clauses
      .filter((c) => EMBOSS.test(c))
      .flatMap((c) => {
        const p = pairOf(c);
        return p ? [key(p)] : [];
      }),
  );
  return clauses.every((c) => {
    if (EMBOSS.test(c) || unreadableOnly(c)) return true;
    const p = pairOf(c);
    if (!p) return false;
    return embossed.has(key(p)) || minorLabelPair(p[0], p[1], names);
  });
}

export type NextStep = "accept" | "retry" | "stop_exhausted" | "stop_unverifiable";

/** What to do after try `attempt` (1-based) of `maxAttempts`. */
export function nextStep(
  evaluation: AttemptEvaluation,
  attempt: number,
  maxAttempts: number,
): NextStep {
  if (evaluation.passed) return "accept";
  if (!evaluation.verifiable) return "stop_unverifiable";
  return attempt < maxAttempts ? "retry" : "stop_exhausted";
}

/** Index of the best try: passed first, then the lowest penalty, then the best label read. */
export function pickBest(evaluations: readonly AttemptEvaluation[]): number {
  let best = -1;
  for (const [i, e] of evaluations.entries()) {
    if (best < 0) {
      best = i;
      continue;
    }
    const b = evaluations[best] as AttemptEvaluation;
    if (e.passed !== b.passed) {
      if (e.passed) best = i;
      continue;
    }
    if (e.penalty !== b.penalty) {
      if (e.penalty < b.penalty) best = i;
      continue;
    }
    if ((e.labelScore ?? 0) > (b.labelScore ?? 0)) best = i;
  }
  return best;
}

const DEFAULT_FIX: Record<ProblemCode, string> = {
  label:
    "The label text changed. Copy every label line EXACTLY, letter for letter, from the reference photo and the quoted label text: same spelling, Turkish characters, numbers, symbols, line order. If unsure, keep the label as in the reference rather than inventing letters.",
  shape:
    "The container's shape / proportions / cap changed. Keep the exact silhouette, height-to-width ratio, cap and handle of the reference.",
  color:
    "The product's colours changed. Keep the label and container colours exactly as in the reference.",
  extra_text:
    "Remove every extra text, letter, number, logo, sticker, badge or watermark that is not on the real product. The scene itself must contain NO text at all.",
  cropped: "Keep the whole product inside the frame with space around it.",
  ghost: "Show exactly one product, no duplicates or ghost copies.",
  placement:
    "Frame the product exactly where the layout puts it (see COMPOSITION and the layout guide): same position and size, nothing reaching into the text or logo areas.",
  blank_band:
    "The text and logo areas must show the same real scene continuing, softly out of focus: never blank white space or a flat colour.",
  other:
    "Make it look like a real professional photograph: sharp, natural light and shadows, no melted letters or warped edges.",
};

/** The vertical drift of one try (the largest by size; > 0 too high), 0 when none measured. */
export function verticalDrift(problems: readonly AttemptProblem[]): number {
  let drift = 0;
  for (const p of problems) {
    if (p.vertical !== undefined && Math.abs(p.vertical) > Math.abs(drift)) drift = p.vertical;
  }
  return drift;
}

function pctOf(share: number): string {
  return `${Math.max(1, Math.round(Math.abs(share) * 100))}%`;
}

/** The numbers of the last try's "too high / too big" finding (zone.ts), when it has them. */
function highAdjust(problems: readonly AttemptProblem[]): PlacementAdjust | undefined {
  return problems.find((p) => p.adjust && (p.vertical ?? 0) > 0)?.adjust;
}

/**
 * The placement line that leads the correction when the product drifted up or down: its size,
 * and when the tries before drifted the SAME way, all of them and a stronger push each time
 * (the first real try, 2026-12-06: three tries, the product too high every time; the same
 * sentence repeated did not move it). A product too high / too big gets numbers (zone.ts
 * `highFixText`): how much smaller, at most how tall (cap included), how far lower, the ceiling
 * and the ground line; a repeat asks for more (models under-correct). "" when the last try had no
 * vertical drift.
 */
export function placementEscalation(history: readonly (readonly AttemptProblem[])[]): string {
  const drifts = history.map(verticalDrift);
  const last = drifts[drifts.length - 1] ?? 0;
  if (Math.abs(last) < 0.01) return "";
  const high = last > 0;
  // The run of tries (ending with the last) that drifted the same way.
  const run: number[] = [];
  for (let i = drifts.length - 1; i >= 0; i--) {
    const d = drifts[i] ?? 0;
    if (Math.abs(d) < 0.01 || d > 0 !== high) break;
    run.unshift(d);
  }
  const n = run.length;
  // Models under-correct: ask for a bigger move each time the same drift repeats.
  const factor = 1 + 0.5 * (n - 1);
  const move = Math.abs(last) * factor;
  const adjust = high ? highAdjust(history[history.length - 1] ?? []) : undefined;
  if (adjust) {
    const shrink = shrinkOf(adjust);
    const lift = liftOf(adjust);
    const fix = highFixText(adjust, {
      shrink: Math.min(0.4, shrink * factor),
      lower: lift > 0 ? Math.min(lift * factor, lift + 0.03) : 0,
    });
    const what = `too HIGH${shrink >= 0.03 ? " and too BIG" : ""}${adjust.intoBand ? `, reaching up into the ${adjust.intoBand} area at the top (never allowed)` : ""}`;
    if (n === 1) {
      return `- PLACEMENT FIRST: the product came out about ${pctOf(last)} of the frame height ${what}. ${fix} Stand it directly on the ground or a low flat surface (nothing under it), camera level with it.`;
    }
    return `- PLACEMENT FIRST (most important): in each of the last ${n} tries the product came out ${what} (about ${run.map(pctOf).join(", ")} of the frame height). The last correction was not enough: change it CLEARLY more this time. ${fix} Stand it directly on the ground (no crate, box, table, stool, plinth or pedestal under it), the camera lower and level with the product.`;
  }
  if (high) {
    if (n === 1) {
      return `- PLACEMENT FIRST: the product stood about ${pctOf(last)} of the frame height too HIGH. Place it lower by about ${pctOf(move)} of the frame height: its base down on the ground line, standing directly on the ground or a low flat surface (nothing under it), camera level with it.`;
    }
    return `- PLACEMENT FIRST (most important): in each of the last ${n} tries the product stood too HIGH (about ${run.map(pctOf).join(", ")} of the frame height). Lowering it a little was not enough. This time place it CLEARLY lower — move it down by about ${pctOf(move)} of the frame height, lower than feels natural: its base on the ground line just above the bottom area, standing directly on the ground (no crate, box, table, stool, plinth or pedestal under it; lower the surface it stands on), the camera lower and level with the product, its top well below the headline area.`;
  }
  if (n === 1) {
    return `- PLACEMENT FIRST: the product stood about ${pctOf(last)} of the frame height too LOW. Place it higher by about ${pctOf(move)} of the frame height so its base sits on the ground line and the ground continues below it.`;
  }
  return `- PLACEMENT FIRST (most important): in each of the last ${n} tries the product stood too LOW (about ${run.map(pctOf).join(", ")} of the frame height). This time place it CLEARLY higher — move it up by about ${pctOf(move)} of the frame height: its base on the ground line, the ground continuing calmly below it under the logos.`;
}

/** Added to a placement correction: only the camera moves, the product stays as it is. */
export const KEEP_PRODUCT =
  "Only the camera distance and the framing change: the product itself (label text, shape, colours) stays exactly as in the reference.";

/**
 * The corrective part of the next try's prompt: the previous picture was rejected, here is what
 * broke and how to fix it (one line per problem, deduplicated). `history` holds the problems of
 * every try so far, the last one included: a vertical drift is then named with its direction and
 * size across the tries, first, and pushed harder when it repeats (`placementEscalation`). The
 * "too high / too big" findings that line already puts in numbers add only their notes to it.
 */
export function correctiveInstructions(
  attempt: number,
  problems: readonly AttemptProblem[],
  history: readonly (readonly AttemptProblem[])[] = [problems],
): string {
  if (problems.length === 0) return "";
  const lines = new Set<string>();
  const placement = placementEscalation(history.length > 0 ? history : [problems]);
  const covered =
    placement && highAdjust(problems)
      ? problems.filter((p) => p.adjust && (p.vertical ?? 0) > 0)
      : [];
  if (placement) {
    // The third try of PERLHUMUS (2026-12-06) moved the sack and broke its label: a placement
    // correction changes the camera, never the product.
    const keep = ` ${KEEP_PRODUCT}`;
    lines.add(
      covered.length > 0
        ? `${placement}${keep} (Found: ${covered.map((p) => p.note).join("; ")})`
        : `${placement}${keep}`,
    );
  }
  for (const p of problems) {
    if (covered.includes(p)) continue;
    lines.add(`- ${p.fix ?? DEFAULT_FIX[p.code]} (Found: ${p.note})`);
  }
  return [
    `CORRECTION — try ${attempt + 1}: the previous picture was rejected by the quality check. Fix exactly these problems and change nothing else:`,
    ...[...lines].slice(0, 10),
  ].join("\n");
}

/** "etiket hatası ('X' 'Y' olmuş); ürün kesilmiş". */
export function problemsTr(problems: readonly AttemptProblem[]): string {
  const byCode = new Map<ProblemCode, string[]>();
  for (const p of problems) byCode.set(p.code, [...(byCode.get(p.code) ?? []), p.note]);
  return [...byCode.entries()]
    .map(([code, notes]) => `${PROBLEM_LABEL_TR[code]} (${notes.slice(0, 2).join("; ")})`)
    .join("; ");
}

export interface AttemptRecord {
  attempt: number;
  strategy: ProductImageStrategy;
  evaluation: AttemptEvaluation;
  /**
   * The try's label was redrawn in place with a mask (label-repair.ts) and that picture was
   * better: `evaluation` is the repaired picture's.
   */
  labelRepaired?: boolean;
}

/** Shown when the chosen picture's label was redrawn with a mask (one try, no attempts line). */
export const LABEL_REPAIRED_TR = "Etiket maskeyle düzeltildi";

/** "etiket maskeyle düzeltildi, " / "etiket maskeyle onarıldı ama yetmedi: " before a try's verdict. */
function repairedPrefix(repaired: boolean | undefined, passed: boolean): string {
  if (!repaired) return "";
  return passed ? "etiket maskeyle düzeltildi, " : "etiket maskeyle onarıldı ama yetmedi: ";
}

/** The attempts as the approval report keeps them (`ApprovalAttempt`). */
export function attemptEntries(
  records: readonly AttemptRecord[],
  chosen: number,
): ApprovalAttempt[] {
  return records.map((r, i) => ({
    attempt: r.attempt,
    strategy: r.strategy,
    passed: r.evaluation.passed,
    problems: r.evaluation.problems
      .slice(0, 12)
      .map((p) => clip(`${PROBLEM_LABEL_TR[p.code]}: ${p.note}`, 300)),
    outcome: i === chosen ? "chosen" : i < records.length - 1 ? "retried" : "discarded",
    ...(r.labelRepaired ? { labelRepaired: true } : {}),
  }));
}

/** "Deneme 1: etiket hatası → yeniden üretildi · Deneme 2: geçti (seçildi)". */
export function attemptsLine(records: readonly AttemptRecord[], chosen: number): string {
  return records
    .map((r, i) => {
      const what = r.evaluation.passed
        ? "geçti"
        : r.evaluation.verifiable
          ? [...new Set(r.evaluation.problems.map((p) => PROBLEM_LABEL_TR[p.code]))].join(", ")
          : "kontrol edilemedi";
      const then =
        i === chosen ? "seçildi" : i < records.length - 1 ? "yeniden üretildi" : "kullanılmadı";
      return `Deneme ${r.attempt}: ${repairedPrefix(r.labelRepaired, r.evaluation.passed)}${what} → ${then}`;
    })
    .join(" · ");
}

/** The same line from stored entries (`ApprovalAttempt`, problems as "etiket hatası: …"). */
export function attemptsLineFromEntries(entries: readonly ApprovalAttempt[]): string {
  const then = { retried: "yeniden üretildi", chosen: "seçildi", discarded: "kullanılmadı" };
  return entries
    .map((a) => {
      const what = a.passed
        ? "geçti"
        : [...new Set(a.problems.map((p) => p.split(":")[0]?.trim() ?? ""))]
            .filter(Boolean)
            .join(", ") || "kontrolden geçmedi";
      return `Deneme ${a.attempt}: ${repairedPrefix(a.labelRepaired, a.passed)}${what} → ${then[a.outcome]}`;
    })
    .join(" · ");
}

/**
 * The layout's line in the chosen picture's report (zone.ts): a fitting product gets an "ok"
 * item saying how it was measured; a product nobody could measure gets a sentence asking for a
 * look. Misfits are already listed (`finalReport`). What passed only thanks to a relaxed
 * tolerance (`zoneFitWarnings`: the top in the gap under the headline) is written down as a
 * warning: one sentence after the summary and in the "Yerleşim" item, never as a fault.
 */
export function withZoneNote(
  report: ApprovalCheckReport | null,
  zone: {
    findings: readonly ZoneFinding[];
    /**
     * How the placement was measured: Vision's fitting box, the model's box of the product alone,
     * only the top edge of Vision's box (`vision_top`: the product's own box could not be read),
     * or not at all.
     */
    measuredBy: ZoneMeasuredBy;
    /** The shape (box ratio) check could not use a box of the product alone (not a fault). */
    shapeUnmeasured?: boolean;
    /** Tolerated deviations (Turkish, `zoneFitWarnings`): shown, never counted. */
    warnings?: readonly string[];
  } | null,
): ApprovalCheckReport | null {
  if (!report || !zone) return report;
  const warnings = zone.measuredBy ? (zone.warnings ?? []).filter((w) => w.trim()) : [];
  if (warnings.length > 0) {
    const noted = withZoneNote(report, { ...zone, warnings: [] }) ?? report;
    const said = warnings.join("; ");
    // One short sentence after the summary ("Kontrol temiz…" alone would hide it), and the
    // fitting product's "Yerleşim" item carries it too.
    return {
      ...noted,
      items: noted.items.map((i) =>
        i.aspect === "Yerleşim" && i.ok && !report.items.includes(i)
          ? { ...i, note: clip(`${i.note} Uyarı: ${said}.`, 1_000) }
          : i,
      ),
      summary: clip(
        `${noted.summary ? `${noted.summary} ` : ""}Yerleşim uyarısı: ${said}.`.trim(),
        2_000,
      ),
    };
  }
  const shapeNote = zone.shapeUnmeasured
    ? " Ürünün oranı ölçülemedi (Apple Vision kutusu ürünün durduğu yüzeyi de kapsıyor, ürünün kendi kutusu okunamadı; oran hata sayılmadı)."
    : "";
  const addSummary = (text: string): ApprovalCheckReport => ({
    ...report,
    summary: clip(`${report.summary ? `${report.summary} ` : ""}${text}`.trim(), 2_000),
  });
  if (!zone.measuredBy) {
    return addSummary(
      `Ürünün yeri ölçülemedi (yalnızca ürünün kutusu okunamadı; yerleşim hata sayılmadı); yerleşime elle bakın.${shapeNote}`,
    );
  }
  if (zone.measuredBy === "vision_top") {
    return addSummary(
      `Ürünün kendi kutusu okunamadı: yalnızca üst kenarı (Apple Vision) denetlendi, tabanı ve yanları ölçülemedi; yerleşime elle bakın.${shapeNote}`,
    );
  }
  if (shapeNote) return withZoneNote(addSummary(shapeNote), { ...zone, shapeUnmeasured: false });
  if (zone.findings.some((f) => f.code === "placement")) return report;
  const by = zone.measuredBy === "vision" ? "Apple Vision" : "yapay zekâ";
  return {
    ...report,
    items: [
      ...report.items,
      { aspect: "Yerleşim", ok: true, note: `Ürün bölgesine oturdu (ölçüm: ${by}).` },
    ].slice(0, 40),
  };
}

/** The problems of the zone checks (zone.ts). */
const ZONE_CODES = new Set<ProblemCode>(["placement", "blank_band"]);

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The report shown with the chosen picture: its own check report plus the tries. When more than
 * one try ran, the summary starts with the tries; when every try failed, `needsReview` is set and
 * the summary says the best one is shown for a look ("kontrol gerekli"). A stop the owner should
 * know about (budget, unverifiable) is added as a last sentence.
 */
export function finalReport(input: {
  chosenReport: ApprovalCheckReport | null;
  records: readonly AttemptRecord[];
  chosen: number;
  stopNote?: string | undefined;
}): ApprovalCheckReport | null {
  const { records, chosen } = input;
  const chosenRecord = records[chosen];
  if (!chosenRecord) return input.chosenReport;
  const base: ApprovalCheckReport =
    input.chosenReport ??
    ({
      passed: chosenRecord.evaluation.passed,
      items: [],
      summary: "",
    } satisfies ApprovalCheckReport);
  const allFailed = records.every((r) => !r.evaluation.passed);
  const problems = chosenRecord.evaluation.problems;
  // The verdict of the try decides: aspects it forgave (small print not readable, the real
  // product's own pixels in a composite) are shown as fine with their note.
  const forgiven = new Set(chosenRecord.evaluation.forgiven);
  const passed = chosenRecord.evaluation.passed;
  const why =
    chosenRecord.strategy === "composite"
      ? "ürünün kendi fotoğrafı yapıştırıldı, ürün değişmedi; hata sayılmadı"
      : "yalnızca küçük, kabartma ya da ikincil yazı farkı; hata sayılmadı (ürün adı, marka ve ana yazılar denetlenir)";
  const items = base.items.map((i) =>
    !i.ok && forgiven.has(i.aspect)
      ? { ...i, ok: true, note: clip(`${i.note ? `${i.note} — ` : ""}${why}`, 1_000) }
      : i,
  );
  const summary = passed && !base.passed ? reportSummary(items) : base.summary;
  if (!passed && problems.length > 0 && !items.some((i) => !i.ok)) {
    for (const p of problems.slice(0, 6)) {
      items.push({ aspect: PROBLEM_LABEL_TR[p.code], ok: false, note: clip(p.note, 1_000) });
    }
  } else {
    // The layout's deviation is always written down (the model's report knows nothing of it).
    for (const p of problems.filter((q) => ZONE_CODES.has(q.code)).slice(0, 6)) {
      items.push({ aspect: PROBLEM_LABEL_TR[p.code], ok: false, note: clip(p.note, 1_000) });
    }
  }
  const parts: string[] = [];
  if (records.length > 1) parts.push(`${attemptsLine(records, chosen)}.`);
  if (allFailed && records.length > 1 && chosenRecord.evaluation.verifiable) {
    parts.push(
      `Kontrol gerekli: ${records.length} denemenin hiçbiri kontrolden geçmedi; en iyisi gösteriliyor (${problemsTr(problems) || "ayrıntı yok"}).`,
    );
  } else if (summary) {
    parts.push(summary);
  }
  // One try: no attempts line says it, so one short sentence does.
  if (records.length === 1 && chosenRecord.labelRepaired) {
    parts.push(`${LABEL_REPAIRED_TR} (yalnız ürün bölgesi yeniden çizildi).`);
  }
  if (input.stopNote) parts.push(input.stopNote);
  return {
    passed,
    items: items.slice(0, 40),
    summary: clip(parts.join(" "), 2_000),
    ...(keepsAttempts(records) ? { attempts: attemptEntries(records, chosen) } : {}),
    ...(allFailed ? { needsReview: true } : {}),
  };
}

/** The tries are listed in the report when there were several, or a label was repaired. */
export function keepsAttempts(records: readonly AttemptRecord[]): boolean {
  return records.length > 1 || records.some((r) => r.labelRepaired);
}
