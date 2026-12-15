import { createRoute } from "@hono/zod-openapi";
import { DemoEchoPayload, HealthResponse } from "@studio/contract";
import { eq, sql } from "drizzle-orm";
import { createDb } from "./db/client.ts";
import { toJob } from "./db/mappers.ts";
import { jobs } from "./db/schema.ts";
import { runScopeGuard } from "./lib/admin-scope.ts";
import { nudgeOnSyncRequest } from "./lib/changes.ts";
import { clientRunGuard } from "./lib/client-chat.ts";
import { errorBody, handleError } from "./lib/errors.ts";
import { hostComponents } from "./lib/health.ts";
import { nudgeMirror } from "./lib/mirror/settings.ts";
import { studioMode } from "./lib/mode.ts";
import { meterRequests, requestMeter } from "./lib/request-meter.ts";
import { createRouter } from "./lib/router.ts";
import { accessControl, authenticate, isOwnerSession } from "./middleware/access.ts";
import { cloudCors } from "./middleware/cors.ts";
import { servePublishMedia } from "./publisher/serve.ts";
import { aiRoutes } from "./routes/ai.ts";
import { approvalRoutes } from "./routes/approvals.ts";
import { assetAnalysisRoutes } from "./routes/asset-analysis.ts";
import { assetRoutes } from "./routes/assets.ts";
import { auditLogRoutes } from "./routes/audit-log.ts";
import { authRoutes } from "./routes/auth.ts";
import { brandKitRoutes } from "./routes/brand-kits.ts";
import { brandProductRoutes } from "./routes/brand-products.ts";
import { brandProfileRoutes } from "./routes/brand-profiles.ts";
import { brandSkillRoutes } from "./routes/brand-skills.ts";
import { brandUserRoutes } from "./routes/brand-users.ts";
import { brandRoutes } from "./routes/brands.ts";
import { bulkRoutes } from "./routes/bulk.ts";
import { clientRoutes } from "./routes/client.ts";
import { clientChatRoutes } from "./routes/client-chat.ts";
import { clientShareRoutes } from "./routes/client-shares.ts";
import { commentRoutes } from "./routes/comments.ts";
import { contentCheckRoutes } from "./routes/content-checks.ts";
import { contentRoutes } from "./routes/contents.ts";
import { conversationRoutes } from "./routes/conversations.ts";
import { deviceRoutes, readRoutes } from "./routes/devices.ts";
import { directoryRoutes } from "./routes/directory.ts";
import { gridOrderRoutes } from "./routes/grid-order.ts";
import { hostSettingsRoutes } from "./routes/host-settings.ts";
import { hubRoutes } from "./routes/hub.ts";
import { insightRoutes } from "./routes/insights.ts";
import { instagramImportRoutes } from "./routes/instagram-import.ts";
import { createJob, hubStub, jobRoutes } from "./routes/jobs.ts";
import { mirrorRoutes } from "./routes/mirror.ts";
import { musicRoutes } from "./routes/music.ts";
import { oauthFlowRoutes } from "./routes/oauth-flows.ts";
import { planningRoutes } from "./routes/planning.ts";
import { agentRunRoutes, planRoutes } from "./routes/plans.ts";
import { publishDetailRoutes } from "./routes/publish-details.ts";
import { publishingRoutes } from "./routes/publishing.ts";
import { roleRoutes } from "./routes/roles.ts";
import { scheduleRoutes } from "./routes/schedules.ts";
import { seriesProfileRoutes } from "./routes/series-profile.ts";
import { socialAccountRoutes } from "./routes/social-accounts.ts";
import { templateRoutes } from "./routes/templates.ts";
import { toolRoutes } from "./routes/tools.ts";
import { userRoutes } from "./routes/users.ts";
import { workerEngagementRoutes } from "./routes/worker-engagement.ts";
import { workerMirrorRoutes } from "./routes/worker-mirror.ts";
import { workerRunRoutes } from "./routes/worker-runs.ts";
import { workerScheduleRoutes } from "./routes/worker-schedules.ts";
import { workerTokenRoutes } from "./routes/worker-tokens.ts";
import { API_VERSION } from "./version.ts";

const app = createRouter();

app.onError(handleError);
app.notFound((c) =>
  c.json(errorBody("not_found", `no route for ${c.req.method} ${c.req.path}`), 404),
);

