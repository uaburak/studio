/**
 * End-to-end check of Mac → cloud mirroring against two local API instances (never the live
 * cloud, never the Mac's real data):
 *
 *   cloud: wrangler dev -c wrangler.cloud.jsonc --port 8795 --persist-to <scratch>/cloud-state
 *   mac:   wrangler dev -c wrangler.jsonc       --port 8796 --persist-to <scratch>/local-state
 *
 * (secrets from test-only env files; see the report of Aşama 5). Then:
 *
 *   MIRROR_E2E_CLOUD=http://127.0.0.1:8795 MIRROR_E2E_MAC=http://127.0.0.1:8796 \
 *   MIRROR_E2E_BOOTSTRAP=… MIRROR_E2E_OWNER_SECRET=… MIRROR_E2E_WORKER_TOKEN=… \
 *   pnpm --filter @studio/worker exec tsx scripts/mirror-e2e.ts
 *
 * Steps: the cloud's first owner and a mirror token; on the Mac a brand, an account, an approved
 * post shared with the customers and scheduled a week ahead; mirroring switched on; one round of
 * the real loop; the post, its share and its schedule are in the cloud (held by the cloud's
 * publisher); the Mac's schedule loop is told the cloud publishes; the schedule is cancelled in the
 * cloud and the running loop (woken by the cloud's stream) cancels it on the Mac; the Mac's stale
 * copy does not bring it back.
 */
import { createStudioApi } from "../src/api.ts";
import { createLogger } from "../src/log.ts";
import { MirrorLoop } from "../src/mirror/loop.ts";

const CLOUD = process.env.MIRROR_E2E_CLOUD ?? "http://127.0.0.1:8795";
const MAC = process.env.MIRROR_E2E_MAC ?? "http://127.0.0.1:8796";
const BOOTSTRAP = need("MIRROR_E2E_BOOTSTRAP");
const OWNER_SECRET = need("MIRROR_E2E_OWNER_SECRET");
const WORKER_TOKEN = need("MIRROR_E2E_WORKER_TOKEN");

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  console.log(
    `${ok ? "✓" : "✗"} ${label}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`,
  );
  if (!ok) failures++;
}

async function http<T>(
  base: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: parsed as T };
}

const mac = (method: string, path: string, body?: unknown) =>
  http<Record<string, unknown>>(MAC, method, path, { "X-Studio-Owner": OWNER_SECRET }, body);

async function waitFor(label: string, probe: () => Promise<boolean>, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  check(label, false, "timed out");
  return false;
}

