import {
  type ApiClient,
  ApiError,
  ChatTurnPayload,
  ClientContentState,
  type ContentGeneratePayload,
  type MessagePartInput,
  type Platform,
  REELS_NEED_MAC_NOTICE,
  ScheduleStatus,
  type TurnContext,
  type TurnOp,
} from "@studio/contract";
import {
  answeredCards,
  type CardOutcome,
  CONFIRM_NO,
  CONFIRM_YES,
  carryOut,
  confirmKey,
  parseTurkeyTime,
  trDate,
} from "./confirm.ts";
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
 * (2026-12-04, MAC-ONCELIKLI-PLAN.md Aşama 1 and 8).
 *
 * Owner and Admin conversations: it talks, reads brands, posts, schedules and approvals, plans
 * (`propose_plan`: the same plan card; an accepted plan's posts wait for the Mac), queues a post
 * or Reels for the Mac (`queue_for_mac`) and moves or cancels a schedule only after a confirmation
 * card (cloud-run/confirm.ts: the tool writes the card, the answer's turn carries it out).
 *
 * `queue_for_mac`: once a Mac mirrors to this cloud the request goes to `mac_requests` (the Mac
 * takes it from the change feed and makes it locally); until then a `content.generate` job, which
 * the cloud runner never takes (a Mac connected as a worker does). The API decides which, never
 * both (routes/worker-runs.ts `mac-requests`), so nothing is made twice.
 *
 * Customer conversations: Gemini answers with read tools of the customer's own brand (the posts
 * sent to them, the publishing calendar: the run's own turn API, scoped by the server) and
 * `request_production` (always `mac_requests`). A customer never moves or cancels a schedule.
 *
 * Every call names the run (`X-Studio-Run`), so an Admin's turn has the Admin's brand scope and a
 * customer's turn reaches nothing but its own turn API. It never waits for jobs or consent cards.
 */

const MAX_ROUNDS = 8;
const PLATFORMS: readonly Platform[] = ["instagram", "facebook", "linkedin"];

/** What the cloud assistant says when it queues a production request for the Mac. */
export const CLOUD_QUEUED_FOR_MAC =
  "Bu iş Mac'te yapılıyor; Mac'te Studio açılınca (ya da erişilebilir olunca) otomatik başlayacak ve Postlar'da görünecek.";

/** What the customer is told when their production request went to the agency's Mac. */
export const CLIENT_REQUEST_FORWARDED =
  "İsteğin ajansa iletildi; Mac'te hazırlanınca onayına gelecek.";

/** The tool's answer while a confirmation card waits. */
export const CONFIRM_PENDING =
  "Onay kartı gönderildi. Kullanıcı 'Evet' derse değişiklik yapılacak; şu an hiçbir şey değişmedi.";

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
  {
    name: "list_schedules",
    description:
      "Markanın zamanlanmış paylaşımlarını listeler (id, post, platform, yayın tarihi, durum). Varsayılan: bugünden 30 gün sonrasına.",
    parameters: {
      type: "OBJECT",
      properties: {
        brandId: str("Marka id'si; boşsa sohbetin markası."),
        from: str("Başlangıç (ISO 8601; saat dilimi yoksa Türkiye saati)."),
        to: str("Bitiş (ISO 8601; saat dilimi yoksa Türkiye saati)."),
        status: { type: "STRING", enum: [...ScheduleStatus.options] },
      },
    },
  },
  {
    name: "reschedule",
    description:
      "Bekleyen bir paylaşımın yayın tarihini değiştirmek için kullanıcıya ONAY KARTI gönderir. Tarih hemen DEĞİŞMEZ: kullanıcı kartta 'Evet' derse değişir. Önce list_schedules ile id'yi bul.",
    parameters: {
      type: "OBJECT",
      required: ["scheduleId", "scheduledAt"],
      properties: {
        scheduleId: str("Zamanlama id'si (list_schedules)."),
        scheduledAt: str("Yeni yayın zamanı, ISO 8601 (saat dilimi yoksa Türkiye saati, +03:00)."),
      },
    },
  },
  {
    name: "cancel_schedule",
    description:
      "Bekleyen bir paylaşımı iptal etmek için kullanıcıya ONAY KARTI gönderir. Hemen iptal ETMEZ: kullanıcı kartta 'Evet' derse iptal olur.",
    parameters: {
      type: "OBJECT",
      required: ["scheduleId"],
      properties: { scheduleId: str("Zamanlama id'si (list_schedules).") },
    },
  },
  {
    name: "approval_status",
    description:
      "Onay durumları: postların onayı, müşteriye gönderilenlerin müşteri kararı (bekliyor / onayladı / değişiklik istedi) ve cevaplanmamış notlar. contentId verilirse o postun müşteri notları da gelir.",
    parameters: {
      type: "OBJECT",
      properties: {
        brandId: str("Marka id'si; boşsa sohbetin markası."),
        contentId: str("Tek bir post (isteğe bağlı)."),
      },
    },
  },
];

/** A customer conversation's tools: its own brand only (the server scopes every call). */
export const CLOUD_CLIENT_CHAT_TOOLS: readonly ToolDeclaration[] = [
  {
    name: "list_my_posts",
    description:
      "Müşteriye gönderilen postları listeler: başlık, durum (onay bekliyor, onaylandı, değişiklik istendi, zamanlandı, yayınlandı), yayın tarihi.",
    parameters: {
      type: "OBJECT",
      properties: { state: { type: "STRING", enum: [...ClientContentState.options] } },
    },
  },
  {
    name: "my_publish_calendar",
    description: "Markanın yayın takvimi: hangi post hangi gün, hangi platformda yayınlanacak.",
    parameters: {
      type: "OBJECT",
      properties: {
        from: str("Başlangıç (ISO 8601; varsayılan 30 gün önce)."),
        to: str("Bitiş (ISO 8601; varsayılan 60 gün sonra)."),
      },
    },
  },
  {
    name: "request_production",
    description:
      "Müşterinin yeni post, karusel, hikâye ya da Reels isteğini ajansa iletir. Bulutta hiçbir şey üretilmez: ajans Mac'te hazırlar, hazır olunca müşterinin onayına gelir.",
    parameters: {
      type: "OBJECT",
      required: ["brief"],
      properties: {
        title: str("Kısa başlık."),
        brief: str("Müşterinin isteği: ne anlatılacak, ne zaman, nerede."),
        type: { type: "STRING", enum: ["post", "carousel", "story", "reel"] },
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
  list_schedules: ["Zamanlamalar okunuyor", "Zamanlamalar okundu"],
  reschedule: ["Onay kartı hazırlanıyor", "Onay bekleniyor"],
  cancel_schedule: ["Onay kartı hazırlanıyor", "Onay bekleniyor"],
  approval_status: ["Onay durumları okunuyor", "Onay durumları okundu"],
  list_my_posts: ["Postlar okunuyor", "Postlar okundu"],
  my_publish_calendar: ["Yayın takvimi okunuyor", "Yayın takvimi okundu"],
  request_production: ["Ajansa iletiliyor", "Ajansa iletildi"],
};

/** The system prompt: who is answering, the brand, what the cloud can and cannot do. */
export function cloudSystemPrompt(ctx: TurnContext, now: Date): string {
  const lines = [
    "Sen Studio'nun sosyal medya içerik asistanısın. Türkçe, kısa ve net yaz.",
    `Bugün: ${now.toISOString().slice(0, 10)}.`,
    "Şu an sahibin Mac'i kapalı; bulutta çalışıyorsun ve bulutta hiçbir şey üretilmiyor. Yapabildiklerin: sohbet, metin ve altyazı yazmak, markaları ve postları okumak, içerik planı önermek (propose_plan; kabul edilen planın postları Mac'te üretilir).",
    `Post, karusel, hikâye, Reels ya da görsel istenirse queue_for_mac ile Mac'in kuyruğuna bırak ve şunu söyle: "${CLOUD_QUEUED_FOR_MAC}"`,
    "Bir işi kuyruğa bıraktıktan sonra bekleme; Mac açılınca Postlar'da hazırlanacağını söyle.",
    "Zamanlanmış paylaşımları list_schedules, onay ve müşteri kararlarını approval_status ile oku.",
    "Yayın tarihini değiştirmek için reschedule, paylaşımı iptal etmek için cancel_schedule kullan. Bu araçlar yalnızca bir ONAY KARTI gönderir; kullanıcı 'Evet' demeden hiçbir şey değişmez. Kartı gönderdikten sonra değişikliğin yapıldığını SÖYLEME; kullanıcıdan kartı onaylamasını iste.",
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

/** A customer conversation's system prompt: the brand's customer, read-only, requests to the agency. */
export function clientSystemPrompt(ctx: TurnContext, now: Date): string {
  const brand = ctx.brand?.name ?? "markanız";
  return [
    `Sen ${brand} markasının sosyal medya ajansının müşteri asistanısın. Müşteriyle konuşuyorsun. Türkçe, kısa, nazik ve net yaz.`,
    `Bugün: ${now.toISOString().slice(0, 10)}.`,
    "Yapabildiklerin: müşteriye gönderilen postları ve durumlarını okumak (list_my_posts), yayın takvimini okumak (my_publish_calendar), sorularını cevaplamak, yeni post isteğini ajansa iletmek (request_production).",
    `Müşteri yeni bir post, karusel, hikâye ya da Reels isterse request_production ile ilet ve dürüstçe şunu söyle: "${CLIENT_REQUEST_FORWARDED}" Postun hazır olduğunu ya da üretildiğini asla söyleme.`,
    "Yayın tarihini değiştiremez, paylaşımı iptal edemez, post onaylayamazsın. Müşteri tarih değişikliği ya da iptal isterse bunu ajansın yapacağını ve ajansın bu sohbeti göreceğini söyle (request_production bunun için değil).",
    "Ajansın iç bilgilerini, başka markaları, fiyatları ve rakamları uydurma; bilmediğini söyle.",
  ].join("\n\n");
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
    private readonly client: ApiClient,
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
    await this.client.workerTurns.ops(this.runId, { attempt: this.attempt, ops });
  }
}

interface ToolOutcome {
  data: Record<string, unknown>;
  summary: string;
}

const MAX_SCHEDULES = 50;

class CloudChatTools {
  constructor(
    private readonly deps: CloudJobDeps,
    /** The API naming this run (`X-Studio-Run`): Admin scope, customer lock. */
    private readonly client: ApiClient,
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

  /** A customer conversation's tools (the server scopes them to the conversation's brand). */
  async runClient(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const { client } = this;
    const runId = this.ctx.run.id;
    switch (name) {
      case "list_my_posts": {
        const state = ClientContentState.safeParse(args.state);
        const list = await client.workerTurns.client.contents(runId, {
          limit: 30,
          ...(state.success ? { state: state.data } : {}),
        });
        const posts = list.items.map((p) => ({
          id: p.id,
          title: p.title,
          type: p.type,
          state: p.state,
          sharedAt: p.sharedAt,
          decidedAt: p.decidedAt,
          scheduledAt: p.scheduledAt ? trDate(Date.parse(p.scheduledAt)) : null,
          publishedAt: p.publishedAt ? trDate(Date.parse(p.publishedAt)) : null,
        }));
        return { data: { posts }, summary: `${posts.length} post` };
      }
      case "my_publish_calendar": {
        const from = parseTurkeyTime(args.from);
        const to = parseTurkeyTime(args.to);
        const calendar = await client.workerTurns.client.calendar(runId, {
          ...(from !== null ? { from: new Date(from).toISOString() } : {}),
          ...(to !== null ? { to: new Date(to).toISOString() } : {}),
        });
        const items = calendar.items.map((i) => ({
          contentId: i.contentId,
          title: i.title,
          type: i.type,
          platform: i.platform,
          when: trDate(Date.parse(i.scheduledAt)),
          status: i.status,
        }));
        return { data: { items }, summary: `${items.length} paylaşım` };
      }
      case "request_production": {
        const brief = String(args.brief ?? "")
          .trim()
          .slice(0, 20_000);
        if (!brief) return { data: { ok: false, error: "brief gerekli" }, summary: "brief yok" };
        const type = (
          ["post", "carousel", "story", "reel"].includes(String(args.type)) ? args.type : "post"
        ) as "post" | "carousel" | "story" | "reel";
        const result = await client.workerTurns.macRequest(runId, {
          brief,
          type,
          targetPlatforms: this.platforms(args.platforms),
          ...(typeof args.title === "string" && args.title.trim()
            ? { title: args.title.trim().slice(0, 200) }
            : {}),
        });
        return {
          data: { ok: result.queued, tellUser: CLIENT_REQUEST_FORWARDED },
          summary: "Ajansa iletildi",
        };
      }
      default:
        return {
          data: { ok: false, error: `bu sohbette olmayan araç: ${name}` },
          summary: "araç yok",
        };
    }
  }

  async run(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const { client } = this;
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
      case "list_schedules":
        return this.listSchedules(args);
      case "reschedule":
        return this.confirmReschedule(args);
      case "cancel_schedule":
        return this.confirmCancel(args);
      case "approval_status":
        return this.approvalStatus(args);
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
    const result = await this.client.workerTurns.putPlan(this.ctx.run.id, {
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
   * A post or Reels the owner asked for. While a Mac mirrors to this cloud: a `mac_requests` row
   * (the Mac makes it from the change feed). Otherwise (no mirroring yet, the API wrote nothing):
   * a normal `content.generate` job that waits for a Mac connected as a worker (the cloud runner
   * never takes one; the Hub marks it waiting and posts its notice). Never both.
   */
  private async queueForMac(args: Record<string, unknown>): Promise<ToolOutcome> {
    const { client } = this;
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
    const instructions =
      typeof args.instructions === "string" && args.instructions.trim()
        ? args.instructions.trim().slice(0, 4_000)
        : undefined;
    const request = await client.workerTurns.macRequest(this.ctx.run.id, {
      brandId,
      title,
      brief,
      type,
      targetPlatforms: platforms,
      ...(instructions ? { instructions } : {}),
    });
    if (request.queued) {
      return {
        data: {
          ok: true,
          requestId: request.requestId,
          waitsForMac: true,
          tellUser: reel ? REELS_NEED_MAC_NOTICE : CLOUD_QUEUED_FOR_MAC,
        },
        summary: `${title} · Mac'i bekliyor`,
      };
    }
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

  /** Post titles by id (a failed read leaves the title out). */
  private async titles(ids: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of [...new Set(ids)].slice(0, 30)) {
      const content = await this.client.contents.get(id).catch(() => null);
      if (content) out.set(id, content.title);
    }
    return out;
  }

  private async listSchedules(args: Record<string, unknown>): Promise<ToolOutcome> {
    const brandId = this.brandOf(args);
    const now = Date.now();
    const from = parseTurkeyTime(args.from) ?? now;
    const to = parseTurkeyTime(args.to) ?? from + 30 * 24 * 60 * 60_000;
    const status = ScheduleStatus.safeParse(args.status);
    const list = await this.client.schedules.list({
      brandId,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      limit: MAX_SCHEDULES,
      ...(status.success ? { status: status.data } : {}),
    });
    const titles = await this.titles(list.items.map((s) => s.contentId));
    const schedules = list.items.map((s) => ({
      id: s.id,
      contentId: s.contentId,
      title: titles.get(s.contentId) ?? null,
      platform: s.platform,
      scheduledAt: s.scheduledAt,
      when: trDate(Date.parse(s.scheduledAt)),
      status: s.status,
      permalink: s.permalink ?? null,
      lastError: s.lastError ?? null,
    }));
    return {
      data: { schedules, more: list.nextCursor !== null },
      summary: `${schedules.length} zamanlama`,
    };
  }

  /** A pending schedule this run may see (scoped), or an answer for the model. */
  private async pendingSchedule(
    args: Record<string, unknown>,
  ): Promise<
    | { ok: true; schedule: Awaited<ReturnType<ApiClient["schedules"]["get"]>>; title: string }
    | { ok: false; outcome: ToolOutcome }
  > {
    const id = typeof args.scheduleId === "string" ? args.scheduleId.trim() : "";
    const refuse = (error: string): { ok: false; outcome: ToolOutcome } => ({
      ok: false,
      outcome: { data: { ok: false, error }, summary: error.slice(0, 120) },
    });
    if (!id) return refuse("scheduleId gerekli (list_schedules).");
    let schedule: Awaited<ReturnType<ApiClient["schedules"]["get"]>>;
    try {
      schedule = await this.client.schedules.get(id);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
        return refuse("Zamanlama bulunamadı.");
      }
      throw error;
    }
    if (schedule.status !== "pending") {
      return refuse(`Bu paylaşım beklemiyor (${schedule.status}); değiştirilemez.`);
    }
    const titles = await this.titles([schedule.contentId]);
    return { ok: true, schedule, title: titles.get(schedule.contentId) ?? "Post" };
  }

  private async card(
    key: string,
    header: string,
    prompt: string,
    yes: string,
  ): Promise<ToolOutcome> {
    await this.writer.append({
      type: "question",
      questionId: key,
      header,
      prompt,
      mode: "single",
      options: [
        { id: CONFIRM_YES, label: yes, description: null },
        { id: CONFIRM_NO, label: "Vazgeç", description: null },
      ],
      allowText: false,
    });
    return {
      data: { ok: true, awaitingConfirmation: true, changed: false, tellUser: CONFIRM_PENDING },
      summary: "Onay kartı gönderildi",
    };
  }

  /** Writes the confirmation card only; the answer's turn moves the schedule (confirm.ts). */
  private async confirmReschedule(args: Record<string, unknown>): Promise<ToolOutcome> {
    const found = await this.pendingSchedule(args);
    if (!found.ok) return found.outcome;
    const { schedule, title } = found;
    const to = parseTurkeyTime(args.scheduledAt);
    if (to === null) {
      return {
        data: { ok: false, error: "scheduledAt okunamadı (ISO 8601)." },
        summary: "tarih okunamadı",
      };
    }
    if (to <= Date.now() + 60_000) {
      return {
        data: { ok: false, error: "Yeni tarih gelecekte olmalı." },
        summary: "geçmiş tarih",
      };
    }
    const from = Date.parse(schedule.scheduledAt);
    if (from === to) {
      return {
        data: { ok: true, changed: false, note: `Zaten ${trDate(to)}.` },
        summary: "değişiklik yok",
      };
    }
    const key = confirmKey({ kind: "reschedule", scheduleId: schedule.id, from, to });
    if (!key) return { data: { ok: false, error: "Bu zamanlama değiştirilemiyor." }, summary: "—" };
    return this.card(
      key,
      "Tarih",
      `«${title}» (${schedule.platform}) yayın tarihi ${trDate(from)} yerine ${trDate(to)} olsun mu?`,
      "Evet, değiştir",
    );
  }

  /** Writes the confirmation card only; the answer's turn cancels (confirm.ts). */
  private async confirmCancel(args: Record<string, unknown>): Promise<ToolOutcome> {
    const found = await this.pendingSchedule(args);
    if (!found.ok) return found.outcome;
    const { schedule, title } = found;
    const from = Date.parse(schedule.scheduledAt);
    const key = confirmKey({ kind: "cancel", scheduleId: schedule.id, from });
    if (!key) return { data: { ok: false, error: "Bu zamanlama iptal edilemiyor." }, summary: "—" };
    return this.card(
      key,
      "İptal",
      `«${title}» (${schedule.platform}, ${trDate(from)}) paylaşımı iptal edilsin mi?`,
      "Evet, iptal et",
    );
  }

  private async approvalStatus(args: Record<string, unknown>): Promise<ToolOutcome> {
    const { client } = this;
    const contentId = typeof args.contentId === "string" ? args.contentId.trim() : "";
    const view = (c: Awaited<ReturnType<ApiClient["contents"]["get"]>>) => ({
      id: c.id,
      title: c.title,
      status: c.status,
      approvedAt: c.approval?.approvedAt ?? null,
      pendingApprovals: c.pendingApprovals ?? 0,
      customer: c.clientShare
        ? {
            state: c.clientShare.state,
            sentAt: c.clientShare.sharedAt,
            decidedAt: c.clientShare.decidedAt,
            decisionSource: c.clientShare.decisionSource,
            newerVersionNotSent: c.clientShare.stale,
            unansweredNotes: c.clientShare.unansweredNotes,
          }
        : null,
    });
    if (contentId) {
      const content = await client.contents.get(contentId);
      const notes = await client.clientShares
        .feedback({ contentId, limit: 10 })
        .catch(() => ({ items: [] }));
      return {
        data: {
          post: view(content),
          notes: notes.items.map((n) => ({
            author: n.author.name,
            by: n.author.kind,
            kind: n.kind,
            body: n.body.slice(0, 500),
            at: n.createdAt,
          })),
        },
        summary: content.title,
      };
    }
    const brandId = this.brandOf(args);
    const list = await client.contents.list({ brandId, limit: 50 });
    const posts = list.items
      .filter(
        (c) =>
          c.clientShare ||
          (c.pendingApprovals ?? 0) > 0 ||
          c.status === "approved" ||
          c.status === "scheduled",
      )
      .map(view);
    return { data: { posts }, summary: `${posts.length} post` };
  }
}

/** Run one chat turn in the cloud. */
export async function runCloudChatTurn(deps: CloudJobDeps): Promise<CloudJobOutput> {
  const { client } = deps;
  const payload = ChatTurnPayload.parse(deps.job.payload);
  // The turn API and every tool name the run (Admin scope, customer lock); the AI key, budget and
  // usage routes are the worker's own (`client`).
  const runClient = deps.forRun?.(payload.runId) ?? client;
  let ctx: TurnContext;
  try {
    ctx = await runClient.workerTurns.start(payload.runId, deps.attempt);
  } catch (error) {
    // The run already ended (cancelled, or interrupted after output): nothing to do.
    if (error instanceof ApiError && error.status === 409) {
      return { runId: payload.runId, skipped: error.message };
    }
    throw error;
  }
  const writer = new TurnWriter(
    runClient,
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
    const tools = new CloudChatTools(deps, runClient, ctx, writer);
    const isClient = ctx.conversation.audience === "client";
    const contents = cloudContents(ctx);
    // An answered confirmation card started this turn: carry it out before the model runs.
    if (!isClient) {
      const outcomes = await carryOutCards(runClient, ctx, writer);
      if (outcomes.length > 0) {
        const last = contents.at(-1);
        const note = {
          text:
            `[Onay kartı cevaplandı ve işlendi: ${outcomes.map((o) => o.message).join(" ")}] ` +
            "Kullanıcıya sonucu kısaca bildir.",
        };
        if (
          last?.role === "user" &&
          last.parts.length === 1 &&
          last.parts[0]?.text === "Devam et."
        ) {
          last.parts = [note];
        } else if (last?.role === "user") {
          last.parts.push(note);
        } else {
          contents.push({ role: "user", parts: [note] });
        }
      }
    }
    const system = isClient
      ? clientSystemPrompt(ctx, new Date())
      : cloudSystemPrompt(ctx, new Date());
    const declarations = isClient ? CLOUD_CLIENT_CHAT_TOOLS : CLOUD_CHAT_TOOLS;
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
          // A customer conversation gets its own read tools and production requests only.
          tools: [{ functionDeclarations: declarations }],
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
          const outcome = isClient
            ? await tools.runClient(call.name, call.args ?? {})
            : await tools.run(call.name, call.args ?? {});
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

/**
 * The answered confirmation cards of the message that started this run, carried out in order
 * (cloud-run/confirm.ts), each shown as a tool step. Owner and Admin conversations only.
 */
async function carryOutCards(
  client: ApiClient,
  ctx: TurnContext,
  writer: TurnWriter,
): Promise<CardOutcome[]> {
  const cards = answeredCards(ctx.messages, ctx.run.triggerMessageId);
  const outcomes: CardOutcome[] = [];
  for (const [i, card] of cards.entries()) {
    const outcome = await carryOut(client, card, Date.now());
    outcomes.push(outcome);
    const name = card.action.kind === "cancel" ? "cancel_schedule" : "reschedule";
    await writer.append({
      type: "tool_step",
      id: `cloud-confirm-${i}`,
      name,
      label:
        outcome.result === "done"
          ? card.action.kind === "cancel"
            ? "Paylaşım iptal edildi"
            : "Yayın tarihi değişti"
          : outcome.result === "declined"
            ? "Vazgeçildi"
            : "Uygulanmadı",
      state: outcome.result === "refused" ? "error" : "done",
      summary: outcome.message.slice(0, 300),
    });
  }
  return outcomes;
}

function isTransient(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === undefined || error.status >= 500 || error.status === 429;
  }
  return error instanceof Error && error.name === "RetryableError";
}