// Request budget: every /api request counted by route pattern, in memory (lib/request-meter.ts).
app.use("/api/*", meterRequests);
// Cloud mode only: browser origins from STUDIO_WEB_ORIGINS (middleware/cors.ts). Local: no-op.
app.use("/api/*", cloudCors);
// Authentication seam: local Mac, worker token or paired device (middleware/access.ts).
app.use("/api/*", accessControl);
// The agent in a customer conversation reaches only its own run's turn API (lib/client-chat.ts).
app.use("/api/*", clientRunGuard);
// The agent of a run an admin started reaches only that brand (lib/admin-scope.ts).
app.use("/api/*", runScopeGuard);
// A write that asked the worker for a cloud sync tells it at once (lib/changes.ts).
app.use("/api/*", nudgeOnSyncRequest);
// Local mode with mirroring on: a write tells the worker's mirror loop at once (lib/mirror).
app.use("/api/*", nudgeMirror);

// --- GET /api/health --------------------------------------------------------

const healthRoute = createRoute({
  method: "get",
  path: "/api/health",
  tags: ["System"],
  summary: "Health check",
  responses: {
    200: {
      description: "Service is reachable.",
      content: { "application/json": { schema: HealthResponse } },
    },
  },
});

app.openapi(healthRoute, async (c) => {
  let db: "ok" | "error" = "ok";
  const database = createDb(c.env.DB);
  try {
    await database.run(sql`select 1`);
  } catch {
    db = "error";
  }
  // P9: every part of the host, only for the Mac itself, its worker and paired devices (the
  // route is public: an anonymous caller on the LAN gets the summary only).
  const principal = await authenticate(c).catch(() => null);
  // Account sessions (paket 1.1) get the summary only: the host's parts are the owner's business.
  // An `owner` session of the default tenant is the owner (paket 1.3) and sees them like a phone.
  const detail =
    principal && (principal.kind !== "user" || isOwnerSession(principal))
      ? await hostComponents({
          db: database,
          dbOk: db === "ok",
          env: c.env,
          presence: () => hubStub(c.env).presence(),
          routes: () => readRoutes(database),
        })
      : null;
  // `status` stays the API's own (reachable, database answers): phones decide on it. The
  // components say how the rest of the host is doing.
  const body = HealthResponse.parse({
    status: db === "ok" ? "ok" : "degraded",
    service: "studio-api",
    version: API_VERSION,
    time: new Date().toISOString(),
    checks: { db },
    ...(c.env.STUDIO_INSTANCE_ID ? { instance: c.env.STUDIO_INSTANCE_ID } : {}),
    mode: studioMode(c.env),
    ...(detail
      ? {
          components: detail.components,
          migrations: detail.migrations,
          requests: requestMeter.snapshot(),
        }
      : {}),
  });
  return c.json(body, 200);
});

// --- Core resources (F1-1) ------------------------------------------------------

app.route("/", brandRoutes);
app.route("/", brandProfileRoutes);
app.route("/", brandKitRoutes);
app.route("/", brandProductRoutes);
app.route("/", brandSkillRoutes);
// Before socialAccountRoutes: /api/social-accounts/oauth/* must not read as an account id.
app.route("/", oauthFlowRoutes); // /api/social-accounts/oauth/*, /api/oauth/*/callback (cloud mode)
app.route("/", socialAccountRoutes);
app.route("/", instagramImportRoutes); // /api/social-accounts/{id}/instagram-import, /api/worker/instagram-import/* (Faz I1)
app.route("/", assetRoutes);
app.route("/", assetAnalysisRoutes); // /api/assets/{id}/similar, backfill, /api/worker/assets/* (N12)
app.route("/", musicRoutes); // /api/music/*, /api/worker/music/* (Reels music library)
app.route("/", contentRoutes);
app.route("/", gridOrderRoutes); // /api/brands/{id}/grid* (the profile grid's manual order, 0180)
app.route("/", contentCheckRoutes); // /api/contents/{id}/checks, /api/brands/{id}/check-settings (roadmap 13)
app.route("/", jobRoutes);
app.route("/", bulkRoutes); // /api/contents/revise, /api/jobs/{id}/retry, /api/estimates/*, /api/maintenance/purge
app.route("/", templateRoutes); // /api/templates/*, /api/brands/{id}/templates, /api/contents/{id}/repurpose (N9, N10)
app.route("/", scheduleRoutes);
app.route("/", publishDetailRoutes); // /api/contents/{id}/publish-details, /api/brands/{id}/publish-locations (N13)
app.route("/", insightRoutes); // /api/contents/{id}/performance, /api/brands/{id}/performance|best-times (N15)
app.route("/", commentRoutes); // /api/comments/* (N16)
app.route("/", approvalRoutes); // /api/approvals/*, /api/worker/approvals (URETIM-RESIM Faz 0)
app.route("/", publishingRoutes); // /api/publishing/*, /api/publish-logs, /api/worker/publishing/* (P3)
app.route("/", aiRoutes); // /api/ai/*, /api/worker/ai/* (roadmap 7 + 11)
app.route("/", hostSettingsRoutes); // /api/host/settings* (the Mac app settings bridge, iOS Ayarlar)
app.route("/", hubRoutes); // /api/hub (worker WebSocket), /api/workers/presence
app.route("/", workerTokenRoutes); // /api/workers/tokens* (one revocable token per worker)
app.route("/", toolRoutes); // /api/tools/* (in-app tool installs on the Mac)

