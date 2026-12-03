/**
 * Cloud mode's account connect flow (contract social-account.ts, "Cloud connect flow"): Facebook
 * Login and LinkedIn OAuth return to this API (`/api/oauth/{platform}/callback`) instead of the
 * Mac's loopback port. Local mode keeps the Mac's flow (`meta/exchange`, `linkedin/oauth`) and
 * answers 404 here.
 *
 * Who may do what (default deny):
 * - start and confirm: an `owner` session of the default tenant with a recent password check
 *   (`requireLocal` = step-up in cloud mode); Admins (ADMIN_ROUTES: forbidden), customers
 *   (CLIENT_ROUTES), workers and every other caller get 403;
 * - follow and cancel: an owner session, and only the flow it started (another one is 404);
 * - the callback: public (the browser comes back from Meta / LinkedIn without the app's bearer
 *   token), so the `state` is the credential: 32 random bytes, stored only as SHA-256, valid for
 *   OAUTH_FLOW_TTL_MS and used once (a conditional update takes it); wrong ones count against the
 *   client address. It acts only for the owner who started the flow, and only while that account
 *   is still an enabled owner.
 *
 * Secrets: the App / Client Secret is sealed on the row until the redirect has used it; the Meta
 * user token until the owner picked the Pages. Both are wiped when the flow ends, and on expiry.
 * No token ever goes back to an app or into a page. The cloud's own app settings
 * (`META_APP_ID` / `META_APP_SECRET`, `LINKEDIN_CLIENT_ID` / `LINKEDIN_CLIENT_SECRET`) are read by
 * the owner through `GET /api/social-accounts/oauth/config`: the IDs, and only whether a secret is
 * there.
 *
 * Back to the app: a flow started with `returnTo` (`app` | `web`, contract `OAuthReturnTo`) ends
 * its redirect with a 303 to a FIXED place (`studio://oauth-done`, or the web app's page on this
 * origin) carrying only the flow's id and status, so `ASWebAuthenticationSession` closes by
 * itself. Never a URL from the request (no open redirect), never a code or a token.
 */
import { createRoute, z } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  OAUTH_APP_RETURN_URL,
  OAUTH_CALLBACK_PATHS,
  OAUTH_FLOW_TTL_MS,
  OAUTH_WEB_RETURN_PATH,
  OAuthAppConfig,
  OAuthFlow,
  OAuthFlowConfirm,
  OAuthFlowStart,
  OAuthFlowStarted,
  type OAuthPlatform,
  type OAuthReturnTo,
  type SocialAccount,
} from "@studio/contract";
import { and, eq, gt, inArray } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { toSocialAccount } from "../db/mappers.ts";
import { oauthFlows, socialAccounts, socialAccountTokens, users } from "../db/schema.ts";
import type { AuditActor } from "../lib/audit.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import { ApiProblem, badRequest, conflict, errorBody, notFound, toProblem } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { isCloud } from "../lib/mode.ts";
import {
  discoverMetaPages,
  exchangeLinkedInCode,
  exchangeMetaCode,
  exchangeMetaLongLivedToken,
  linkedInApiBase,
  linkedInAuthorizeUrl,
  linkedInOAuthBase,
  META_LOGIN_SCOPES,
  metaAuthorizeUrl,
  metaGraphBase,
  readMetaGrantedScopes,
} from "../lib/oauth.ts";
import { OAUTH_FLOW_WIPED, oauthFlowHousekeeping } from "../lib/oauth-flows.ts";
import { RULES, release, reserve, sweep } from "../lib/rate-limit.ts";
import { type AppEnv, createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { decryptSetting, encryptSetting } from "../lib/token-vault.ts";
import { clientAddress, isOwnerSession, requireLocal } from "../middleware/access.ts";
import { requireBrand } from "./brands.ts";
import { connectMetaPages, pageTokenExpiry, upsertPlatformAccount } from "./social-accounts.ts";

const tags = ["Social accounts"];
const forbidden = json(ApiErrorBody, "Not an owner session (or no recent password check).");

type FlowRow = typeof oauthFlows.$inferSelect;

const NOT_IN_LOCAL =
  "Bu uç yalnızca bulut kipinde var; Mac'te hesap bağlama tarayıcı dönüşünü kendisi karşılar.";

/** Cloud mode only: local mode keeps the Mac's loopback flow. */
const cloudOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isCloud(c.env)) return c.json(errorBody("not_found", NOT_IN_LOCAL), 404);
  await next();
};