async function main() {
  // --- the cloud: first owner, a mirror token -----------------------------------------------------
  const email = `e2e-${Date.now()}@example.com`;
  const boot = await http<{ token: string }>(
    CLOUD,
    "POST",
    "/api/auth/bootstrap",
    {},
    {
      bootstrapToken: BOOTSTRAP,
      email,
      name: "E2E Sahip",
      password: "e2e-parola-12345",
      deviceName: "e2e",
      platform: "macos",
    },
  );
  let ownerToken = boot.body.token;
  if (boot.status !== 201 && boot.status !== 200) {
    console.log(`bootstrap: ${boot.status} ${JSON.stringify(boot.body)}`);
    throw new Error("the cloud's first owner could not be made (run against a fresh state)");
  }
  const owner = { Authorization: `Bearer ${ownerToken}` };
  const minted = await http<{ token: string }>(CLOUD, "POST", "/api/mirror-tokens", owner, {
    name: "E2E Mac",
  });
  check("cloud: mirror token minted", minted.status === 201, minted.body);
  const mirrorToken = minted.body.token;
  const scoped = await http(CLOUD, "GET", "/api/brands", {
    Authorization: `Bearer ${mirrorToken}`,
  });
  check(
    "cloud: the mirror token reaches nothing else (GET /api/brands → 403)",
    scoped.status === 403,
  );

  // --- the Mac: a shared and scheduled post ---------------------------------------------------------
  const brand = await mac("POST", "/api/brands", { name: "E2E Marka", slug: `e2e-${Date.now()}` });
  const brandId = String(brand.body.id);
  const account = await mac("POST", "/api/social-accounts", {
    brandId,
    platform: "instagram",
    handle: "@e2e",
    externalId: `1784${Date.now()}`,
  });
  const accountId = String(account.body.id);
  await mac("PUT", `/api/social-accounts/${accountId}/token`, {
    accessToken: `EAAe2e${"x".repeat(40)}`,
  });
  const content = await mac("POST", "/api/contents", {
    brandId,
    type: "post",
    title: "E2E post",
    targetPlatforms: ["instagram"],
    caption: "Aynalama denemesi",
  });
  const contentId = String(content.body.id);
  const version = await mac("POST", `/api/contents/${contentId}/versions`, {
    origin: "generated",
    slides: [{ html: "<html><body>e2e</body></html>", width: 1080, height: 1350 }],
  });
  await mac("POST", `/api/contents/${contentId}/approve`, {
    hash: version.body.contentHash,
    acknowledgeChecks: true,
  });
  const share = await mac("POST", `/api/contents/${contentId}/client-share`, { mode: "approval" });
  check("mac: post shared with the customers", share.status === 200, share.body);
  // Mirroring on before scheduling: the cloud publishes Instagram from its own public media URLs,
  // so the Mac's preflight no longer asks for a separate cloud publisher.
  const on = await mac("PUT", "/api/publishing/mirror", { url: CLOUD, token: mirrorToken });
  check("mac: mirroring switched on", on.status === 200, on.body);
  const schedule = await mac("POST", "/api/schedules", {
    contentId,
    socialAccountId: accountId,
    scheduledAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  });
  check("mac: post scheduled a week ahead", schedule.status === 201, schedule.body);
  const scheduleId = String(schedule.body.id);

  const worker = createStudioApi({ baseUrl: MAC, workerToken: WORKER_TOKEN });
  const publishing = await worker.client.workerPublishing.config();
  check(
    "mac: the schedule loop is told the cloud publishes",
    publishing.apiPublishes === true,
    publishing,
  );

  const loop = new MirrorLoop({ api: worker, logger: createLogger("warn") });
  await loop.syncNow();

  const cloudSchedule = await http<Record<string, unknown>>(
    CLOUD,
    "GET",
    `/api/schedules/${scheduleId}`,
    owner,
  );
  check(
    "cloud: the schedule is there, held by the cloud's publisher",
    cloudSchedule.status === 200 && cloudSchedule.body.delivery === "cloud",
    cloudSchedule.body,
  );
  const cloudShare = await http<Record<string, unknown>>(
    CLOUD,
    "GET",
    `/api/contents/${contentId}/client-share`,
    owner,
  );
  check("cloud: the customer share is there", cloudShare.status === 200, cloudShare.body);

  // --- a cancel in the cloud reaches the Mac through the stream ------------------------------------
  loop.start();
  await waitFor("mac: the loop's stream is open", async () => loop.streaming);
  const cancel = await http(CLOUD, "POST", `/api/schedules/${scheduleId}/cancel`, owner);
  check("cloud: schedule cancelled from the cloud", cancel.status === 200, cancel.body);
  const arrived = await waitFor("mac: the cancel arrived", async () => {
    const row = await mac("GET", `/api/schedules/${scheduleId}`);
    return row.body.status === "cancelled";
  });
  if (arrived) check("mac: the cancel from the cloud arrived (stream nudge, no polling)", true);

  // The Mac's stale pending copy (a push of everything again) does not bring it back.
  await loop.syncNow();
  const after = await http<Record<string, unknown>>(
    CLOUD,
    "GET",
    `/api/schedules/${scheduleId}`,
    owner,
  );
  check(
    "cloud: the cancel stays (never comes back from the Mac)",
    after.body.status === "cancelled",
    after.body,
  );
  await loop.stop();

  ownerToken = "";
  console.log(failures === 0 ? "\nE2E OK" : `\nE2E: ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
