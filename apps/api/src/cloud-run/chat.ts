import {
  ApiError,
  ChatTurnPayload,
  type ContentGeneratePayload,
  type MessagePartInput,
  type Platform,
  REELS_NEED_MAC_NOTICE,
  type TurnContext,
  type TurnOp,
} from "@studio/contract";
import {
  assertBudget,
  type GeminiContent,
  type GeminiPart,
  geminiKey,
  generateContent,
  OwnerFacingError,
  pickTextModel,
  recordUsage,
  responseText,
} from "./gemini.ts";
import { type CloudJobDeps, type CloudJobOutput, JobStopped } from "./types.ts";

/*
 * `chat.turn` in the cloud (src/cloud-run): the chat agent with the owner's Gemini API key while
 * the Mac is off. A smaller agent than the Mac's (apps/worker chat/turn.ts) that makes nothing
 * (2026-12-04, MAC-ONCELIKLI-PLAN.md Aşama 1): it talks, reads brands and posts, plans
 * (`propose_plan`: the same plan card; an accepted plan's posts wait for the Mac) and queues a
 * post or Reels for the Mac (`queue_for_mac`: a normal `content.generate` job, which the cloud
 * runner never takes; the Hub marks it waiting and posts its notice into the chat). A customer
 * conversation gets answers only, no tools. It never waits for jobs and never asks consent cards.
 */

const MAX_ROUNDS = 8;
const PLATFORMS: readonly Platform[] = ["instagram", "facebook", "linkedin"];

/** What the cloud assistant says when it queues a production request for the Mac. */
export const CLOUD_QUEUED_FOR_MAC =
  "Bu iş Mac'te yapılıyor; Mac'te Studio açılınca (ya da erişilebilir olunca) otomatik başlayacak ve Postlar'da görünecek.";

export const CLOUD_CHAT_NOTE =
  "Mac kapalı olduğu için bu yanıtı bulut asistanı verdi (Gemini). Bulutta hiçbir şey üretilmiyor; post, Reels ve görsel işleri Mac açılınca yapılır.";

interface ToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const str = (description: string) => ({ type: "STRING", description });

export const CLOUD_CHAT_TOOLS: readonly ToolDeclaration[] = [
  {
    name: "list_brands",
    description: "Markaları listeler (id ve ad).",
    parameters: { type: "OBJECT", properties: {} },
  },
  {
    name: "get_brand",
    description: "Bir markanın profilini (ses, tasarım kuralları, renkler) okur.",
    parameters: {
      type: "OBJECT",
      properties: { brandId: str("Marka id'si; boşsa sohbetin markası.") },
    },
  },
  {
    name: "list_contents",
    description: "Markanın son postlarını listeler (id, başlık, tür, durum).",
    parameters: {
      type: "OBJECT",
      properties: {
        brandId: str("Marka id'si; boşsa sohbetin markası."),
        limit: { type: "INTEGER", description: "En fazla kaç post (varsayılan 10)." },
      },
    },
  },
  {
    name: "propose_plan",
    description:
      "Kullanıcıya bir içerik planı önerir (sohbette plan kartı). Kullanıcı kabul edince postlar üretilir.",
    parameters: {
      type: "OBJECT",
      required: ["periodStart", "periodEnd", "items"],
      properties: {
        brandId: str("Marka id'si; boşsa sohbetin markası."),
        title: str("Planın başlığı."),
        summary: str("Kısa açıklama."),
        periodStart: str("YYYY-MM-DD"),
        periodEnd: str("YYYY-MM-DD"),
        items: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            required: ["title", "contentType"],
            properties: {
              date: str("YYYY-MM-DD (dönem içinde)."),
              title: str("Kısa başlık."),
              brief: str("Postun ana mesajı."),
              contentType: { type: "STRING", enum: ["post", "carousel", "story", "reel"] },
              pillar: str("İçerik teması."),
              hook: str("Açılış cümlesi."),
              platforms: {
                type: "ARRAY",
                items: { type: "STRING", enum: [...PLATFORMS] },
              },
            },
          },
        },
      },
    },
  },
  {
    name: "queue_for_mac",
    description:
      "Bir post, karusel, hikâye ya da Reels isteğini Mac'in kuyruğuna bırakır. Bulut hiçbir şey üretmez: iş Mac'te Studio açılınca otomatik başlar ve Postlar'da görünür. Bitmesini bekleme.",
    parameters: {
      type: "OBJECT",
      required: ["brief"],
      properties: {
        brandId: str("Marka id'si; boşsa sohbetin markası."),
        title: str("Kısa başlık."),
        brief: str("Postun ana mesajı ve içeriği."),
        type: { type: "STRING", enum: ["post", "carousel", "story", "reel"] },
        instructions: str("Ek tasarım talimatı."),
        platforms: { type: "ARRAY", items: { type: "STRING", enum: [...PLATFORMS] } },
      },
    },
  },
];