/** An `owner` session of the default tenant (the flow's own user is checked per flow). */
const ownerSessionOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isOwnerSession(c.get("principal"))) {
    return c.json(
      errorBody("forbidden", "Sosyal hesap bağlama yalnızca sahip hesabıyla yapılabilir."),
      403,
    );
  }
  await next();
};

/** The cloud's own app ID / secret pair of a platform (wrangler vars and secrets). */
function cloudApp(env: AppEnv["Bindings"], platform: OAuthPlatform) {
  const [id, secret] =
    platform === "meta"
      ? [env.META_APP_ID, env.META_APP_SECRET]
      : [env.LINKEDIN_CLIENT_ID, env.LINKEDIN_CLIENT_SECRET];
  return { id: id?.trim() || null, secret: secret?.trim() || null };
}

/** The cloud's secret, when it belongs to this very app ID (else the app must send one). */
function cloudSecretFor(
  env: AppEnv["Bindings"],
  platform: OAuthPlatform,
  clientId: string,
): string | null {
  const app = cloudApp(env, platform);
  return app.id !== null && app.id === clientId ? app.secret : null;
}

const secretName = (flowId: string) => `oauth_flow:${flowId}:secret`;
const tokenName = (flowId: string) => `oauth_flow:${flowId}:user_token`;

const WIPED = OAUTH_FLOW_WIPED;

const LIVE = ["pending", "exchanging", "ready"] as const;

function statusOf(row: FlowRow, now: number): OAuthFlow["status"] {
  if ((LIVE as readonly string[]).includes(row.status) && row.expiresAt.getTime() <= now) {
    return "expired";
  }
  return row.status;
}

async function toFlow(db: Db, row: FlowRow, now = Date.now()): Promise<OAuthFlow> {
  let connected: SocialAccount[] = [];
  if (row.connectedAccountIds.length > 0) {
    const found = await db
      .select({ account: socialAccounts, token: socialAccountTokens })
      .from(socialAccounts)
      .leftJoin(socialAccountTokens, eq(socialAccounts.id, socialAccountTokens.socialAccountId))
      .where(inArray(socialAccounts.id, row.connectedAccountIds));
    connected = found.map((r) => toSocialAccount(r.account, r.token));
  }
  return OAuthFlow.parse({
    id: row.id,
    platform: row.platform,
    brandId: row.brandId,
    status: statusOf(row, now),
    expiresAt: row.expiresAt.toISOString(),
    pages: row.pages,
    missingScopes: row.missingScopes,
    longLived: row.longLived,
    connectedAccounts: connected,
    error: row.error,
  });
}

/** The flow, when it belongs to the calling owner session (anything else: 404). */
async function ownFlow(c: Context<AppEnv>, db: Db, id: string): Promise<FlowRow> {
  const principal = c.get("principal");
  const row = await db.query.oauthFlows.findFirst({ where: eq(oauthFlows.id, id) });
  if (!row || !isOwnerSession(principal) || row.userId !== principal.userId) {
    throw notFound("connect flow", id);
  }
  return row;
}

/** Ends a flow as failed and wipes what it held. */
async function failFlow(db: Db, id: string, message: string, now: number): Promise<void> {
  await db
    .update(oauthFlows)
    .set({ ...WIPED, status: "failed", error: message.slice(0, 500), updatedAt: new Date(now) })
    .where(eq(oauthFlows.id, id));
}

// --- the page the browser shows after the redirect --------------------------------------------

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );

function callbackPage(c: Context<AppEnv>, status: 200 | 400 | 429, title: string, text: string) {
  const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Studio — ${escapeHtml(title)}</title>
<style>body{font:16px -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f5f5f7;color:#1d1d1f}main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:0;line-height:1.5;color:#424245}@media (prefers-color-scheme:dark){body{background:#1c1c1e;color:#f5f5f7}p{color:#c7c7cc}}</style>
</head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main></body></html>`;
  return c.body(html, status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
}

/**
 * The end of a redirect for a flow started with `returnTo`: a 303 to the fixed place, with only
 * the flow's id and status (no code, no token, no message), and no referrer for it to leak.
 */
function returnRedirect(
  c: Context<AppEnv>,
  returnTo: OAuthReturnTo,
  flowId: string,
  status: OAuthFlow["status"],
) {
  const target =
    returnTo === "app"
      ? new URL(OAUTH_APP_RETURN_URL)
      : new URL(OAUTH_WEB_RETURN_PATH, new URL(c.req.url).origin);
  target.search = new URLSearchParams({ flow: flowId, status }).toString();
  return c.body(null, 303, {
    Location: target.toString(),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
}

const PAGE_BAD_STATE =
  "Bu giriş dönüşü Studio'da başlatılmış, süresi geçmemiş bir bağlantıya ait değil ya da zaten kullanıldı. Studio'dan bağlamayı yeniden başlatın.";

// --- routes ---------------------------------------------------------------------------------------

export const oauthFlowRoutes = createRouter();

oauthFlowRoutes.use("/api/oauth/*", cloudOnly);
oauthFlowRoutes.use("/api/social-accounts/oauth/*", cloudOnly);
oauthFlowRoutes.use("/api/social-accounts/oauth/*", ownerSessionOnly);
// Starting a connection and writing its tokens: step-up (a recent password check).
oauthFlowRoutes.use("/api/social-accounts/oauth/start", requireLocal);
oauthFlowRoutes.use("/api/social-accounts/oauth/:id/confirm", requireLocal);

// Before `/oauth/{id}`: the fixed path wins.
oauthFlowRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/social-accounts/oauth/config",
    tags,
    summary: "The cloud's Meta App ID / LinkedIn Client ID (cloud mode; owner)",
    description:
      "What the cloud keeps for account connections, so an app can start a flow without " +
      "typing the IDs: the IDs (not secret) and whether the cloud has the matching secret " +
      "(`secretConfigured`: `start` may then leave `clientSecret` out). A secret's value is " +
      "never returned. Admins, customers and workers: 403. 404 in local mode.",
    responses: { 200: json(OAuthAppConfig, "The IDs and the secret flags."), 403: forbidden },
  }),
  async (c) => {
    const meta = cloudApp(c.env, "meta");
    const linkedin = cloudApp(c.env, "linkedin");
    return c.json(
      OAuthAppConfig.parse({
        meta: { appId: meta.id, secretConfigured: meta.id !== null && meta.secret !== null },
        linkedin: {
          clientId: linkedin.id,
          secretConfigured: linkedin.id !== null && linkedin.secret !== null,
        },
      }),
      200,
    );
  },
);

oauthFlowRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/social-accounts/oauth/start",
    tags,
    summary: "Start connecting a Meta / LinkedIn account (cloud mode; owner, step-up)",
    description:
      "Returns the login URL to open in the browser. Meta / LinkedIn redirect back to " +
      "`/api/oauth/{platform}/callback` on this API (register `redirectUri` in the app). An " +
      "older unfinished flow of the same owner is cancelled. With `returnTo` the redirect ends " +
      "with a 303 to a fixed place (`app`: `studio://oauth-done`, `web`: `/oauth-done` on this " +
      "origin) with `?flow=<id>&status=<status>` only. 404 in local mode.",
    request: { body: jsonBody(OAuthFlowStart) },
    responses: {
      201: json(OAuthFlowStarted, "The flow and the login URL."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const principal = c.get("principal");
    if (!isOwnerSession(principal)) throw new ApiProblem("forbidden", "owner session required");
    const db = createDb(c.env.DB);
    await requireBrand(db, input.brandId);
    const envSecret = cloudSecretFor(c.env, input.platform, input.clientId);
    if (!input.clientSecret && !envSecret) {
      throw badRequest(
        input.platform === "meta"
          ? "Bulutta Facebook girişi için Meta uygulamasının App Secret değeri gerekir."
          : "LinkedIn girişi için uygulamanın Client Secret değeri gerekir.",
        [{ path: "clientSecret", message: "required for the code exchange" }],
      );
    }
    const now = Date.now();
    const id = newId();
    const state = randomToken(32);
    const redirectUri = `${new URL(c.req.url).origin}${OAUTH_CALLBACK_PATHS[input.platform]}`;
    // Sealed only when the app sent one (the cloud's own secret is read at the redirect).
    const sealed = input.clientSecret
      ? await encryptSetting(c.env, secretName(id), input.clientSecret)
      : null;
    const at = new Date(now);
    await db.batch([
      ...oauthFlowHousekeeping(db, now),
      // Only the latest login of an owner can finish: an older live one is cancelled.
      db
        .update(oauthFlows)
        .set({ ...WIPED, status: "cancelled", updatedAt: at })
        .where(and(eq(oauthFlows.userId, principal.userId), inArray(oauthFlows.status, [...LIVE]))),
      db.insert(oauthFlows).values({
        id,
        stateHash: await sha256Hex(state),
        platform: input.platform,
        brandId: input.brandId,
        userId: principal.userId,
        clientId: input.clientId,
        redirectUri,
        ...(sealed
          ? {
              secretCiphertext: sealed.ciphertext,
              secretIv: sealed.iv,
              secretKeyVersion: sealed.keyVersion,
            }
          : {}),
        status: "pending",
        returnTo: input.returnTo ?? null,
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(now + OAUTH_FLOW_TTL_MS),
      }),
    ]);
    const row = await db.query.oauthFlows.findFirst({ where: eq(oauthFlows.id, id) });
    if (!row) throw new Error("connect flow was not stored");
    const authorizeUrl =
      input.platform === "meta"
        ? metaAuthorizeUrl({ appId: input.clientId, redirectUri, state })
        : linkedInAuthorizeUrl({
            clientId: input.clientId,
            redirectUri,
            state,
            oauthBase: linkedInOAuthBase(c.env),
          });
    return c.json(
      OAuthFlowStarted.parse({ flow: await toFlow(db, row, now), authorizeUrl, redirectUri }),
      201,
    );
  },
);

oauthFlowRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/social-accounts/oauth/{id}",
    tags,
    summary: "Where a connect flow stands (cloud mode; the owner who started it)",
    description:
      "The app follows its flow while the browser is open: `pending` until the redirect, then " +
      "`ready` (Meta: pick the Pages, `confirm`), `connected`, `failed`, `cancelled` or `expired`.",
    request: { params: IdParams },
    responses: { 200: json(OAuthFlow, "The flow."), 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const db = createDb(c.env.DB);
    const row = await ownFlow(c, db, c.req.valid("param").id);
    const now = Date.now();
    // The app follows its flow until it ends: an expired one gives up what it held right here.
    if (statusOf(row, now) === "expired" && (row.secretCiphertext || row.tokenCiphertext)) {
      await db.update(oauthFlows).set(WIPED).where(eq(oauthFlows.id, row.id));
    }
    return c.json(await toFlow(db, row, now), 200);
  },
);

oauthFlowRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/social-accounts/oauth/{id}/confirm",
    tags,
    summary: "Meta: connect the picked Pages / Instagram accounts (cloud mode; owner, step-up)",
    description:
      "Only for a `ready` Meta flow. Uses the user token the redirect stored (never sent to the " +
      "app), vaults the picked accounts and wipes the user token. A failure leaves the flow " +
      "`ready` so the pick can be sent again.",
    request: { params: IdParams, body: jsonBody(OAuthFlowConfirm) },
    responses: {
      200: json(OAuthFlow, "The flow, `connected`."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { selections } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const flow = await ownFlow(c, db, c.req.valid("param").id);
    const now = Date.now();
    if (flow.platform !== "meta") throw conflict("Bu bağlantıda seçilecek Sayfa yok.");
    if (statusOf(flow, now) !== "ready" || !flow.tokenCiphertext || !flow.tokenIv) {
      throw conflict(
        statusOf(flow, now) === "expired"
          ? "Bağlantının süresi doldu; Facebook girişini yeniden başlatın."
          : "Bu bağlantı Sayfa seçimi beklemiyor.",
      );
    }
    // Taken once: two confirms at the same time do not both connect.
    const taken = await db
      .update(oauthFlows)
      .set({ status: "exchanging", updatedAt: new Date(now) })
      .where(
        and(
          eq(oauthFlows.id, flow.id),
          eq(oauthFlows.status, "ready"),
          gt(oauthFlows.expiresAt, new Date(now)),
        ),
      )
      .returning({ id: oauthFlows.id });
    if (taken.length === 0) throw conflict("Bu bağlantı Sayfa seçimi beklemiyor.");
    try {
      const userToken = await decryptSetting(c.env, tokenName(flow.id), {
        ciphertext: flow.tokenCiphertext,
        iv: flow.tokenIv,
        keyVersion: flow.tokenKeyVersion,
      });
      const discovered = await discoverMetaPages({
        userAccessToken: userToken,
        baseUrl: metaGraphBase(c.env),
      });
      const connected = await connectMetaPages({
        db,
        env: c.env,
        actor: await ownerActor(db, flow.userId),
        brandId: flow.brandId,
        discovered,
        selections: new Map(selections.map((s) => [s.pageId, s])),
        pageExpiresAt: pageTokenExpiry(flow.tokenExpiresAt, now),
      });
      if (connected.length === 0) {
        throw conflict(
          "Seçilen hesaplar bağlanamadı: başka bir markaya bağlı ya da Sayfada yayın yetkiniz yok.",
        );
      }
      await db
        .update(oauthFlows)
        .set({
          ...WIPED,
          status: "connected",
          connectedAccountIds: connected.map((a) => a.id),
          error: null,
          updatedAt: new Date(),
        })
        .where(eq(oauthFlows.id, flow.id));
    } catch (error) {
      // Back to the pick (the user token is still there): the owner may send it again.
      await db
        .update(oauthFlows)
        .set({ status: "ready", updatedAt: new Date() })
        .where(and(eq(oauthFlows.id, flow.id), eq(oauthFlows.status, "exchanging")));
      throw error;
    }
    const row = await db.query.oauthFlows.findFirst({ where: eq(oauthFlows.id, flow.id) });
    if (!row) throw notFound("connect flow", flow.id);
    return c.json(await toFlow(db, row), 200);
  },
);

oauthFlowRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/social-accounts/oauth/{id}/cancel",
    tags,
    summary: "Give up a connect flow (cloud mode; the owner who started it)",
    description: "Wipes what the flow holds. A finished flow is returned as it is.",
    request: { params: IdParams },
    responses: { 200: json(OAuthFlow, "The flow."), 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const db = createDb(c.env.DB);
    const flow = await ownFlow(c, db, c.req.valid("param").id);
    await db
      .update(oauthFlows)
      .set({ ...WIPED, status: "cancelled", updatedAt: new Date() })
      .where(and(eq(oauthFlows.id, flow.id), inArray(oauthFlows.status, [...LIVE])));
    const row = await db.query.oauthFlows.findFirst({ where: eq(oauthFlows.id, flow.id) });
    if (!row) throw notFound("connect flow", flow.id);
    return c.json(await toFlow(db, row), 200);
  },
);

