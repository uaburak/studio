/**
 * Customer chat (docs/MUSTERI-PANELI-PLANI.md §7, Faz 5).
 *
 * Panel (session cookie, inside portalApi):
 *   GET  /brands/:brandId/chat            this customer's conversation about the brand
 *   POST /brands/:brandId/chat            { text } → answer (or the contact card)
 *   GET  /admin/chat-config               { hasKey, model, updatedAt }  (never the key)
 *   PUT  /admin/chat-config               { geminiApiKey?, model? }
 *   GET  /admin/chats                     every conversation (brand, customer, last message)
 *   GET  /admin/chats/:chatId             a conversation, with why answers were withheld
 * Mac (PUBLISHER_TOKEN, under /v1/portal):
 *   GET  /chat/config  PUT /chat/config   the Gemini key + model from Ayarlar → Yapay zekâ
 *   GET  /chat/usage?after=               answered turns' tokens ("müşteri sohbeti" spend)
 *
 * Every answer passes: rate / token limits → prefilter → model (no tools, own brand facts only)
 * → leak check. Any failure gives the customer a calm sentence and the contact card, never a raw
 * error. The key is sealed with TOKEN_ENCRYPTION_KEY and is never returned or logged.
 */

import {
  CLOUD_PUBLISHER_ERROR_STATUS,
  type PortalChatConfigState,
  PortalChatConfigSync,
  type PortalChatUsagePage,
} from "@studio/contract";
import { Hono } from "hono";
import { z } from "zod";
import { decryptToken, encryptToken, importTokenKey } from "../../crypto.ts";
import { CONTACT, contactLinks } from "../contact.ts";
import { requireBrandAccess } from "../guard.ts";
import { json, type PortalContext, type PortalEnv, portalError, readBody } from "../http.ts";
import { hit, type RateRule } from "../rate-limit.ts";
import { brandContext } from "./context.ts";
import { leakCheck, type PrefilterReason, prefilter } from "./filters.ts";
import { askGemini, ChatModelError, type ChatTurn } from "./gemini.ts";
import { systemPrompt } from "./prompt.ts";

export const CHAT_MAX_CHARS = 1000;
export const CHAT_RULES = {
  minute: { name: "chat:minute", limit: 6, windowMs: 60_000 },
  day: { name: "chat:day", limit: 60, windowMs: 86_400_000 },
} satisfies Record<string, RateRule>;
/** Tokens (in + out) one customer may spend per 24 hours. */
export const CHAT_DAILY_TOKENS = 60_000;
const HISTORY_TURNS = 10;
const KEY_AAD = "portal:gemini-key";

const firstName = CONTACT.name.split(" ")[0] ?? CONTACT.name;

export const CHAT_TEXT: Record<PrefilterReason | "limit" | "error" | "no_key" | "leak", string> = {
  production: `Bu isteği buradan karşılayamıyorum. Bir değişiklik isterseniz postun altındaki "Revize iste" seçeneğini kullanabilir ya da ${firstName} ile görüşebilirsiniz.`,
  how_made: `Bu konuda bilgi veremiyorum. Sorularınız için ${firstName} ile iletişime geçebilirsiniz.`,
  self: `Ben yalnızca planlarınız ve paylaşımlarınız hakkında bilgi veren marka asistanıyım. Diğer sorularınız için ${firstName} ile iletişime geçebilirsiniz.`,
  injection: `Bu isteğe yardımcı olamıyorum. Planlarınız ya da paylaşımlarınız hakkında sorabilir veya ${firstName} ile iletişime geçebilirsiniz.`,
  commercial: `Fiyat, ödeme ve sözleşme konularında ${firstName} size yardımcı olacaktır.`,
  complaint: `Bunu duyduğuma üzüldüm. En hızlı çözüm için lütfen ${firstName} ile iletişime geçin.`,
  limit: `Şu an daha fazla soruya yanıt veremiyorum. Lütfen daha sonra tekrar deneyin ya da ${firstName} ile iletişime geçin.`,
  error: `Şu an yanıt veremiyorum. Lütfen biraz sonra tekrar deneyin ya da ${firstName} ile iletişime geçin.`,
  no_key: `Sohbet şu an kullanılamıyor. Sorularınız için ${firstName} ile iletişime geçebilirsiniz.`,
  leak: `Bu konuda size ${firstName} yardımcı olabilir.`,
};

// --- config (sealed key, model) --------------------------------------------------------------

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readConfig(db: D1Database) {
  const rows = await db
    .prepare("SELECT name, value, updated_at FROM portal_config")
    .all<{ name: string; value: string; updated_at: number }>();
  const get = (n: string) => rows.results.find((r) => r.name === n);
  return {
    sealedKey: get("gemini_key")?.value ?? null,
    fingerprint: get("gemini_key_fingerprint")?.value ?? null,
    model: get("chat_model")?.value ?? null,
    updatedAt: Math.max(0, ...rows.results.map((r) => r.updated_at)) || null,
  };
}

