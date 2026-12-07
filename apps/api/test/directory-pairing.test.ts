import { exports } from "cloudflare:workers";
import type { DirectoryLink, DirectoryLinkResult, PairingResult } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { issueTicket } from "../src/lib/directory/tickets.ts";
import { otherTicketKey, TEST_PUBLIC_KEY, TEST_TICKET_KEY } from "./directory-fixtures.ts";
import { BASE, LOCAL } from "./helpers.ts";

/*
 * Pairing with a directory ticket on the computer itself (local mode, routes/devices.ts): the
 * desktop app links its API to a Google account (`PUT /api/pairing/directory`), a phone of the
 * same account brings a ticket the directory signed (`POST /api/pairing/ticket`). The tickets
 * here are signed with the test key, as the cloud would (lib/directory/tickets.ts).
 */

let lanCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.9.${Math.floor(lanCounter / 250)}.${(lanCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function call<T = unknown>(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, body: parsed as T, headers: res.headers };
}

const ACCOUNT = "acct-ayse";
const COMPUTER = "comp-ayse-mac";
const signer = { DIRECTORY_TICKET_KEY: TEST_TICKET_KEY };

const link = (overrides: Partial<DirectoryLink> = {}): DirectoryLink => ({
  computerId: COMPUTER,
  accountId: ACCOUNT,
  email: "ayse@studio.test",
  keys: [TEST_PUBLIC_KEY],
  ...overrides,
});

async function linkTo(body: DirectoryLink) {
  const res = await call<DirectoryLinkResult>("PUT", "/api/pairing/directory", LOCAL, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

async function ticketFor(
  input: { computerId?: string; accountId?: string; now?: number } = {},
  env: { DIRECTORY_TICKET_KEY: string } = signer,
): Promise<string> {
  const issued = await issueTicket(env, {
    computerId: input.computerId ?? COMPUTER,
    accountId: input.accountId ?? ACCOUNT,
    deviceName: "Ayşe'nin iPhone'u",
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (!issued) throw new Error("no ticket key");
  return issued.ticket;
}

const claim = (ticket: string, extra: Record<string, unknown> = {}) =>
  call<PairingResult>("POST", "/api/pairing/ticket", lan(), {
    ticket,
    deviceName: "Ayşe'nin iPhone'u",
    platform: "ios",
    ...extra,
  });

describe("directory ticket pairing (local mode)", () => {
  beforeEach(async () => {
    await call("DELETE", "/api/pairing/directory", LOCAL);
  });

  it("answers 404 for every cloud directory route on the computer", async () => {
    for (const path of ["/auth/google/start", "/directory/me", "/directory/computers"]) {
      const res = await call("GET", path, {});
      expect(res.status, path).toBe(404);
    }
  });

  it("only the computer itself links or unlinks", async () => {
    expect((await call("PUT", "/api/pairing/directory", lan(), link())).status).toBe(401);
    expect((await call("DELETE", "/api/pairing/directory", lan())).status).toBe(401);
  });

  it("refuses tickets while the computer is not signed in", async () => {
    const res = await claim(await ticketFor());
    expect(res.status).toBe(404);
  });

  it("pairs a phone of the same account with a valid ticket, once", async () => {
    await linkTo(link());
    const ticket = await ticketFor();
    const res = await claim(ticket);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.token).toMatch(/^sdt_/);
    expect(res.body.device.platform).toBe("ios");
    expect((await call("GET", "/api/brands", { ...lan(), ...bearer(res.body.token) })).status).toBe(
      200,
    );
    // Replaying the same ticket is refused.
    expect((await claim(ticket)).status).toBe(401);
  });

  it("refuses a ticket for another computer or another account", async () => {
    await linkTo(link());
    expect((await claim(await ticketFor({ computerId: "comp-someone-else" }))).status).toBe(401);
    expect((await claim(await ticketFor({ accountId: "acct-cousin" }))).status).toBe(401);
  });

  it("refuses an expired ticket and one signed by a foreign key", async () => {
    await linkTo(link());
    expect((await claim(await ticketFor({ now: Date.now() - 10 * 60_000 }))).status).toBe(401);
    const forged = await ticketFor({}, { DIRECTORY_TICKET_KEY: await otherTicketKey() });
    expect((await claim(forged)).status).toBe(401);
    expect((await claim("x".repeat(40))).status).toBe(401);
  });

  it("revokes the phones of the previous account when another account links", async () => {
    await linkTo(link());
    const paired = await claim(await ticketFor());
    expect(paired.status).toBe(201);
    const phone = { ...lan(), ...bearer(paired.body.token) };

    // Same account again (key refresh): nothing is revoked.
    expect((await linkTo(link())).revokedDevices).toBe(0);
    expect((await call("GET", "/api/brands", phone)).status).toBe(200);

    const changed = await linkTo(link({ accountId: "acct-cousin", email: "kuzen@family.test" }));
    expect(changed.revokedDevices).toBe(1);
    expect((await call("GET", "/api/brands", phone)).status).toBe(401);
    // The old account's tickets no longer fit.
    expect((await claim(await ticketFor())).status).toBe(401);
  });

  it("sign-out unlinks the computer and revokes the phones paired through Google", async () => {
    await linkTo(link());
    const paired = await claim(await ticketFor());
    const phone = { ...lan(), ...bearer(paired.body.token) };
    const out = await call<DirectoryLinkResult>("DELETE", "/api/pairing/directory", LOCAL);
    expect(out.status).toBe(200);
    expect(out.body.revokedDevices).toBe(1);
    expect((await call("GET", "/api/brands", phone)).status).toBe(401);
    expect((await claim(await ticketFor())).status).toBe(404);
    // Idempotent.
    expect(
      (await call<DirectoryLinkResult>("DELETE", "/api/pairing/directory", LOCAL)).body,
    ).toEqual({ ok: true, revokedDevices: 0 });
  });

  it("retires the phone's earlier device when it re-pairs with its old token", async () => {
    await linkTo(link());
    const first = await claim(await ticketFor());
    const second = await claim(await ticketFor(), { replacesToken: first.body.token });
    expect(second.status).toBe(201);
    expect(
      (await call("GET", "/api/brands", { ...lan(), ...bearer(first.body.token) })).status,
    ).toBe(401);
    expect(
      (await call("GET", "/api/brands", { ...lan(), ...bearer(second.body.token) })).status,
    ).toBe(200);
  });
});