// --- the redirect (public) -------------------------------------------------------------------------

/** The owner who started a flow, as the audit log's actor (it must still be an enabled owner). */
async function ownerActor(db: Db, userId: string): Promise<AuditActor> {
  const row = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (row?.role !== "owner" || row.disabledAt) {
    throw new ApiProblem(
      "forbidden",
      "Bağlantıyı başlatan sahip hesabı artık yetkili değil; bağlama yapılmadı.",
    );
  }
  return { kind: "user", id: row.id, label: row.name, tenantId: row.tenantId };
}

async function flowSecret(c: Context<AppEnv>, flow: FlowRow): Promise<string> {
  if (flow.secretCiphertext && flow.secretIv) {
    return decryptSetting(c.env, secretName(flow.id), {
      ciphertext: flow.secretCiphertext,
      iv: flow.secretIv,
      keyVersion: flow.secretKeyVersion,
    });
  }
  const secret = cloudSecretFor(c.env, flow.platform, flow.clientId);
  if (secret) return secret;
  throw new ApiProblem(
    "conflict",
    "Uygulama gizli anahtarı bulunamadı; bağlamayı yeniden başlatın.",
  );
}

/** Meta: code → (long-lived) user token → Pages; the flow waits for the owner's pick. */
async function finishMeta(c: Context<AppEnv>, db: Db, flow: FlowRow, code: string) {
  const baseUrl = metaGraphBase(c.env);
  const appSecret = await flowSecret(c, flow);
  const short = await exchangeMetaCode({
    appId: flow.clientId,
    appSecret,
    code,
    redirectUri: flow.redirectUri,
    baseUrl,
  });
  const long = await exchangeMetaLongLivedToken({
    appId: flow.clientId,
    appSecret,
    shortLivedToken: short.accessToken,
    baseUrl,
  });
  const granted = await readMetaGrantedScopes({ userAccessToken: long.accessToken, baseUrl });
  const pages = await discoverMetaPages({ userAccessToken: long.accessToken, baseUrl });
  const required = META_LOGIN_SCOPES.filter((s) => s !== "business_management");
  const sealed = await encryptSetting(c.env, tokenName(flow.id), long.accessToken);
  await db
    .update(oauthFlows)
    .set({
      ...WIPED,
      tokenCiphertext: sealed.ciphertext,
      tokenIv: sealed.iv,
      tokenKeyVersion: sealed.keyVersion,
      tokenExpiresAt: long.expiresAt,
      longLived: true,
      // Page tokens stay out of the row (fresh ones are read at the pick).
      pages: pages.map(({ pageAccessToken: _omit, ...rest }) => rest),
      missingScopes: granted ? required.filter((s) => !granted.includes(s)) : [],
      status: "ready",
      error: null,
      updatedAt: new Date(),
    })
    .where(eq(oauthFlows.id, flow.id));
  return pages.length;
}

