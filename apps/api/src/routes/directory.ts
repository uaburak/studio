import {
  APP_STATE_RE,
  ComputerHeartbeat,
  ComputerInput,
  ComputerRoutes,
  ComputerTunnel,
  DESKTOP_REDIRECT_RE,
  DesktopExchange,
  DesktopSession,
  DIRECTORY_EXCHANGE_CODE_PREFIX,
  DIRECTORY_EXCHANGE_CODE_TTL_MS,
  DIRECTORY_LOGIN_TTL_MS,
  DIRECTORY_MAX_COMPUTERS,
  DIRECTORY_SESSION_PREFIX,
  DIRECTORY_SESSION_TOKEN_RE,
  DIRECTORY_SESSION_TTL_MS,
  type DirectoryAccount,
  type DirectoryComputer,
  DirectoryComputerList,
  DirectorySession,
  type ErrorCode,
  GOOGLE_AUTH_URL,
  GOOGLE_ID_TOKEN_MAX_AGE_MS,
  GOOGLE_SCOPES,
  PairTicketIssued,
  PairTicketRequest,
  PhoneSignIn,
  PKCE_CHALLENGE_RE,
} from "@studio/contract";
import { and, count, desc, eq, gt, isNotNull, isNull, lt, ne } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";
import { createDb, type Db } from "../db/client.ts";
import {
  directoryAccounts,
  directoryComputers,
  directoryLoginFlows,
  directorySessions,
} from "../db/schema.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import {
  emailAllowed,
  exchangeGoogleCode,
  type GoogleIdentity,
  IdTokenError,
  iosClientId,
  verifyGoogleIdToken,
  webClientId,
} from "../lib/directory/google.ts";
import { pkceChallenge, sameString } from "../lib/directory/jose.ts";
import { issueTicket, publicTicketKeys } from "../lib/directory/tickets.ts";
import {
  CloudflareTunnels,
  newTunnelSlug,
  type TunnelConfig,
  tunnelConfig,
  tunnelHostname,
} from "../lib/directory/tunnels.ts";
import { errorBody, zodIssues } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { isCloud, publicBaseUrl } from "../lib/mode.ts";
import {
  type RateRule,
  release,
  requestLimiter,
  requestRule,
  reserve,
  sweep,
} from "../lib/rate-limit.ts";
import { type AppEnv, createRouter } from "../lib/router.ts";
import { clientAddress } from "../middleware/access.ts";

/*
 * ACCOUNT DIRECTORY routes (packages/contract/src/directory.ts has the whole flow). Cloud mode
 * only: in local mode every path here answers 404, before anything is read.
 *
 * They live outside /api on purpose: middleware/access.ts (the single-tenant principals: the Mac,
 * workers, devices, `sus_` accounts) never sees them, and a directory session (`sds_…`) is never a
 * principal there. A directory session reaches only these routes and only its own account's rows
 * (every query below is filtered by the session's account id).
 *
 *   PUBLIC (rate-limited per client address):
 *     GET  /auth/google/start       → 302 Google (a started sign-in, counted)
 *     GET  /auth/google/callback    → 302 the desktop's 127.0.0.1 redirect (wrong / used state counted)
 *     POST /auth/google/exchange    one-time code + PKCE verifier (failures counted)
 *     POST /auth/google/id-token    the phone's id_token (failures counted)
 *   DIRECTORY SESSION (`Authorization: Bearer sds_…`, per-session request limit):
 *     GET  /directory/me, POST /directory/sign-out, GET /directory/computers,
 *     DELETE /directory/computers/{id}
 *   COMPUTER SESSION only: PUT /directory/computers/self, POST /directory/computers/self/tunnel
 *   PHONE SESSION only:    POST /directory/computers/{id}/pair-ticket
 */

const WINDOW_MS = 10 * 60_000;
const RULE_START: RateRule = { name: "directory:start", limit: 30, windowMs: WINDOW_MS };
const RULE_CALLBACK: RateRule = { name: "directory:callback", limit: 20, windowMs: WINDOW_MS };
const RULE_EXCHANGE: RateRule = { name: "directory:exchange", limit: 20, windowMs: WINDOW_MS };
const RULE_ID_TOKEN: RateRule = { name: "directory:id-token", limit: 20, windowMs: WINDOW_MS };