export async function chatConfigState(db: D1Database): Promise<PortalChatConfigState> {
  const c = await readConfig(db);
  return {
    hasKey: c.sealedKey !== null,
    fingerprint: c.fingerprint,
    model: c.model,
    updatedAt: c.updatedAt ? new Date(c.updatedAt).toISOString() : null,
  };
}

async function writeConfig(
  env: Env,
  input: { geminiApiKey?: string | null; model?: string | null },
  by: string,
) {
  const db = env.PORTAL_DB;
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  const put = (name: string, value: string) =>
    db
      .prepare(
        `INSERT INTO portal_config (name, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .bind(name, value, now, by);
  const del = (name: string) => db.prepare("DELETE FROM portal_config WHERE name = ?").bind(name);
  if (input.geminiApiKey !== undefined) {
    if (input.geminiApiKey === null) {
      statements.push(del("gemini_key"), del("gemini_key_fingerprint"));
    } else {
      const key = await importTokenKey(env.TOKEN_ENCRYPTION_KEY);
      statements.push(
        put("gemini_key", await encryptToken(key, input.geminiApiKey, KEY_AAD)),
        put("gemini_key_fingerprint", (await sha256Hex(input.geminiApiKey)).slice(0, 16)),
      );
    }
  }
  if (input.model !== undefined) {
    statements.push(input.model === null ? del("chat_model") : put("chat_model", input.model));
  }
  if (statements.length) await db.batch(statements);
  console.log(
    JSON.stringify({
      event: "portal_chat_config",
      by,
      key: input.geminiApiKey === undefined ? "unchanged" : input.geminiApiKey ? "set" : "removed",
      model: input.model ?? null,
    }),
  );
}

async function liveConfig(env: Env) {
  const c = await readConfig(env.PORTAL_DB);
  if (!c.sealedKey || !c.model) return null;
  try {
    const key = await importTokenKey(env.TOKEN_ENCRYPTION_KEY);
    return { apiKey: await decryptToken(key, c.sealedKey, KEY_AAD), model: c.model };
  } catch {
    console.error(JSON.stringify({ event: "portal_chat_key_unreadable" }));
    return null;
  }
}

// --- panel ---------------------------------------------------------------------------------

export const portalChat = new Hono<PortalEnv>();
portalChat.use("/brands/:brandId/chat", requireBrandAccess("brandId"));

async function chatFor(c: PortalContext, create: boolean): Promise<string | null> {
  const db = c.env.PORTAL_DB;
  const brandId = c.req.param("brandId") as string;
  const userId = c.get("user").id;
  const existing = await db
    .prepare("SELECT id FROM portal_chats WHERE brand_id = ? AND user_id = ?")
    .bind(brandId, userId)
    .first<{ id: string }>();
  if (existing || !create) return existing?.id ?? null;
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO portal_chats (id, brand_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (brand_id, user_id) DO NOTHING`,
    )
    .bind(id, brandId, userId, now, now)
    .run();
  return (await chatFor(c, false)) ?? id;
}

const presentMessage = (m: {
  id: string;
  role: string;
  body: string;
  escalate: number;
  created_at: number;
}) => ({
  id: m.id,
  role: m.role,
  text: m.body,
  escalate: m.escalate === 1,
  createdAt: new Date(m.created_at).toISOString(),
});

portalChat.get("/brands/:brandId/chat", async (c) => {
  const chatId = await chatFor(c, false);
  const rows = chatId
    ? await c.env.PORTAL_DB.prepare(
        `SELECT id, role, body, escalate, created_at FROM portal_chat_messages
         WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`,
      )
        .bind(chatId)
        .all<{ id: string; role: string; body: string; escalate: number; created_at: number }>()
    : { results: [] };
  return json({
    messages: rows.results.reverse().map(presentMessage),
    contact: contactLinks(),
    notice: `Konuşmalar ${firstName} ile paylaşılır.`,
  });
});

const Ask = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, "Mesaj boş olamaz.")
      .max(CHAT_MAX_CHARS, `Mesaj en çok ${CHAT_MAX_CHARS} karakter olabilir.`),
  })
  .strict();