const TOOL_LABELS: Record<string, [string, string]> = {
  list_brands: ["Markalar okunuyor", "Markalar okundu"],
  get_brand: ["Marka profili okunuyor", "Marka profili okundu"],
  list_contents: ["Postlar okunuyor", "Postlar okundu"],
  propose_plan: ["Plan hazırlanıyor", "Plan hazırlandı"],
  queue_for_mac: ["Mac kuyruğuna alınıyor", "Mac kuyruğuna alındı"],
};

/** The system prompt: who is answering, the brand, what the cloud can and cannot do. */
export function cloudSystemPrompt(ctx: TurnContext, now: Date): string {
  const lines = [
    "Sen Studio'nun sosyal medya içerik asistanısın. Türkçe, kısa ve net yaz.",
    `Bugün: ${now.toISOString().slice(0, 10)}.`,
    "Şu an sahibin Mac'i kapalı; bulutta çalışıyorsun ve bulutta hiçbir şey üretilmiyor. Yapabildiklerin: sohbet, metin ve altyazı yazmak, markaları ve postları okumak, içerik planı önermek (propose_plan; kabul edilen planın postları Mac'te üretilir).",
    `Post, karusel, hikâye, Reels ya da görsel istenirse queue_for_mac ile Mac'in kuyruğuna bırak ve şunu söyle: "${CLOUD_QUEUED_FOR_MAC}"`,
    "Bir işi kuyruğa bıraktıktan sonra bekleme; Mac açılınca Postlar'da hazırlanacağını söyle.",
    "Rakam, fiyat, iddia uydurma; bilmediğin bilgiyi sor.",
  ];
  if (ctx.brand) {
    lines.push(`Sohbetin markası: ${ctx.brand.name} (id: ${ctx.brand.id}).`);
  } else {
    lines.push("Sohbetin markası yok: gerekirse list_brands ile markaları oku ve kullanıcıya sor.");
  }
  if (ctx.brandProfile?.voice) lines.push(`Marka sesi:\n${ctx.brandProfile.voice.slice(0, 3_000)}`);
  if (ctx.brandNotes) lines.push(`Marka notları:\n${ctx.brandNotes.slice(0, 2_000)}`);
  if (ctx.openPlan) {
    lines.push(
      `Açık plan: "${ctx.openPlan.title}" (${ctx.openPlan.status}, ${ctx.openPlan.items.length} kalem). Değişiklik istenirse propose_plan ile yenisini öner.`,
    );
  }
  return lines.join("\n\n");
}