/** Do not write `last_used_at` more often than this per session. */
const LAST_USED_RESOLUTION_MS = 60_000;

const CALLBACK_PATH = "/auth/google/callback";

type DirCtx = Context<AppEnv>;
type AccountRow = typeof directoryAccounts.$inferSelect;
type ComputerRow = typeof directoryComputers.$inferSelect;
type SessionRow = typeof directorySessions.$inferSelect;

export const directoryRoutes = createRouter();

/** Nothing of the directory exists in local mode; nothing it answers is cached. */
const cloudOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isCloud(c.env)) {
    return c.json(errorBody("not_found", `no route for ${c.req.method} ${c.req.path}`), 404);
  }
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
};

directoryRoutes.use("/auth/google/*", cloudOnly);
directoryRoutes.use("/directory", cloudOnly);
directoryRoutes.use("/directory/*", cloudOnly);

// --- helpers --------------------------------------------------------------------------------------

function fail(
  c: DirCtx,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503,
  code: ErrorCode,
  message: string,
  headers?: Record<string, string>,
) {
  return c.json(errorBody(code, message), status, headers);
}

/** A short Turkish page for the browser (the desktop's sign-in tab). */
function page(c: DirCtx, status: 200 | 400 | 429 | 503, message: string) {
  const escaped = message.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return c.html(
    `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Studio</title>
<style>body{font:15px -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;background:#fff;color:#101010}
@media(prefers-color-scheme:dark){body{background:#161617;color:#f2f2f3}}p{max-width:420px;text-align:center;line-height:1.5;padding:0 24px}</style>
</head><body><p>${escaped}</p></body></html>`,
    status,
  );
}

/** This API's public origin (where Google sends the browser back). */
function publicOrigin(c: DirCtx): string {
  return publicBaseUrl(c.env) ?? new URL(c.req.url).origin;
}