/** LinkedIn: code → member token, vaulted for the brand at once (no pick). */
async function finishLinkedIn(c: Context<AppEnv>, db: Db, flow: FlowRow, code: string) {
  const actor = await ownerActor(db, flow.userId);
  const exchanged = await exchangeLinkedInCode({
    clientId: flow.clientId,
    clientSecret: await flowSecret(c, flow),
    code,
    redirectUri: flow.redirectUri,
    oauthBase: linkedInOAuthBase(c.env),
    apiBase: linkedInApiBase(c.env),
  });
  const connected = await upsertPlatformAccount({
    db,
    actor,
    env: c.env,
    brandId: flow.brandId,
    platform: "linkedin",
    externalId: exchanged.personUrn,
    handle: exchanged.name,
    accessToken: exchanged.accessToken,
    expiresAt: new Date(Date.now() + exchanged.expiresInSeconds * 1000),
    scopes: exchanged.scopes,
  });
  if (!connected) throw new Error("failed to connect LinkedIn account");
  await db
    .update(oauthFlows)
    .set({
      ...WIPED,
      status: "connected",
      connectedAccountIds: [connected.id],
      error: null,
      updatedAt: new Date(),
    })
    .where(eq(oauthFlows.id, flow.id));
  return connected.handle;
}

const CallbackQuery = z.object({
  code: z.string().max(4096).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(500).optional(),
  error_reason: z.string().max(500).optional(),
  error_description: z.string().max(1000).optional(),
});