/** The conversation as Gemini turns: alternating, starting and ending with the user. */
export function cloudContents(ctx: TurnContext): GeminiContent[] {
  const turns: GeminiContent[] = [];
  for (const m of ctx.messages) {
    if (m.id === ctx.assistantMessage?.id) continue;
    const role: "user" | "model" = m.role === "assistant" ? "model" : "user";
    const text = m.parts
      .map((p) => {
        if (p.type === "text") return p.text;
        if (p.type === "attachment") return `[ek: ${p.kind}${p.alias ? ` @${p.alias}` : ""}]`;
        if (p.type === "content_ref") return `[post: ${p.contentId}]`;
        if (p.type === "plan_proposal") return `[plan kartı: ${p.planId}]`;
        if (p.type === "question") {
          const answer = p.answer?.text ?? p.answer?.optionIds.join(", ") ?? "";
          return `[soru: ${p.prompt}${answer ? ` → ${answer}` : ""}]`;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!text) continue;
    const prev = turns.at(-1);
    if (prev && prev.role === role) prev.parts.push({ text });
    else turns.push({ role, parts: [{ text }] });
  }
  if (turns[0]?.role !== "user") turns.unshift({ role: "user", parts: [{ text: "(sohbet)" }] });
  if (turns.at(-1)?.role === "model") turns.push({ role: "user", parts: [{ text: "Devam et." }] });
  return turns;
}

/** Writes the run's assistant message (parts appended in order). */
class TurnWriter {
  private next: number;
  constructor(
    private readonly deps: CloudJobDeps,
    private readonly runId: string,
    private readonly attempt: number,
    existing: number,
  ) {
    this.next = existing;
  }

  async append(part: MessagePartInput): Promise<number> {
    const index = this.next++;
    await this.write([{ op: "part.set", index, part }]);
    return index;
  }

  async replace(index: number, part: MessagePartInput): Promise<void> {
    await this.write([{ op: "part.set", index, part }]);
  }

  private async write(ops: TurnOp[]): Promise<void> {
    await this.deps.client.workerTurns.ops(this.runId, { attempt: this.attempt, ops });
  }
}

interface ToolOutcome {
  data: Record<string, unknown>;
  summary: string;
}

class CloudChatTools {
  constructor(
    private readonly deps: CloudJobDeps,
    private readonly ctx: TurnContext,
    private readonly writer: TurnWriter,
  ) {}

  private brandOf(args: Record<string, unknown>): string {
    const id =
      typeof args.brandId === "string" && args.brandId
        ? args.brandId
        : this.ctx.conversation.brandId;
    if (!id) throw new OwnerFacingError("Önce bir marka seç (list_brands).");
    return id;
  }

  async run(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const { client } = this.deps;
    switch (name) {
      case "list_brands": {
        const list = await client.brands.list();
        const brands = list.items.map((b) => ({ id: b.id, name: b.name }));
        return { data: { brands }, summary: `${brands.length} marka` };
      }
      case "get_brand": {
        const brandId = this.brandOf(args);
        const brand = await client.brands.get(brandId);
        const profile = await client.brandProfiles.current(brandId).catch(() => null);
        const kit = await client.brandKits.get(brandId).catch(() => null);
        return {
          data: {
            id: brand.id,
            name: brand.name,
            voice: profile?.voice.slice(0, 4_000) ?? null,
            designRules: profile?.designRules.slice(0, 3_000) ?? null,
            colors: kit?.palette.map((c) => `${c.name} ${c.hex}`) ?? [],
            notes: kit?.notes.slice(0, 2_000) ?? "",
          },
          summary: brand.name,
        };
      }
      case "list_contents": {
        const brandId = this.brandOf(args);
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30);
        const list = await client.contents.list({ brandId, limit });
        const posts = list.items.map((c) => ({
          id: c.id,
          title: c.title,
          type: c.type,
          status: c.status,
        }));
        return { data: { posts }, summary: `${posts.length} post` };
      }
      case "propose_plan":
        return this.proposePlan(args);
      case "queue_for_mac":
        return this.queueForMac(args);
      default:
        return {
          data: { ok: false, error: `bilinmeyen araç: ${name}` },
          summary: "bilinmeyen araç",
        };
    }
  }

  private platforms(value: unknown): Platform[] {
    const list = Array.isArray(value) ? value.filter((p) => PLATFORMS.includes(p as Platform)) : [];
    return list.length > 0 ? [...new Set(list as Platform[])].slice(0, 3) : ["instagram"];
  }

  private async proposePlan(args: Record<string, unknown>): Promise<ToolOutcome> {
    const brandId = this.brandOf(args);
    const items = (Array.isArray(args.items) ? args.items : []).map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      return {
        date: typeof item.date === "string" && item.date ? item.date : null,
        platforms: this.platforms(item.platforms),
        contentType: (["post", "carousel", "story", "reel"].includes(String(item.contentType))
          ? item.contentType
          : "post") as "post" | "carousel" | "story" | "reel",
        title: String(item.title ?? "Post").slice(0, 200),
        brief: String(item.brief ?? "").slice(0, 20_000),
        pillar: typeof item.pillar === "string" && item.pillar.trim() ? item.pillar : null,
        hook: typeof item.hook === "string" && item.hook.trim() ? item.hook : null,
      };
    });
    const result = await this.deps.client.workerTurns.putPlan(this.ctx.run.id, {
      attempt: this.deps.attempt,
      brandId,
      title: String(args.title ?? "").slice(0, 200),
      summary: String(args.summary ?? "").slice(0, 20_000),
      periodStart: String(args.periodStart ?? ""),
      periodEnd: String(args.periodEnd ?? ""),
      items,
    });
    return {
      data: { ok: true, planId: result.plan.id, items: result.plan.items.length },
      summary: `${result.plan.items.length} kalem`,
    };
  }

  /**
   * A post or Reels the owner asked for: a normal `content.generate` job that waits for the Mac
   * (the cloud runner never takes one; the Hub marks it waiting and posts its notice).
   */
  private async queueForMac(args: Record<string, unknown>): Promise<ToolOutcome> {
    const { client } = this.deps;
    const brandId = this.brandOf(args);
    const brief = String(args.brief ?? "")
      .trim()
      .slice(0, 20_000);
    if (!brief) return { data: { ok: false, error: "brief gerekli" }, summary: "brief yok" };
    const title = (String(args.title ?? "").trim() || brief.slice(0, 60)).slice(0, 200);
    const type = (
      ["post", "carousel", "story", "reel"].includes(String(args.type)) ? args.type : "post"
    ) as "post" | "carousel" | "story" | "reel";
    const reel = type === "reel";
    const platforms = this.platforms(args.platforms);
    const content = await client.contents.create({
      brandId,
      type,
      title,
      brief,
      targetPlatforms: platforms,
    });
    const payload: ContentGeneratePayload = {
      brandId,
      contentId: content.id,
      title,
      brief,
      type,
      targetPlatforms: platforms,
      conversationId: this.ctx.conversation.id,
      ...(typeof args.instructions === "string" && args.instructions.trim()
        ? { instructions: args.instructions.slice(0, 4_000) }
        : {}),
      ...(reel ? { reel: {} } : {}),
    } as ContentGeneratePayload;
    const job = await client.jobs.create({
      type: "content.generate",
      brandId,
      contentId: content.id,
      payload,
    });
    await this.writer.append({
      type: "content_ref",
      contentId: content.id,
      version: null,
      note: "Mac'i bekliyor",
    });
    return {
      data: {
        ok: true,
        contentId: content.id,
        jobId: job.id,
        waitsForMac: true,
        tellUser: reel ? REELS_NEED_MAC_NOTICE : CLOUD_QUEUED_FOR_MAC,
      },
      summary: `${title} · Mac'i bekliyor`,
    };
  }
}

