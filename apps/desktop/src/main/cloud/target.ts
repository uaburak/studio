// Where the main process's own API calls go: this Mac's API (127.0.0.1 with the owner secret,
// local mode, unchanged) or the cloud API (its origin with the owner's session as a bearer,
// cloud mode). The callers that existed before take the local shape as they always did.

export interface LocalApiTarget {
  port: number;
  ownerSecret: string;
}

export interface CloudApiTarget {
  /** `https://studio.example.com` */
  cloud: string;
  /** The owner's `sus_` session. */
  token: string;
}

export type ApiTarget = LocalApiTarget | CloudApiTarget;

export const OWNER_HEADER = "X-Studio-Owner";

export function isCloudTarget(target: ApiTarget): target is CloudApiTarget {
  return "cloud" in target;
}

export function apiHttpUrl(target: ApiTarget, path: string): string {
  return isCloudTarget(target)
    ? `${target.cloud}${path}`
    : `http://127.0.0.1:${target.port}${path}`;
}

export function apiWsUrl(target: ApiTarget, path: string): string {
  return isCloudTarget(target)
    ? `${target.cloud.replace(/^http/i, "ws")}${path}`
    : `ws://127.0.0.1:${target.port}${path}`;
}

export function apiAuthHeaders(target: ApiTarget): Record<string, string> {
  return isCloudTarget(target)
    ? { Authorization: `Bearer ${target.token}` }
    : { [OWNER_HEADER]: target.ownerSecret };
}

/** Same key: same place and credential (a stream reconnects only when this changes). */
export function targetKey(target: ApiTarget): string {
  return isCloudTarget(target) ? `${target.cloud} …${target.token.slice(-6)}` : `${target.port}`;
}
