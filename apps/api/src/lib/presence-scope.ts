import type { WorkerPresence } from "@studio/contract";

/**
 * Presence as an Admin sees it (the job / conversation streams and `GET /api/workers/presence`,
 * lib/admin-scope.ts): whether a worker is online and can take chat turns, and which AI models
 * are ready — nothing about the owner's infrastructure.
 *
 * - workers: anonymous (`worker-1`, `worker-2` …), only what the apps need to say "the agent can
 *   answer" (capabilities, features, draining, concurrency, times); no worker id / name, version
 *   or preference;
 * - no running jobs (they may be other brands') and no queue length;
 * - Claude / Gemini / other providers: their readiness only (the model menu greys out what
 *   cannot answer); never the e-mail, plan, display name, sign-in link, CLI version, key source,
 *   detail text, limit state or the provider's account label;
 * - no subscription usage, no tools.
 */
export function scopedPresence(presence: WorkerPresence): WorkerPresence {
  const out: WorkerPresence = {
    online: presence.online,
    lastSeenAt: presence.lastSeenAt,
    workers: presence.workers.map((w, i) => ({
      workerId: `worker-${i + 1}`,
      capabilities: [...w.capabilities],
      concurrency: w.concurrency,
      connectedAt: w.connectedAt,
      lastSeenAt: w.lastSeenAt,
      draining: w.draining,
      ...(w.features ? { features: [...w.features] } : {}),
    })),
    currentJobs: [],
    queueLength: 0,
  };
  if (presence.claude) {
    out.claude = {
      status: presence.claude.status,
      email: null,
      plan: null,
      cliVersion: null,
      loginUrl: null,
      detail: null,
      checkedAt: presence.claude.checkedAt,
    };
  }
  if (presence.gemini) {
    out.gemini = {
      status: presence.gemini.status,
      mode: presence.gemini.mode,
      apiKeyConfigured: presence.gemini.apiKeyConfigured,
      cliVersion: null,
      defaultModel: presence.gemini.defaultModel,
      detail: null,
      checkedAt: presence.gemini.checkedAt,
    };
  }
  if (presence.providers) {
    out.providers = presence.providers.map((p) => ({
      provider: p.provider,
      state: p.state,
      account: null,
      cliVersion: null,
      defaultModel: p.defaultModel,
      models: [...p.models],
      loginUrl: null,
      tools: p.tools,
      detail: null,
      checkedAt: p.checkedAt,
    }));
  }
  return out;
}