portalChat.post("/brands/:brandId/chat", async (c) => {
  const body = await readBody(c, Ask);
  if (!body.ok) return body.response;
  const db = c.env.PORTAL_DB;
  const user = c.get("user");
  const brandId = c.req.param("brandId") as string;
  const chatId = await chatFor(c, true);
  if (!chatId) return portalError("not_found", "Bulunamadı.");
  const question = body.data.text;
  const now = Date.now();

  const store = async (
    role: "user" | "assistant",
    text: string,
    extra: {
      escalate?: boolean;
      blocked?: string | null;
      model?: string | null;
      input?: number;
      output?: number;
    } = {},
    at = Date.now(),
  ) => {
    const id = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO portal_chat_messages
           (id, chat_id, role, body, escalate, blocked, model, input_tokens, output_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        chatId,
        role,
        text,
        extra.escalate ? 1 : 0,
        extra.blocked ?? null,
        extra.model ?? null,
        extra.input ?? 0,
        extra.output ?? 0,
        at,
      )
      .run();
    return { id, role, body: text, escalate: extra.escalate ? 1 : 0, created_at: at };
  };
  const finish = async (
    answer: string,
    escalate: boolean,
    blocked: string | null,
    usage?: { model: string; input: number; output: number },
  ) => {
    await store("user", question, { blocked }, now);
    const reply = await store(
      "assistant",
      answer,
      {
        escalate,
        blocked,
        ...(usage ? { model: usage.model, input: usage.input, output: usage.output } : {}),
      },
      Math.max(Date.now(), now + 1),
    );
    await db
      .prepare("UPDATE portal_chats SET updated_at = ? WHERE id = ?")
      .bind(Date.now(), chatId)
      .run();
    console.log(JSON.stringify({ event: "portal_chat", brandId, blocked, escalate }));
    return json({ message: presentMessage(reply), contact: escalate ? contactLinks() : null });
  };

  // 1) limits
  const [minuteOk, dayOk] = await Promise.all([
    hit(db, CHAT_RULES.minute, user.id),
    hit(db, CHAT_RULES.day, user.id),
  ]);
  const spent = await db
    .prepare(
      `SELECT COALESCE(SUM(m.input_tokens + m.output_tokens), 0) AS n FROM portal_chat_messages m
       JOIN portal_chats ch ON ch.id = m.chat_id WHERE ch.user_id = ? AND m.created_at > ?`,
    )
    .bind(user.id, now - 86_400_000)
    .first<{ n: number }>();
  if (!minuteOk || !dayOk || (spent?.n ?? 0) >= CHAT_DAILY_TOKENS) {
    return finish(CHAT_TEXT.limit, true, "limit");
  }

  // 2) out-of-scope questions and injection never reach the model
  const reason = prefilter(question);
  if (reason) return finish(CHAT_TEXT[reason], true, "prefilter");

  // 3) the model: no tools, this brand's facts only
  const config = await liveConfig(c.env);
  if (!config) return finish(CHAT_TEXT.no_key, true, "no_key");
  const history = await db
    .prepare(
      `SELECT role, body FROM portal_chat_messages WHERE chat_id = ? AND blocked IS NULL
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .bind(chatId, HISTORY_TURNS * 2)
    .all<{ role: "user" | "assistant"; body: string }>();
  const context = await brandContext(db, brandId, now);
  let result: Awaited<ReturnType<typeof askGemini>>;
  try {
    result = await askGemini({
      apiKey: config.apiKey,
      model: config.model,
      system: systemPrompt(context.brandName),
      context: context.text,
      history: history.results.reverse().map((h): ChatTurn => ({ role: h.role, text: h.body })),
      question,
    });
  } catch (err) {
    const why = err instanceof ChatModelError ? err.reason : "network";
    console.error(JSON.stringify({ event: "portal_chat_model_failed", reason: why }));
    return finish(CHAT_TEXT.error, true, "error");
  }
  const usage = { model: config.model, input: result.inputTokens, output: result.outputTokens };

  // 4) never trust the output alone
  if (!result.answer || leakCheck(result.answer)) {
    return finish(CHAT_TEXT.leak, true, "leak", usage);
  }
  return finish(result.answer, result.escalate, null, usage);
});

// --- admin ----------------------------------------------------------------------------------

portalChat.get("/admin/chat-config", async (c) => {
  const state = await chatConfigState(c.env.PORTAL_DB);
  return json({ hasKey: state.hasKey, model: state.model, updatedAt: state.updatedAt });
});

const AdminConfig = z
  .object({
    geminiApiKey: z.string().trim().min(10).max(256).nullable().optional(),
    model: z
      .string()
      .trim()
      .regex(
        /^gemini-[a-z0-9.-]{1,60}$/,
        "Geçerli bir Gemini model adı girin (ör. gemini-…-flash).",
      )
      .nullable()
      .optional(),
  })
  .strict();

portalChat.put("/admin/chat-config", async (c) => {
  const body = await readBody(c, AdminConfig);
  if (!body.ok) return body.response;
  await writeConfig(c.env, body.data, c.get("user").id);
  const state = await chatConfigState(c.env.PORTAL_DB);
  return json({ hasKey: state.hasKey, model: state.model, updatedAt: state.updatedAt });
});

portalChat.get("/admin/chats", async (c) => {
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT ch.id, ch.updated_at, b.id AS brand_id, b.name AS brand_name, u.name AS user_name,
            u.email AS user_email,
            (SELECT COUNT(*) FROM portal_chat_messages m WHERE m.chat_id = ch.id AND m.role = 'user') AS questions,
            (SELECT COUNT(*) FROM portal_chat_messages m WHERE m.chat_id = ch.id AND m.escalate = 1) AS escalations,
            (SELECT body FROM portal_chat_messages m WHERE m.chat_id = ch.id AND m.role = 'user'
               ORDER BY created_at DESC LIMIT 1) AS last_question
     FROM portal_chats ch JOIN portal_brands b ON b.id = ch.brand_id JOIN portal_users u ON u.id = ch.user_id
     ORDER BY ch.updated_at DESC LIMIT 200`,
  ).all<{
    id: string;
    updated_at: number;
    brand_id: string;
    brand_name: string;
    user_name: string;
    user_email: string;
    questions: number;
    escalations: number;
    last_question: string | null;
  }>();
  return json({
    chats: rows.results.map((r) => ({
      id: r.id,
      brand: { id: r.brand_id, name: r.brand_name },
      customer: { name: r.user_name, email: r.user_email },
      questions: r.questions,
      escalations: r.escalations,
      lastQuestion: r.last_question,
      updatedAt: new Date(r.updated_at).toISOString(),
    })),
  });
});