/** Run one chat turn in the cloud. */
export async function runCloudChatTurn(deps: CloudJobDeps): Promise<CloudJobOutput> {
  const { client } = deps;
  const payload = ChatTurnPayload.parse(deps.job.payload);
  let ctx: TurnContext;
  try {
    ctx = await client.workerTurns.start(payload.runId, deps.attempt);
  } catch (error) {
    // The run already ended (cancelled, or interrupted after output): nothing to do.
    if (error instanceof ApiError && error.status === 409) {
      return { runId: payload.runId, skipped: error.message };
    }
    throw error;
  }
  const writer = new TurnWriter(
    deps,
    payload.runId,
    deps.attempt,
    ctx.assistantMessage?.parts.length ?? 0,
  );
  const started = Date.now();
  let model = "gemini";
  let cost = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  try {
    const key = await geminiKey(client, deps.signal);
    model = pickTextModel(key.models);
    const tools = new CloudChatTools(deps, ctx, writer);
    const isClient = ctx.conversation.audience === "client";
    const contents = cloudContents(ctx);
    const system = cloudSystemPrompt(ctx, new Date());
    const texts: string[] = [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await deps.touch({ value: Math.min(0.1 + round * 0.1, 0.9), message: "Bulut asistanı" });
      await assertBudget(client, deps.signal);
      const res = await generateContent({
        key,
        model,
        fetch: deps.fetch,
        signal: deps.signal,
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents,
          // A customer conversation gets answers only (the agency's tools stay on the Mac).
          ...(isClient ? {} : { tools: [{ functionDeclarations: CLOUD_CHAT_TOOLS }] }),
          generationConfig: { temperature: 0.7 },
        },
      });
      cost += await recordUsage(
        { client, kind: "chat", jobId: deps.job.id, runId: ctx.run.id },
        model,
        res,
      );
      inputTokens += res.usageMetadata?.promptTokenCount ?? 0;
      outputTokens += res.usageMetadata?.candidatesTokenCount ?? 0;
      const parts: GeminiPart[] = res.candidates?.[0]?.content?.parts ?? [];
      const text = responseText(res).trim();
      if (text) texts.push(text);
      const calls = parts.filter((p) => p.functionCall);
      if (calls.length === 0) break;
      contents.push({ role: "model", parts });
      const replies: GeminiPart[] = [];
      for (const [i, part] of calls.entries()) {
        const call = part.functionCall as NonNullable<GeminiPart["functionCall"]>;
        const [running, done] = TOOL_LABELS[call.name] ?? [call.name, call.name];
        const stepId = `cloud-${round}-${i}`;
        const index = await writer.append({
          type: "tool_step",
          id: stepId,
          name: call.name.slice(0, 64),
          label: `${running}…`,
          state: "running",
          summary: null,
        });
        let response: Record<string, unknown>;
        try {
          const outcome = await tools.run(call.name, call.args ?? {});
          response = outcome.data;
          await writer.replace(index, {
            type: "tool_step",
            id: stepId,
            name: call.name.slice(0, 64),
            label: done,
            state: "done",
            summary: outcome.summary.slice(0, 300),
          });
        } catch (error) {
          if (error instanceof JobStopped) throw error;
          const message = error instanceof Error ? error.message : String(error);
          response = { ok: false, error: message.slice(0, 1_000) };
          await writer.replace(index, {
            type: "tool_step",
            id: stepId,
            name: call.name.slice(0, 64),
            label: running,
            state: "error",
            summary: message.slice(0, 300),
          });
        }
        replies.push({
          functionResponse: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            response,
          },
        });
      }
      contents.push({ role: "user", parts: replies });
    }
    const answer = texts.join("\n\n").trim() || "Tamam.";
    await writer.append({ type: "text", text: answer });
    await client.workerTurns.complete(payload.runId, {
      attempt: deps.attempt,
      model,
      usage: {
        inputTokens,
        outputTokens,
        costUsd: Math.round(cost * 1_000_000) / 1_000_000,
        durationMs: Date.now() - started,
        host: "cloud",
      },
    });
    return { runId: payload.runId, model, cloud: true };
  } catch (error) {
    if (error instanceof JobStopped) throw error;
    const retryable = !(error instanceof OwnerFacingError) && isTransient(error);
    if (retryable && deps.attempt < (deps.job.maxAttempts ?? 3)) throw error;
    const message =
      error instanceof OwnerFacingError
        ? error.message
        : `Bulut asistanı yanıt veremedi: ${error instanceof Error ? error.message : String(error)}`;
    await client.workerTurns
      .fail(payload.runId, { attempt: deps.attempt, error: message.slice(0, 10_000), model })
      .catch((e: unknown) => console.warn("cloud-run: could not fail the run", e));
    return { runId: payload.runId, failed: message };
  }
}

function isTransient(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === undefined || error.status >= 500 || error.status === 429;
  }
  return error instanceof Error && error.name === "RetryableError";
}