async function callback(c: Context<AppEnv>, platform: OAuthPlatform) {
  const parsed = CallbackQuery.safeParse(c.req.query());
  const q = parsed.success ? parsed.data : {};
  const db = createDb(c.env.DB);
  const ip = clientAddress(c);
  const now = Date.now();
  // Counted before the state is looked at; given back when it was a real flow's.
  const slot = await reserve(db, RULES.oauthCallbackClient, ip, now);
  if (!slot.ok) {
    return callbackPage(c, 429, "Çok fazla deneme", "Biraz bekleyip Studio'dan yeniden deneyin.");
  }
  const flow = q.state
    ? await db.query.oauthFlows.findFirst({
        where: eq(oauthFlows.stateHash, await sha256Hex(q.state)),
      })
    : undefined;
  if (!flow || flow.platform !== platform) {
    await sweep(db, now);
    return callbackPage(c, 400, "Giriş tamamlanamadı", PAGE_BAD_STATE);
  }
  await release(db, RULES.oauthCallbackClient, ip);
  // Used once: only a pending, unexpired flow is taken.
  const taken = await db
    .update(oauthFlows)
    .set({ status: "exchanging", updatedAt: new Date(now) })
    .where(
      and(
        eq(oauthFlows.id, flow.id),
        eq(oauthFlows.status, "pending"),
        gt(oauthFlows.expiresAt, new Date(now)),
      ),
    )
    .returning({ id: oauthFlows.id });
  if (taken.length === 0) return callbackPage(c, 400, "Giriş tamamlanamadı", PAGE_BAD_STATE);
  // From here on the flow is this redirect's: with `returnTo` the browser goes back to the app.
  const back = flow.returnTo;

  const denied = q.error_description ?? q.error_reason ?? q.error;
  if (denied !== undefined || !q.code) {
    const message =
      denied !== undefined
        ? `Giriş tamamlanmadı: ${denied.replace(/\+/g, " ")}`
        : "Giriş yanıtında yetki kodu yok; Studio'dan yeniden deneyin.";
    await failFlow(db, flow.id, message, now);
    if (back) return returnRedirect(c, back, flow.id, "failed");
    return callbackPage(c, 400, "Giriş tamamlanmadı", message);
  }
  try {
    if (platform === "meta") {
      await ownerActor(db, flow.userId);
      const pages = await finishMeta(c, db, flow, q.code);
      if (back) return returnRedirect(c, back, flow.id, "ready");
      return callbackPage(
        c,
        200,
        "Facebook girişi tamamlandı",
        pages > 0
          ? "Studio'ya dönün; bağlanacak Sayfaları ve Instagram hesaplarını orada seçin. Bu sekmeyi kapatabilirsiniz."
          : "Giriş tamamlandı ama bu Facebook hesabının yönettiği bir Sayfa bulunamadı. Studio'ya dönün.",
      );
    }
    const handle = await finishLinkedIn(c, db, flow, q.code);
    if (back) return returnRedirect(c, back, flow.id, "connected");
    return callbackPage(
      c,
      200,
      "LinkedIn bağlandı",
      `${handle} Studio'ya bağlandı. Bu sekmeyi kapatıp Studio'ya dönebilirsiniz.`,
    );
  } catch (error) {
    const problem = toProblem(error);
    if (problem.code === "internal_error") console.error("api: connect flow failed", error);
    const message =
      problem.code === "internal_error"
        ? "Bağlama tamamlanamadı; Studio'dan yeniden deneyin."
        : problem.message;
    await failFlow(db, flow.id, message, Date.now());
    if (back) return returnRedirect(c, back, flow.id, "failed");
    return callbackPage(c, 400, "Bağlama tamamlanamadı", message);
  }
}