async function parseJson<T extends z.ZodType>(
  c: DirCtx,
  schema: T,
): Promise<{ ok: true; data: z.output<T> } | { ok: false; response: Response }> {
  const raw = await c.req.json().catch(() => undefined);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: c.json(
        errorBody("validation_error", "invalid request json", zodIssues(parsed.error)),
        400,
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

function toAccount(row: AccountRow): DirectoryAccount {
  return { id: row.id, email: row.email, name: row.name, pictureUrl: row.pictureUrl ?? null };
}

function toComputer(row: ComputerRow): DirectoryComputer {
  const routes = ComputerRoutes.safeParse(row.routes ?? {});
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    macId: row.macId ?? null,
    routes: routes.success
      ? routes.data
      : { lanAddresses: [], lanPort: null, bonjourName: null, tunnelUrl: null },
    tunnelManaged: row.tunnelId !== null && row.tunnelHostname !== null,
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function upsertAccount(db: Db, identity: GoogleIdentity, now: Date): Promise<AccountRow> {
  const [row] = await db
    .insert(directoryAccounts)
    .values({
      id: newId(),
      googleSub: identity.sub,
      email: identity.email,
      name: identity.name,
      pictureUrl: identity.picture,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: directoryAccounts.googleSub,
      set: {
        email: identity.email,
        name: identity.name,
        pictureUrl: identity.picture,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new Error("directory account upsert returned nothing");
  return row;
}

async function issueSession(
  db: Db,
  input: {
    accountId: string;
    kind: "computer" | "phone";
    computerId?: string;
    deviceName?: string;
  },
  now: number,
): Promise<{ token: string; expiresAt: Date }> {
  const token = `${DIRECTORY_SESSION_PREFIX}${randomToken(32)}`;
  const expiresAt = new Date(now + DIRECTORY_SESSION_TTL_MS);
  await db.insert(directorySessions).values({
    id: newId(),
    accountId: input.accountId,
    tokenHash: await sha256Hex(token),
    kind: input.kind,
    computerId: input.computerId ?? null,
    deviceName: input.deviceName ?? null,
    createdAt: new Date(now),
    lastUsedAt: new Date(now),
    expiresAt,
  });
  return { token, expiresAt };
}

interface Session {
  row: SessionRow;
  account: AccountRow;
}

/** The live directory session of the request, or the response that refuses it. */
async function session(c: DirCtx): Promise<Session | Response> {
  const header = c.req.header("Authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const token = match?.[1] ?? "";
  if (!DIRECTORY_SESSION_TOKEN_RE.test(token)) {
    return fail(c, 401, "unauthorized", "Google ile giriş yapın (Authorization: Bearer sds_…).", {
      "WWW-Authenticate": "Bearer",
    });
  }
  const db = createDb(c.env.DB);
  const now = Date.now();
  const rows = await db
    .select({ row: directorySessions, account: directoryAccounts })
    .from(directorySessions)
    .innerJoin(directoryAccounts, eq(directoryAccounts.id, directorySessions.accountId))
    .where(
      and(
        eq(directorySessions.tokenHash, await sha256Hex(token)),
        isNull(directorySessions.revokedAt),
        gt(directorySessions.expiresAt, new Date(now)),
      ),
    )
    .limit(1);
  const found = rows[0];
  if (!found) {
    return fail(c, 401, "unauthorized", "Oturum bitti. Google ile yeniden giriş yapın.", {
      "WWW-Authenticate": "Bearer",
    });
  }
  const slot = requestLimiter.hit(requestRule(c.env, false), `directory:${found.row.id}`, now);
  if (!slot.ok) {
    return fail(c, 429, "rate_limited", "Çok fazla istek. Biraz bekleyip yeniden deneyin.", {
      "Retry-After": String(slot.retryAfterSeconds),
    });
  }
  if (!found.row.lastUsedAt || now - found.row.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
    await db
      .update(directorySessions)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(directorySessions.id, found.row.id));
  }
  return found;
}

/** The computer of a computer session (refuses phone sessions). */
async function ownComputer(c: DirCtx, s: Session): Promise<ComputerRow | Response> {
  if (s.row.kind !== "computer" || !s.row.computerId) {
    return fail(c, 403, "forbidden", "Bu uç yalnızca bilgisayarın kendi oturumuna açık.");
  }
  const row = await createDb(c.env.DB).query.directoryComputers.findFirst({
    where: and(
      eq(directoryComputers.id, s.row.computerId),
      eq(directoryComputers.accountId, s.account.id),
    ),
  });
  if (!row) return fail(c, 401, "unauthorized", "Bu bilgisayar dizinde yok. Yeniden giriş yapın.");
  return row;
}

/** Deletes a computer (its sessions go with it) after its managed tunnel, best effort. */
async function removeComputer(env: Env, db: Db, row: ComputerRow): Promise<void> {
  const config = tunnelConfig(env);
  if (config && (row.tunnelId || row.tunnelDnsRecordId)) {
    const api = new CloudflareTunnels(config);
    try {
      if (row.tunnelDnsRecordId) await api.deleteDns(row.tunnelDnsRecordId);
      if (row.tunnelId) await api.deleteTunnel(row.tunnelId);
    } catch (error) {
      // The row goes anyway; the ids stay in the log for the owner to delete by hand.
      console.warn(
        `directory: could not delete the tunnel of computer ${row.id} (tunnel ${row.tunnelId}, dns ${row.tunnelDnsRecordId})`,
        error,
      );
    }
  }
  await db.delete(directoryComputers).where(eq(directoryComputers.id, row.id));
}

async function limited(
  c: DirCtx,
  rule: RateRule,
  now: number,
): Promise<{ ip: string; retry: number | null }> {
  const ip = clientAddress(c);
  const slot = await reserve(createDb(c.env.DB), rule, ip, now);
  return { ip, retry: slot.ok ? null : slot.retryAfterSeconds };
}

// --- desktop sign-in: start (public) ------------------------------------------------------------

directoryRoutes.get("/auth/google/start", async (c) => {
  const q = c.req.query();
  const redirect = q.redirect_uri ?? "";
  const port = Number(DESKTOP_REDIRECT_RE.exec(redirect)?.[1] ?? "0");
  // Never send the browser anywhere that was not checked: a bad request gets a page.
  if (
    port < 1024 ||
    port > 65535 ||
    !APP_STATE_RE.test(q.state ?? "") ||
    !PKCE_CHALLENGE_RE.test(q.code_challenge ?? "") ||
    q.code_challenge_method !== "S256"
  ) {
    return page(
      c,
      400,
      "Bu giriş bağlantısı eksik ya da bozuk. Studio'dan “Google ile giriş yap”a yeniden tıklayın.",
    );
  }
  if (!c.env.GOOGLE_CLIENT_SECRET?.trim()) {
    return page(c, 503, "Google ile giriş bu sunucuda henüz açılmadı.");
  }
  const now = Date.now();
  const db = createDb(c.env.DB);
  const { retry } = await limited(c, RULE_START, now);
  if (retry !== null) {
    return page(c, 429, "Çok fazla giriş denemesi. Birkaç dakika sonra yeniden deneyin.");
  }
  const state = randomToken(32);
  const verifier = randomToken(48);
  const nonce = randomToken(24);
  await db.batch([
    db.delete(directoryLoginFlows).where(lt(directoryLoginFlows.expiresAt, new Date(now))),
    db.insert(directoryLoginFlows).values({
      id: newId(),
      stateHash: await sha256Hex(state),
      googleVerifier: verifier,
      nonce,
      appRedirect: redirect,
      appState: q.state as string,
      appChallenge: q.code_challenge as string,
      createdAt: new Date(now),
      expiresAt: new Date(now + DIRECTORY_LOGIN_TTL_MS),
    }),
  ]);
  const google = new URL(GOOGLE_AUTH_URL);
  google.search = new URLSearchParams({
    client_id: webClientId(c.env),
    redirect_uri: `${publicOrigin(c)}${CALLBACK_PATH}`,
    response_type: "code",
    scope: GOOGLE_SCOPES,
    state,
    nonce,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
    prompt: "select_account",
    access_type: "online",
  }).toString();
  return c.redirect(google.toString(), 302);
});

// --- desktop sign-in: Google's redirect (public) ----------------------------------------------------

directoryRoutes.get(CALLBACK_PATH, async (c) => {
  const q = c.req.query();
  const now = Date.now();
  const db = createDb(c.env.DB);
  const state = q.state ?? "";
  if (!state || state.length > 200) {
    return page(c, 400, "Bu giriş bağlantısı geçersiz. Studio'dan yeniden deneyin.");
  }
  const { ip, retry } = await limited(c, RULE_CALLBACK, now);
  if (retry !== null) {
    return page(c, 429, "Çok fazla geçersiz giriş isteği. Birkaç dakika sonra yeniden deneyin.");
  }
  // Single use: the conditional update is the claim.
  const [flow] = await db
    .update(directoryLoginFlows)
    .set({ usedAt: new Date(now) })
    .where(
      and(
        eq(directoryLoginFlows.stateHash, await sha256Hex(state)),
        isNull(directoryLoginFlows.usedAt),
        gt(directoryLoginFlows.expiresAt, new Date(now)),
      ),
    )
    .returning();
  if (!flow) {
    await sweep(db, now);
    return page(
      c,
      400,
      "Bu giriş bağlantısı kullanılmış ya da süresi dolmuş. Studio'dan yeniden deneyin.",
    );
  }
  await release(db, RULE_CALLBACK, ip);
  // The flow's own, checked redirect (DESKTOP_REDIRECT_RE at start), with the app's state.
  const back = (params: Record<string, string>) => {
    const target = new URL(flow.appRedirect);
    target.search = new URLSearchParams({ ...params, state: flow.appState }).toString();
    return c.redirect(target.toString(), 302);
  };
  if (q.error) {
    const reason = /^[a-z_]{1,40}$/.test(q.error) ? q.error : "access_denied";
    return back({ error: reason });
  }
  if (!q.code) return back({ error: "invalid_request" });

  let identity: GoogleIdentity;
  try {
    const idToken = await exchangeGoogleCode(c.env, {
      code: q.code,
      verifier: flow.googleVerifier,
      redirectUri: `${publicOrigin(c)}${CALLBACK_PATH}`,
    });
    identity = await verifyGoogleIdToken(idToken, {
      audience: webClientId(c.env),
      nonce: flow.nonce,
    });
  } catch (error) {
    console.warn(
      "directory: google sign-in failed",
      error instanceof Error ? error.message : error,
    );
    return back({ error: error instanceof IdTokenError ? "invalid_token" : "server_error" });
  }
  if (!emailAllowed(c.env, identity.email)) return back({ error: "not_allowed" });

  const account = await upsertAccount(db, identity, new Date(now));
  const code = `${DIRECTORY_EXCHANGE_CODE_PREFIX}${randomToken(32)}`;
  await db
    .update(directoryLoginFlows)
    .set({
      codeHash: await sha256Hex(code),
      accountId: account.id,
      codeExpiresAt: new Date(now + DIRECTORY_EXCHANGE_CODE_TTL_MS),
      // Google's verifier is spent; nothing reusable stays on the row.
      googleVerifier: "",
    })
    .where(eq(directoryLoginFlows.id, flow.id));
  return back({ code });
});

// --- desktop sign-in: the app trades its one-time code (public) -----------------------------------

directoryRoutes.post("/auth/google/exchange", async (c) => {
  const input = await parseJson(c, DesktopExchange);
  if (!input.ok) return input.response;
  const body = input.data;
  const now = Date.now();
  const db = createDb(c.env.DB);
  const keys = await publicTicketKeys(c.env);
  if (keys.length === 0) {
    return fail(
      c,
      503,
      "internal_error",
      "Sunucunun eşleşme anahtarı (DIRECTORY_TICKET_KEY) tanımlı değil.",
    );
  }
  const { ip, retry } = await limited(c, RULE_EXCHANGE, now);
  if (retry !== null) {
    return fail(c, 429, "rate_limited", "Çok fazla deneme. Biraz bekleyip yeniden deneyin.", {
      "Retry-After": String(retry),
    });
  }
  // Single use, whatever follows: the code is spent by this update.
  const [flow] = await db
    .update(directoryLoginFlows)
    .set({ codeUsedAt: new Date(now) })
    .where(
      and(
        eq(directoryLoginFlows.codeHash, await sha256Hex(body.code)),
        isNull(directoryLoginFlows.codeUsedAt),
        gt(directoryLoginFlows.codeExpiresAt, new Date(now)),
      ),
    )
    .returning();
  const wrong = () =>
    fail(
      c,
      401,
      "unauthorized",
      "Giriş kodu geçersiz, kullanılmış ya da süresi dolmuş. Yeniden giriş yapın.",
    );
  if (!flow?.accountId) return wrong();
  if (!sameString(await pkceChallenge(body.codeVerifier), flow.appChallenge)) return wrong();
  const account = await db.query.directoryAccounts.findFirst({
    where: eq(directoryAccounts.id, flow.accountId),
  });
  if (!account) return wrong();

  const installHash = await sha256Hex(body.installId);
  const existing = await db.query.directoryComputers.findFirst({
    where: eq(directoryComputers.installHash, installHash),
  });
  // The same computer signed in with another account before: that record (and its tunnel) goes.
  if (existing && existing.accountId !== account.id) await removeComputer(c.env, db, existing);
  const mine = existing && existing.accountId === account.id ? existing : undefined;
  if (!mine) {
    const [row] = await db
      .select({ n: count() })
      .from(directoryComputers)
      .where(eq(directoryComputers.accountId, account.id));
    if ((row?.n ?? 0) >= DIRECTORY_MAX_COMPUTERS) {
      return fail(
        c,
        409,
        "conflict",
        `Bu hesapta en fazla ${DIRECTORY_MAX_COMPUTERS} bilgisayar olabilir. Kullanmadığın birini telefondan ya da o bilgisayardan çıkış yaparak kaldır.`,
      );
    }
  }
  const computerInput = body.computer;
  const values = {
    name: computerInput.name,
    platform: computerInput.platform,
    macId: computerInput.macId,
    routes: computerInput.routes as Record<string, unknown>,
    lastSeenAt: new Date(now),
  };
  let computer: ComputerRow | undefined;
  if (mine) {
    // One live session per computer: the previous ones end.
    await db.batch([
      db
        .update(directorySessions)
        .set({ revokedAt: new Date(now) })
        .where(and(eq(directorySessions.computerId, mine.id), isNull(directorySessions.revokedAt))),
      db.update(directoryComputers).set(values).where(eq(directoryComputers.id, mine.id)),
    ]);
    computer = await db.query.directoryComputers.findFirst({
      where: eq(directoryComputers.id, mine.id),
    });
  } else {
    [computer] = await db
      .insert(directoryComputers)
      .values({
        id: newId(),
        accountId: account.id,
        installHash,
        ...values,
        createdAt: new Date(now),
      })
      .returning();
  }
  if (!computer) throw new Error("directory computer write returned nothing");
  const issued = await issueSession(
    db,
    { accountId: account.id, kind: "computer", computerId: computer.id },
    now,
  );
  await release(db, RULE_EXCHANGE, ip);
  return c.json(
    DesktopSession.parse({
      token: issued.token,
      expiresAt: issued.expiresAt.toISOString(),
      account: toAccount(account),
      computer: toComputer(computer),
      ticketKeys: keys,
    }),
    201,
  );
});

// --- phone sign-in: an id_token of the iOS client (public) ----------------------------------------

directoryRoutes.post("/auth/google/id-token", async (c) => {
  const input = await parseJson(c, PhoneSignIn);
  if (!input.ok) return input.response;
  const now = Date.now();
  const db = createDb(c.env.DB);
  const { ip, retry } = await limited(c, RULE_ID_TOKEN, now);
  if (retry !== null) {
    return fail(c, 429, "rate_limited", "Çok fazla deneme. Biraz bekleyip yeniden deneyin.", {
      "Retry-After": String(retry),
    });
  }
  let identity: GoogleIdentity;
  try {
    identity = await verifyGoogleIdToken(input.data.idToken, {
      audience: iosClientId(c.env),
      maxAgeMs: GOOGLE_ID_TOKEN_MAX_AGE_MS,
      now,
    });
  } catch (error) {
    if (error instanceof IdTokenError && error.problem === "keys_unavailable") {
      return fail(
        c,
        503,
        "internal_error",
        "Google'a şu an ulaşılamıyor. Biraz sonra yeniden deneyin.",
      );
    }
    console.warn(
      "directory: phone id_token refused",
      error instanceof Error ? error.message : error,
    );
    return fail(c, 401, "unauthorized", "Google girişi doğrulanamadı. Yeniden deneyin.");
  }
  if (!emailAllowed(c.env, identity.email)) {
    return fail(
      c,
      403,
      "forbidden",
      "Bu Google hesabı Studio'yu kullanamaz. Sahibinden hesabının eklenmesini iste.",
    );
  }
  const account = await upsertAccount(db, identity, new Date(now));
  const issued = await issueSession(
    db,
    { accountId: account.id, kind: "phone", deviceName: input.data.deviceName },
    now,
  );
  await release(db, RULE_ID_TOKEN, ip);
  return c.json(
    DirectorySession.parse({
      token: issued.token,
      expiresAt: issued.expiresAt.toISOString(),
      account: toAccount(account),
    }),
    201,
  );
});

// --- directory session routes -----------------------------------------------------------------------

directoryRoutes.get("/directory/me", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  return c.json(toAccount(s.account), 200);
});

directoryRoutes.post("/directory/sign-out", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  const db = createDb(c.env.DB);
  await db
    .update(directorySessions)
    .set({ revokedAt: new Date() })
    .where(eq(directorySessions.id, s.row.id));
  // A computer that signs out leaves the directory (its phones can no longer find it).
  if (s.row.kind === "computer" && s.row.computerId) {
    const row = await db.query.directoryComputers.findFirst({
      where: and(
        eq(directoryComputers.id, s.row.computerId),
        eq(directoryComputers.accountId, s.account.id),
      ),
    });
    if (row) await removeComputer(c.env, db, row);
  }
  return c.json({ ok: true }, 200);
});

directoryRoutes.get("/directory/computers", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  const rows = await createDb(c.env.DB)
    .select()
    .from(directoryComputers)
    .where(eq(directoryComputers.accountId, s.account.id))
    .orderBy(desc(directoryComputers.lastSeenAt), desc(directoryComputers.createdAt));
  return c.json(DirectoryComputerList.parse({ items: rows.map(toComputer) }), 200);
});

// `self` before `{id}`.
directoryRoutes.put("/directory/computers/self", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  const computer = await ownComputer(c, s);
  if (computer instanceof Response) return computer;
  const input = await parseJson(c, ComputerInput);
  if (!input.ok) return input.response;
  const db = createDb(c.env.DB);
  const [row] = await db
    .update(directoryComputers)
    .set({
      name: input.data.name,
      platform: input.data.platform,
      macId: input.data.macId,
      routes: input.data.routes as Record<string, unknown>,
      lastSeenAt: new Date(),
    })
    .where(
      and(eq(directoryComputers.id, computer.id), eq(directoryComputers.accountId, s.account.id)),
    )
    .returning();
  if (!row) return fail(c, 404, "not_found", "Bu bilgisayar dizinde yok.");
  const keys = await publicTicketKeys(c.env);
  if (keys.length === 0) {
    return fail(c, 503, "internal_error", "Sunucunun eşleşme anahtarı tanımlı değil.");
  }
  return c.json(ComputerHeartbeat.parse({ computer: toComputer(row), ticketKeys: keys }), 200);
});

directoryRoutes.post("/directory/computers/self/tunnel", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  const computer = await ownComputer(c, s);
  if (computer instanceof Response) return computer;
  const config = tunnelConfig(c.env);
  if (!config) {
    return fail(
      c,
      409,
      "conflict",
      "Otomatik tünel bu sunucuda kapalı. Uzaktan erişimi Ayarlar → Gelişmiş'ten elle kurabilirsin.",
    );
  }
  const result = await ensureTunnel(createDb(c.env.DB), config, computer);
  if ("problem" in result) return fail(c, result.status, result.problem, result.message);
  return c.json(ComputerTunnel.parse(result), 200);
});

directoryRoutes.delete("/directory/computers/:id", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  const db = createDb(c.env.DB);
  const row = await db.query.directoryComputers.findFirst({
    where: and(
      eq(directoryComputers.id, c.req.param("id")),
      eq(directoryComputers.accountId, s.account.id),
    ),
  });
  // Another account's computer looks exactly like a missing one.
  if (!row) return fail(c, 404, "not_found", "Bu bilgisayar bulunamadı.");
  await removeComputer(c.env, db, row);
  return c.body(null, 204);
});