// --- Chat (A2): conversations, agent runs, plans, the worker's turn API -------------

app.route("/", conversationRoutes);
app.route("/", agentRunRoutes);
app.route("/", planRoutes);
app.route("/", planningRoutes); // /api/special-days*, /api/brands/{id}/planning-* (N5, N6)
app.route("/", seriesProfileRoutes); // /api/brands/{id}/series-* (Faz S)
app.route("/", workerRunRoutes); // /api/worker/* (worker token)
app.route("/", workerScheduleRoutes); // /api/worker/schedules/* (worker token)
app.route("/", workerEngagementRoutes); // /api/worker/engagement/*, /api/worker/comments/* (N15, N16)

// --- Mac → cloud mirroring (Aşama 4–5): cloud endpoints (mirror token) and the Mac's side --------

app.route("/", mirrorRoutes); // /api/mirror/* (cloud, mirror token), /api/mirror-tokens* (owner)
app.route("/", workerMirrorRoutes); // /api/publishing/mirror (Mac), /api/worker/mirror/* (worker)

// --- Devices (L1): pairing and paired-device management --------------------------

app.route("/", deviceRoutes);

// --- Accounts (paket 1.1): sign-in, invites, sessions, account management -------------------

app.route("/", authRoutes); // /api/auth/* (public sign-in and invites; account sessions)
app.route("/", userRoutes); // /api/users/* (owner)
app.route("/", roleRoutes); // /api/roles/* (owner)
app.route("/", brandUserRoutes); // /api/brands/{id}/users*, ai-spend, ai-cap (owner; Admin scoped)
app.route("/", auditLogRoutes); // /api/audit-log (owner; paket 1.3)

// --- The customer surface (Aşama 5): client sessions on an allow-list, brand-scoped ------------

app.route("/", clientRoutes); // /api/client/* (client sessions only; access.ts CLIENT_ROUTES)
app.route("/", clientChatRoutes); // /api/client/conversations* (customer conversations)
app.route("/", clientShareRoutes); // /api/contents/{id}/client-share|client-feedback, /api/client-feedback (owner)

// --- GET /api/openapi.json --------------------------------------------------

app.doc31("/api/openapi.json", {
  openapi: "3.1.0",
  info: { title: "Studio API", version: API_VERSION },
});

// --- /media/* — signed, short-lived media of the API's own publishes (cloud mode) -------------
// Outside /api on purpose: Meta downloads from here without a session (src/publisher/serve.ts).

app.on(["GET", "HEAD"], "/media/:scheduleId/:exp/:sig/:mediaId", servePublishMedia);

// --- /auth/google/*, /directory/* — the account directory (cloud mode only) ------------------
// Outside /api on purpose: Google sign-in and the computer list per Google account never meet the
// single-tenant principals of middleware/access.ts (routes/directory.ts). Local mode: 404.

app.route("/", directoryRoutes);

// --- /api/dev/* — local development helpers only ------------------------------
// Thin aliases over the real job path (D1 + Hub), kept for quick manual tests.
// Prefer POST /api/jobs and GET /api/jobs/{id}.

app.use("/api/dev/*", async (c, next) => {
  if (c.env.ENVIRONMENT !== "development") return c.notFound();
  await next();
});

app.post("/api/dev/jobs/demo", async (c) => {
  const parsed = DemoEchoPayload.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "body must be { text: string }" }, 400);
  const job = await createJob(c.env, { type: "demo.echo", payload: parsed.data });
  return c.json(job, 202);
});

app.get("/api/dev/jobs/:id", async (c) => {
  const row = await createDb(c.env.DB).query.jobs.findFirst({
    where: eq(jobs.id, c.req.param("id")),
  });
  return row ? c.json(toJob(row)) : c.json({ error: "not found" }, 404);
});

app.get("/api/dev/hub", async (c) => {
  const workers = await hubStub(c.env).connectedWorkers();
  return c.json({ connectedWorkers: workers });
});

export { app };
