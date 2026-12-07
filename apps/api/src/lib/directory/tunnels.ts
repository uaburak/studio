import { base64UrlEncode } from "./jose.ts";

/*
 * MANAGED TUNNELS (account directory, cloud mode). A computer of an account other than the
 * owner's has no Cloudflare tunnel of its own; when it asks (`POST /directory/computers/self/
 * tunnel`), the directory makes one in the owner's Cloudflare account with the API token
 * `CLOUDFLARE_API_TOKEN` (a Worker secret):
 *
 *   1. POST   /accounts/{account}/cfd_tunnel                 name "studio-<slug>", config_src
 *             "local" (the computer's `cloudflared tunnel run --url http://127.0.0.1:<port>` says
 *             where to send traffic, so the gateway's port may change without touching Cloudflare)
 *   2. POST   /zones/{zone}/dns_records                      CNAME studio-<slug>.<zone> →
 *             <tunnel id>.cfargotunnel.com, proxied
 *   3. GET    /accounts/{account}/cfd_tunnel/{id}/token     the run token, handed to the computer
 *             (never stored by the directory; asked again when the computer asks again)
 *
 * The host name is ONE label under the zone (`studio-<slug>.burakkoc.net`), not
 * `<slug>.studio.burakkoc.net`: Cloudflare's free Universal SSL certificate covers `*.zone` only,
 * a second-level name would need Advanced Certificate Manager.
 *
 * Removing a computer (sign-out, `DELETE /directory/computers/{id}`) deletes its DNS record and
 * tunnel (connections first). Every call is mocked in the tests; nothing here runs without the
 * token, the account id and the zone id (`tunnelConfig` returns null and the route says so).
 *
 * Token permissions: Account › Cloudflare Tunnel › Edit, Zone › DNS › Edit (that zone only).
 */

export interface TunnelEnv {
  CLOUDFLARE_API_TOKEN?: string | undefined;
  CLOUDFLARE_ACCOUNT_ID?: string | undefined;
  CLOUDFLARE_ZONE_ID?: string | undefined;
  /** The zone's name (`burakkoc.net`): host names are `studio-<slug>.<zone>`. */
  DIRECTORY_TUNNEL_ZONE?: string | undefined;
  /** Managed tunnels allowed in all (default 10). */
  DIRECTORY_MAX_TUNNELS?: string | undefined;
  /** Tests only: the API origin (default https://api.cloudflare.com). */
  CLOUDFLARE_API_BASE_URL?: string | undefined;
}

export interface TunnelConfig {
  token: string;
  accountId: string;
  zoneId: string;
  zoneName: string;
  maxTunnels: number;
  base: string;
}

export function tunnelConfig(env: TunnelEnv): TunnelConfig | null {
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const zoneId = env.CLOUDFLARE_ZONE_ID?.trim();
  const zoneName = env.DIRECTORY_TUNNEL_ZONE?.trim().toLowerCase().replace(/\.$/, "");
  if (!token || !accountId || !zoneId || !zoneName) return null;
  const max = Number.parseInt(env.DIRECTORY_MAX_TUNNELS ?? "", 10);
  return {
    token,
    accountId,
    zoneId,
    zoneName,
    maxTunnels: Number.isFinite(max) && max >= 0 ? max : 10,
    base: (env.CLOUDFLARE_API_BASE_URL?.trim() || "https://api.cloudflare.com").replace(/\/$/, ""),
  };
}

/** 10 random lowercase letters and digits (a DNS label part). */
export function newTunnelSlug(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let out = "";
  for (const b of bytes) out += alphabet[b % 36];
  return out;
}

export function tunnelHostname(config: TunnelConfig, slug: string): string {
  return `studio-${slug}.${config.zoneName}`;
}

export class CloudflareApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CloudflareApiError";
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class CloudflareTunnels {
  constructor(
    private readonly config: TunnelConfig,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.config.base}/client/v4${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.config.token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: T;
      errors?: { message?: string }[];
    } | null;
    if (!res.ok || parsed?.success !== true) {
      const detail = parsed?.errors
        ?.map((e) => e.message)
        .filter(Boolean)
        .join("; ");
      throw new CloudflareApiError(
        res.status,
        `cloudflare ${method} ${path}: ${res.status}${detail ? ` ${detail}` : ""}`,
      );
    }
    return parsed.result as T;
  }

  async createTunnel(name: string): Promise<{ id: string }> {
    const secret = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)))
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const padded = secret + "=".repeat((4 - (secret.length % 4)) % 4);
    const result = await this.call<{ id?: string }>(
      "POST",
      `/accounts/${this.config.accountId}/cfd_tunnel`,
      { name, config_src: "local", tunnel_secret: padded },
    );
    if (typeof result?.id !== "string") throw new CloudflareApiError(502, "tunnel id missing");
    return { id: result.id };
  }

  async tunnelToken(tunnelId: string): Promise<string> {
    const result = await this.call<unknown>(
      "GET",
      `/accounts/${this.config.accountId}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
    );
    if (typeof result !== "string" || result.length === 0) {
      throw new CloudflareApiError(502, "tunnel token missing");
    }
    return result;
  }

  async createDns(hostname: string, tunnelId: string, comment: string): Promise<{ id: string }> {
    const result = await this.call<{ id?: string }>(
      "POST",
      `/zones/${this.config.zoneId}/dns_records`,
      {
        type: "CNAME",
        name: hostname,
        content: `${tunnelId}.cfargotunnel.com`,
        proxied: true,
        ttl: 1,
        comment: comment.slice(0, 100),
      },
    );
    if (typeof result?.id !== "string") throw new CloudflareApiError(502, "dns record id missing");
    return { id: result.id };
  }

  /** Deletes a DNS record; an already missing one counts as deleted. */
  async deleteDns(recordId: string): Promise<void> {
    await this.ignoreMissing(() =>
      this.call(
        "DELETE",
        `/zones/${this.config.zoneId}/dns_records/${encodeURIComponent(recordId)}`,
      ),
    );
  }

  /** Drops the tunnel's connections, then the tunnel; an already missing one counts as deleted. */
  async deleteTunnel(tunnelId: string): Promise<void> {
    const path = `/accounts/${this.config.accountId}/cfd_tunnel/${encodeURIComponent(tunnelId)}`;
    await this.ignoreMissing(() => this.call("DELETE", `${path}/connections`));
    await this.ignoreMissing(() => this.call("DELETE", path));
  }

  private async ignoreMissing(run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) return;
      throw error;
    }
  }
}
