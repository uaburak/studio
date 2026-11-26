import { describe, expect, it } from "vitest";
import {
  AUTH_REAUTH_WINDOW_MS,
  BootstrapRequest,
  decodeMessage,
  ERROR_STATUS,
  HealthResponse,
  WORKER_TOKEN_RE,
  WorkerTokenIssued,
} from "../src/index.ts";

/* Contract pieces of the cloud preparation: all additive, older peers keep working. */

describe("hello.preference", () => {
  const hello = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      workerId: "mac",
      capabilities: ["demo.echo"],
      ...extra,
    });

  it("is optional and an integer in range", () => {
    expect(decodeMessage(hello()).ok).toBe(true);
    const preferred = decodeMessage(hello({ preference: 100 }));
    expect(preferred.ok && preferred.message.type === "hello" && preferred.message.preference).toBe(
      100,
    );
    expect(decodeMessage(hello({ preference: -5 })).ok).toBe(true);
    expect(decodeMessage(hello({ preference: 1.5 })).ok).toBe(false);
    expect(decodeMessage(hello({ preference: 5000 })).ok).toBe(false);
  });
});

describe("cloud auth contract", () => {
  it("has a distinct step-up error code on 403 and a 10 minute window", () => {
    expect(ERROR_STATUS.reauth_required).toBe(403);
    expect(AUTH_REAUTH_WINDOW_MS).toBe(600_000);
  });

  it("shapes worker tokens as swt_ + 43 base64url characters", () => {
    const token = `swt_${"a".repeat(42)}-`;
    expect(WORKER_TOKEN_RE.test(token)).toBe(true);
    expect(WORKER_TOKEN_RE.test("swt_short")).toBe(false);
    expect(WORKER_TOKEN_RE.test(`sdt_${"a".repeat(43)}`)).toBe(false);
    expect(
      WorkerTokenIssued.safeParse({
        worker: {
          id: "w1",
          name: "Mac",
          createdBy: null,
          createdAt: "2026-11-26T10:00:00.000Z",
          lastSeenAt: null,
          revokedAt: null,
          connected: false,
        },
        token,
      }).success,
    ).toBe(true);
  });

  it("validates the bootstrap request like an invite acceptance", () => {
    const ok = BootstrapRequest.safeParse({
      bootstrapToken: "t",
      email: " Sahip@Example.com ",
      name: "Burak",
      password: "dogru-parola-123",
      deviceName: "Kurulum",
    });
    expect(ok.success && ok.data.email).toBe("sahip@example.com");
    expect(ok.success && ok.data.platform).toBe("other");
    expect(
      BootstrapRequest.safeParse({
        bootstrapToken: "t",
        email: "x@example.com",
        name: "X",
        password: "kisa",
        deviceName: "K",
      }).success,
    ).toBe(false);
  });

  it("keeps health responses without a mode valid (older APIs)", () => {
    const base = {
      status: "ok",
      service: "studio-api",
      version: "1",
      time: "2026-11-26T10:00:00.000Z",
      checks: { db: "ok" },
    };
    expect(HealthResponse.safeParse(base).success).toBe(true);
    expect(HealthResponse.parse({ ...base, mode: "cloud" }).mode).toBe("cloud");
    expect(HealthResponse.safeParse({ ...base, mode: "mars" }).success).toBe(false);
  });
});