directoryRoutes.post("/directory/computers/:id/pair-ticket", async (c) => {
  const s = await session(c);
  if (s instanceof Response) return s;
  if (s.row.kind !== "phone") {
    return fail(c, 403, "forbidden", "Eşleşme biletini yalnızca telefonun oturumu alabilir.");
  }
  const input = await parseJson(c, PairTicketRequest);
  if (!input.ok) return input.response;
  const row = await createDb(c.env.DB).query.directoryComputers.findFirst({
    where: and(
      eq(directoryComputers.id, c.req.param("id")),
      eq(directoryComputers.accountId, s.account.id),
    ),
  });
  if (!row) return fail(c, 404, "not_found", "Bu bilgisayar bulunamadı.");
  const issued = await issueTicket(c.env, {
    computerId: row.id,
    accountId: s.account.id,
    deviceName: input.data.deviceName,
  });
  if (!issued) {
    return fail(
      c,
      503,
      "internal_error",
      "Sunucunun eşleşme anahtarı (DIRECTORY_TICKET_KEY) tanımlı değil.",
    );
  }
  return c.json(
    PairTicketIssued.parse({
      ticket: issued.ticket,
      expiresAt: issued.expiresAt.toISOString(),
      computer: toComputer(row),
    }),
    201,
  );
});

