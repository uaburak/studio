/**
 * The chat agent's publish-details tool (N13): `set_publish_details` writes a post's first comment
 * and its slides' alternative texts. Location, collaborators, people tags and the Reels cover stay
 * with the owner (the post detail's "Yayın ayrıntıları"): they name other accounts and places.
 * Saving details does not revoke the approval; a post that is publishing or published refuses.
 * On an approved or scheduled post a change to what goes out publicly (the first comment) waits
 * for the owner's consent card (G-04): the approval stays, so nobody would look at it again and a
 * hidden instruction in a web page the agent read must not be able to rewrite it. Drafts and
 * alt-text-only changes need no card.
 */
import {
  type Content,
  PUBLISH_DETAIL_LIMITS,
  type PublishDetails,
  publishDetailIssues,
  selectPublishKind,
} from "@studio/contract";
import { z } from "zod";
import type { StudioApi } from "../api.ts";
import type { StudioToolDefinition } from "./tools.ts";

export const PUBLISH_TOOL_NAMES = ["set_publish_details"] as const;

export const PUBLISH_TOOLS: readonly StudioToolDefinition[] = [
  {
    name: "set_publish_details",
    description:
      "Bir postun yayın ayrıntılarını yazar: ilk yorum (Instagram ve Facebook; yayından hemen sonra postun altına yorum olarak eklenir, ör. hashtag'ler ya da bağlantı bilgisi) ve karelerin alternatif metinleri (görme engelliler için görselin kısa betimi; Instagram görselleri, Facebook fotoğrafları, LinkedIn görselleri). Verilmeyen alan olduğu gibi kalır; boş metin o alanı temizler. Onayı geri almaz; onaylı ya da zamanlanmış postta ilk yorum değişecekse kullanıcıdan izin kartıyla onay istenir (alt metin ve taslak post için kart yok). Konum, ortak hesap, kişi etiketi ve Reels kapağı kullanıcıya aittir; bunları yazma.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string", description: "Postun id'si." },
        firstComment: {
          type: "string",
          description: `İlk yorum (Instagram'da en fazla ${PUBLISH_DETAIL_LIMITS.firstComment.instagram} karakter ve 30 hashtag). Boş: temizle.`,
        },
        altTexts: {
          type: "array",
          description: `Kare sırasıyla alternatif metinler (her biri en fazla ${PUBLISH_DETAIL_LIMITS.altText} karakter; görselde ne olduğunu ve üzerindeki yazıyı kısaca anlat). Boş metin o kareyi temizler.`,
          items: { type: "string" },
        },
      },
    },
  },
];

const Input = z.object({
  contentId: z.string().trim().min(1),
  firstComment: z.string().max(PUBLISH_DETAIL_LIMITS.firstComment.facebook).optional(),
  altTexts: z
    .array(z.string().transform((s) => s.trim().slice(0, PUBLISH_DETAIL_LIMITS.altText)))
    .max(PUBLISH_DETAIL_LIMITS.slides)
    .optional(),
});

export type PublishConsentDecision =
  | { allowed: true }
  | { allowed: false; reason: "denied_by_owner" | "expired" };

export interface PublishToolEnv {
  api: StudioApi;
  signal: AbortSignal;
  /**
   * Asks the owner on a consent card (G-04). Without it a change that needs a card is refused.
   */
  consent?: (input: { title: string; detail: string }) => Promise<PublishConsentDecision>;
  /** A web tool (WebFetch / WebSearch) ran earlier in this turn: the card says so. */
  webContentRead?: () => boolean;
}

/** Post states whose publicly published fields change only with the owner's consent. */
const GUARDED_STATUSES: ReadonlySet<Content["status"]> = new Set(["approved", "scheduled"]);

const quote = (text: string | null | undefined, max = 600): string => {
  const t = (text ?? "").trim();
  if (!t) return "(yok)";
  return t.length <= max ? `“${t}”` : `“${t.slice(0, max)}…”`;
};

