/**
 * State shared by the `schedule.publish` handler and the schedule poller (P3):
 * which schedule versions already reached the cloud publisher, and the cloud
 * publisher config read from the API (the Mac sets it in Ayarlar → Yayın).
 *
 * Keyed by the deps object, so each worker runtime (and each test) has its own.
 */

import {
  ApiError,
  DEFAULT_MAX_LATENESS_MINUTES,
  isAllowedCloudPublisherUrl,
} from "@studio/contract";
import type { AgentSettings } from "../agent.ts";
import type { StudioApi } from "../api.ts";

/** Maximum lateness when the API does not say (S6: 2 hours). */
export const DEFAULT_MAX_LATENESS_MS = DEFAULT_MAX_LATENESS_MINUTES * 60_000;

export interface CloudPublisherConfig {
  url: string;
  token: string;
}

interface SharedState {
  /** schedule id -> `${versionId}:${scheduledAt}:${contentHash}` last pushed. */
  pushed: Map<string, string>;
  /**
   * schedule (target) id -> `${status}:${attempts}:${permalink}` last written back from the
   * cloud. A (re)push clears it, so a retried order's next outcome is never mistaken for
   * the one already reported.
   */
  reported: Map<string, string>;
  /**
   * The cloud publisher (base URL) `pushed` and `reported` are about; null = not known yet (a
   * fresh start or a state file from before it was kept). Another URL resets both maps: the
   * new publisher holds none of those orders.
   */
  url: string | null;
  config: {
    value: CloudPublisherConfig | null;
    syncRequestedAt: string | null;
    maxLatenessMs: number;
    /** The cloud API publishes every schedule itself (cloud mode, direct publishing). */
    apiPublishes: boolean;
    at: number;
  } | null;
}

const shared = new WeakMap<object, SharedState>();

export function cloudState(deps: object): SharedState {
  let s = shared.get(deps);
  if (!s) {
    s = { pushed: new Map(), reported: new Map(), url: null, config: null };
    shared.set(deps, s);
  }
  return s;
}

/**
 * Point the shared maps at the cloud publisher `url`. When they were kept for another one, they
 * are cleared (every pending schedule is pushed again, every outcome read again) and true is
 * returned. An unknown previous URL is adopted as is.
 */
export function bindCloudUrl(deps: object, url: string): boolean {
  const state = cloudState(deps);
  const normalized = url.replace(/\/+$/, "");
  if (state.url === normalized) return false;
  const changed = state.url !== null;
  if (changed) {
    state.pushed.clear();
    state.reported.clear();
  }
  state.url = normalized;
  return changed;
}

export function pushKey(s: {
  versionId: string;
  scheduledAt: string;
  contentHash: string;
  /** N13: bumped when the post's publish details change; a new revision pushes again. */
  detailsRevision?: number | undefined;
}): string {
  const base = `${s.versionId}:${s.scheduledAt}:${s.contentHash}`;
  return s.detailsRevision ? `${base}:d${s.detailsRevision}` : base;
}

interface ConfigDeps {
  api: StudioApi;
  settings: Pick<AgentSettings, "parentEnv" | "cloudPublisherUrl" | "cloudPublisherToken">;
}

/** Cloud publisher from the worker's environment (`STUDIO_CLOUD_PUBLISHER_URL` / `_TOKEN`). */
export function envCloudPublisherConfig(deps: ConfigDeps): CloudPublisherConfig | null {
  const url = (
    deps.settings.parentEnv.STUDIO_CLOUD_PUBLISHER_URL ?? deps.settings.cloudPublisherUrl
  )?.trim();
  const token = (
    deps.settings.parentEnv.STUDIO_CLOUD_PUBLISHER_TOKEN ?? deps.settings.cloudPublisherToken
  )?.trim();
  if (!url || !token || !isAllowedCloudPublisherUrl(url)) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

export interface ResolvedPublishingConfig {
  cloud: CloudPublisherConfig | null;
  syncRequestedAt: string | null;
  maxLatenessMs: number;
  /**
   * Set when the publishing path is unknown (the API says the cloud publisher is set but
   * unreadable, or the API could not be asked yet): publish nothing this round. Falling back
   * to local publishing would publish what the cloud publisher also holds.
   */
  unavailable: string | null;
  /**
   * The cloud API publishes every schedule itself (`WorkerPublishingConfig.apiPublishes`): this
   * worker publishes, pushes, syncs and cancels nothing, whatever its own environment says.
   */
  apiPublishes: boolean;
}

/**
 * The effective cloud publisher: what the Mac saved through the API vault wins, falling back to
 * the environment when the vault has none. Cached for `maxAgeMs`; `cloud: null` = publish locally.
 */
export async function resolveCloudPublisherConfig(
  deps: ConfigDeps,
  opts: { maxAgeMs?: number; signal?: AbortSignal; now?: number } = {},
): Promise<ResolvedPublishingConfig> {
  const fromEnv = envCloudPublisherConfig(deps);
  const state = cloudState(deps);
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 5_000;
  if (state.config && now - state.config.at < maxAge) {
    return {
      cloud: state.config.apiPublishes ? null : (state.config.value ?? fromEnv),
      syncRequestedAt: state.config.syncRequestedAt,
      maxLatenessMs: state.config.maxLatenessMs,
      unavailable: null,
      apiPublishes: state.config.apiPublishes,
    };
  }
  try {
    const remote = await deps.api.client.workerPublishing.config(
      opts.signal ? { signal: opts.signal } : undefined,
    );
    const value = remote.cloud
      ? { url: remote.cloud.url.replace(/\/+$/, ""), token: remote.cloud.token }
      : null;
    const maxLatenessMs = remote.maxLatenessMs ?? DEFAULT_MAX_LATENESS_MS;
    const apiPublishes = remote.apiPublishes === true;
    state.config = {
      value,
      syncRequestedAt: remote.syncRequestedAt,
      maxLatenessMs,
      apiPublishes,
      at: now,
    };
    return {
      // The API publishes: no cloud publisher here, not even one from the environment.
      cloud: apiPublishes ? null : (value ?? fromEnv),
      syncRequestedAt: remote.syncRequestedAt,
      maxLatenessMs,
      unavailable: null,
      apiPublishes,
    };
  } catch (error) {
    // The cloud publisher is set in the vault but its token cannot be read: never override or publish locally.
    if (error instanceof ApiError && error.status === 409) {
      state.config = null;
      return {
        cloud: null,
        syncRequestedAt: null,
        maxLatenessMs: DEFAULT_MAX_LATENESS_MS,
        unavailable: error.message.replace(/^\/api\/[^:]*:\s*/, ""),
        apiPublishes: false,
      };
    }
    // Not reachable right now: keep the last known vault value (or env fallback); without either, wait.
    if (state.config) {
      return {
        cloud: state.config.apiPublishes ? null : (state.config.value ?? fromEnv),
        syncRequestedAt: state.config.syncRequestedAt,
        maxLatenessMs: state.config.maxLatenessMs,
        unavailable: null,
        apiPublishes: state.config.apiPublishes,
      };
    }
    if (fromEnv) {
      return {
        cloud: fromEnv,
        syncRequestedAt: null,
        maxLatenessMs: DEFAULT_MAX_LATENESS_MS,
        unavailable: null,
        apiPublishes: false,
      };
    }
    return {
      cloud: null,
      syncRequestedAt: null,
      maxLatenessMs: DEFAULT_MAX_LATENESS_MS,
      unavailable: "Yayın ayarları okunamadı; bu tur yayın yapılmadı.",
      apiPublishes: false,
    };
  }
}