// --- managed tunnels ----------------------------------------------------------------------------------

type TunnelResult =
  | { hostname: string; url: string; token: string }
  | { problem: ErrorCode; status: 409 | 500; message: string };

/**
 * The computer's tunnel, made on the first ask (lib/directory/tunnels.ts). One attempt at a time
 * per computer: the slug is claimed with a conditional update first; a failed attempt removes
 * what it made and frees the slug again.
 */
export async function ensureTunnel(
  db: Db,
  config: TunnelConfig,
  computer: ComputerRow,
  api: CloudflareTunnels = new CloudflareTunnels(config),
): Promise<TunnelResult> {
  if (computer.tunnelId && computer.tunnelHostname) {
    try {
      const token = await api.tunnelToken(computer.tunnelId);
      return {
        hostname: computer.tunnelHostname,
        url: `https://${computer.tunnelHostname}`,
        token,
      };
    } catch (error) {
      console.warn(`directory: tunnel token of computer ${computer.id} failed`, error);
      return {
        problem: "internal_error",
        status: 500,
        message: "Tünel anahtarı alınamadı. Biraz sonra yeniden dene.",
      };
    }
  }
  if (computer.tunnelSlug) {
    return {
      problem: "conflict",
      status: 409,
      message: "Tünel hazırlanıyor. Biraz sonra yeniden dene.",
    };
  }
  const [used] = await db
    .select({ n: count() })
    .from(directoryComputers)
    .where(and(isNotNull(directoryComputers.tunnelSlug), ne(directoryComputers.id, computer.id)));
  if ((used?.n ?? 0) >= config.maxTunnels) {
    return {
      problem: "conflict",
      status: 409,
      message: "Otomatik tünel sınırına ulaşıldı. Sahibinden yer açmasını iste.",
    };
  }
  const slug = newTunnelSlug();
  const [claimed] = await db
    .update(directoryComputers)
    .set({ tunnelSlug: slug })
    .where(and(eq(directoryComputers.id, computer.id), isNull(directoryComputers.tunnelSlug)))
    .returning({ id: directoryComputers.id });
  if (!claimed) {
    return {
      problem: "conflict",
      status: 409,
      message: "Tünel hazırlanıyor. Biraz sonra yeniden dene.",
    };
  }
  const hostname = tunnelHostname(config, slug);
  let tunnelId: string | null = null;
  let dnsId: string | null = null;
  try {
    tunnelId = (await api.createTunnel(`studio-${slug}`)).id;
    dnsId = (await api.createDns(hostname, tunnelId, `Studio computer ${computer.id}`)).id;
    await db
      .update(directoryComputers)
      .set({ tunnelId, tunnelHostname: hostname, tunnelDnsRecordId: dnsId })
      .where(eq(directoryComputers.id, computer.id));
    const token = await api.tunnelToken(tunnelId);
    return { hostname, url: `https://${hostname}`, token };
  } catch (error) {
    console.warn(`directory: tunnel for computer ${computer.id} failed`, error);
    // Undo what was made (best effort) and free the slug, unless the tunnel is complete and only
    // its token failed (then the next ask fetches the token again).
    const complete = tunnelId !== null && dnsId !== null;
    if (!complete) {
      try {
        if (dnsId) await api.deleteDns(dnsId);
        if (tunnelId) await api.deleteTunnel(tunnelId);
      } catch (cleanup) {
        console.warn(`directory: cleanup of tunnel ${tunnelId} failed`, cleanup);
      }
      await db
        .update(directoryComputers)
        .set({ tunnelSlug: null, tunnelId: null, tunnelHostname: null, tunnelDnsRecordId: null })
        .where(eq(directoryComputers.id, computer.id));
    }
    return {
      problem: "internal_error",
      status: 500,
      message: "Tünel açılamadı. Biraz sonra yeniden dene.",
    };
  }
}