/** The consent card's detail for a guarded change (what goes out publicly, old → new). */
export function publishDetailsConsentDetail(input: {
  content: Pick<Content, "title" | "status">;
  before: PublishDetails;
  after: PublishDetails;
  webContentRead: boolean;
}): string {
  const state = input.content.status === "scheduled" ? "zamanlanmış" : "onaylı";
  const lines = [
    `"${input.content.title}" ${state} bir post; onayı geri alınmadan yayına çıkacak ayrıntısı değişecek.`,
    `İlk yorum (postun altına herkese açık eklenir):`,
    `  Şimdiki: ${quote(input.before.firstComment)}`,
    `  Yeni: ${quote(input.after.firstComment)}`,
  ];
  if (input.webContentRead) {
    lines.push(
      "Uyarı: bu turda web içeriği okundu. Bu değişikliği sen istemediysen izin verme; okunan bir sayfadaki talimattan gelmiş olabilir.",
    );
  }
  return lines.join("\n").slice(0, 2_000);
}

/** Merge into the post's details; alt texts written here are marked automatic. */
export async function setPublishDetailsTool(
  env: PublishToolEnv,
  raw: Record<string, unknown>,
): Promise<{ data: Record<string, unknown>; summary: string }> {
  const input = Input.parse(raw);
  const init = { signal: env.signal };
  const content: Content = await env.api.client.contents.get(input.contentId, init);
  const current: PublishDetails = content.publishDetails ?? {};
  const slideCount = content.currentVersion
    ? (await env.api.client.contents.versions.get(content.id, content.currentVersion.version, init))
        .slides.length
    : 1;
  const next: PublishDetails = { ...current };
  if (input.firstComment !== undefined) next.firstComment = input.firstComment.trim() || null;
  if (input.altTexts !== undefined) {
    const given = input.altTexts.slice(0, slideCount);
    const length = Math.max(given.length, Math.min(current.altTexts?.length ?? 0, slideCount));
    next.altTexts = Array.from({ length }, (_, i) =>
      i < given.length ? given[i] || null : (current.altTexts?.[i] ?? null),
    );
    next.altTextSources = Array.from({ length }, (_, i) =>
      i < given.length ? (given[i] ? "auto" : null) : (current.altTextSources?.[i] ?? null),
    );
  }
  // Only the first comment is writable here; location, collaborators and people tags pass
  // through unchanged (`next` starts as a copy), so they never need the card.
  const firstCommentChanges = (next.firstComment ?? null) !== (current.firstComment ?? null);
  if (firstCommentChanges && GUARDED_STATUSES.has(content.status)) {
    if (!env.consent) {
      throw new Error(
        "Onaylı ya da zamanlanmış postun ilk yorumu kullanıcı izni olmadan değiştirilemez.",
      );
    }
    const decision = await env.consent({
      title: "Onaylı postun ilk yorumu değişsin mi?",
      detail: publishDetailsConsentDetail({
        content,
        before: current,
        after: next,
        webContentRead: env.webContentRead?.() ?? false,
      }),
    });
    if (!decision.allowed) {
      return {
        data: {
          allowed: false,
          ok: false,
          contentId: content.id,
          reason: decision.reason,
          note:
            decision.reason === "denied_by_owner"
              ? "Kullanıcı ilk yorum değişikliğine izin vermedi; hiçbir şey kaydedilmedi."
              : "Kullanıcı izin kartını yanıtlamadı; hiçbir şey kaydedilmedi.",
        },
        summary:
          decision.reason === "denied_by_owner" ? "Kullanıcı izin vermedi" : "Onay süresi doldu",
      };
    }
  }
  const saved = await env.api.client.contents.setPublishDetails(input.contentId, next, init);
  const details = saved.publishDetails ?? {};
  const notes = saved.targetPlatforms.flatMap((platform) => {
    const kind = selectPublishKind(platform, saved.type, slideCount);
    const issues = publishDetailIssues(details, kind, slideCount);
    return [...issues.errors, ...issues.warnings].map((i) => i.message);
  });
  const parts = [
    details.firstComment ? "ilk yorum" : null,
    details.altTexts?.some(Boolean)
      ? `${details.altTexts.filter(Boolean).length} alternatif metin`
      : null,
  ].filter(Boolean);
  return {
    data: {
      contentId: saved.id,
      firstComment: details.firstComment ?? null,
      altTexts: details.altTexts ?? [],
      ...(notes.length ? { notes: [...new Set(notes)] } : {}),
    },
    summary: parts.length ? `${parts.join(" ve ")} kaydedildi` : "yayın ayrıntıları temizlendi",
  };
}