oauthFlowRoutes.get(OAUTH_CALLBACK_PATHS.meta, (c) => callback(c, "meta"));
oauthFlowRoutes.get(OAUTH_CALLBACK_PATHS.linkedin, (c) => callback(c, "linkedin"));

// Documented by hand: the browser gets an HTML page, not JSON.
for (const platform of ["meta", "linkedin"] as const) {
  oauthFlowRoutes.openAPIRegistry.registerPath({
    method: "get",
    path: OAUTH_CALLBACK_PATHS[platform],
    tags,
    summary: `${platform === "meta" ? "Facebook Login" : "LinkedIn OAuth"} redirect (cloud mode; public)`,
    description:
      "Where the browser comes back after the login (`code`, `state`, or `error*`). The " +
      "`state` of a flow started with `POST /api/social-accounts/oauth/start` is required and " +
      "works once. Answers a short HTML page; the app follows the flow itself.",
    request: { query: CallbackQuery },
    responses: {
      200: { description: "Done (HTML)." },
      303: {
        description:
          "Done or failed, for a flow started with `returnTo`: to `studio://oauth-done` or this " +
          "origin's `/oauth-done`, with `?flow=<id>&status=<ready|connected|failed>` only.",
      },
      400: { description: "Unknown, used or expired state, or the login failed (HTML)." },
      404: { description: "Local mode." },
      429: { description: "Too many unknown states from this address (HTML)." },
    },
  });
}