portalChat.get("/admin/chats/:chatId", async (c) => {
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT id, role, body, escalate, blocked, created_at FROM portal_chat_messages
     WHERE chat_id = ? ORDER BY created_at, id`,
  )
    .bind(c.req.param("chatId"))
    .all<{
      id: string;
      role: string;
      body: string;
      escalate: number;
      blocked: string | null;
      created_at: number;
    }>();
  if (rows.results.length === 0) return portalError("not_found", "Bulunamadı.");
  return json({
    messages: rows.results.map((m) => ({ ...presentMessage(m), blocked: m.blocked })),
  });
});

// --- Mac (/v1/portal) ------------------------------------------------------------------------

export const portalChatMirror = new Hono<{ Bindings: Env }>();

portalChatMirror.get("/chat/config", async (c) =>
  Response.json(await chatConfigState(c.env.PORTAL_DB)),
);

portalChatMirror.put("/chat/config", async (c) => {
  let parsed: ReturnType<typeof PortalChatConfigSync.safeParse>;
  try {
    parsed = PortalChatConfigSync.safeParse(await c.req.json());
  } catch {
    parsed = PortalChatConfigSync.safeParse(null);
  }
  if (!parsed.success) {
    return Response.json(
      { error: { code: "validation_error", message: "invalid chat config" } },
      { status: CLOUD_PUBLISHER_ERROR_STATUS.validation_error },
    );
  }
  await writeConfig(c.env, parsed.data, "mac");
  return Response.json(await chatConfigState(c.env.PORTAL_DB));
});

const CURSOR_RE = /^(\d{1,15}):([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;

portalChatMirror.get("/chat/usage", async (c) => {
  const after = c.req.query("after") ?? "";
  const m = after ? CURSOR_RE.exec(after) : null;
  if (after && !m) {
    return Response.json(
      { error: { code: "validation_error", message: "invalid cursor" } },
      { status: CLOUD_PUBLISHER_ERROR_STATUS.validation_error },
    );
  }
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT m.id, m.model, m.input_tokens, m.output_tokens, m.created_at, ch.brand_id
     FROM portal_chat_messages m JOIN portal_chats ch ON ch.id = m.chat_id
     WHERE m.input_tokens > 0 AND (m.created_at > ?1 OR (m.created_at = ?1 AND m.id > ?2))
     ORDER BY m.created_at, m.id LIMIT 201`,
  )
    .bind(m ? Number(m[1]) : -1, m ? (m[2] as string) : "")
    .all<{
      id: string;
      model: string | null;
      input_tokens: number;
      output_tokens: number;
      created_at: number;
      brand_id: string;
    }>();
  const page = rows.results.slice(0, 200);
  const last = page.at(-1);
  const cursor = last ? `${last.created_at}:${last.id}` : after || null;
  const body: PortalChatUsagePage = {
    items: page.map((r) => ({
      id: r.id,
      brandId: r.brand_id,
      model: r.model ?? "unknown",
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      occurredAt: new Date(r.created_at).toISOString(),
    })),
    nextCursor: rows.results.length > 200 ? cursor : null,
    cursor,
  };
  return Response.json(body);
});
