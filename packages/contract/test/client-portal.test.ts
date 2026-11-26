import { describe, expect, it } from "vitest";
import {
  AccountDeleteRequest,
  AUDIT_ACTIONS,
  ClientApprove,
  ClientCalendarQuery,
  ClientContent,
  ClientContentListQuery,
  ClientFeedbackCreate,
  ClientShareCreate,
  ClientUploadFields,
  UserListQuery,
} from "../src/index.ts";

/* The customer surface's shapes (Aşama 5): small, strict, and without owner-only fields. */

const HASH = "a".repeat(64);

describe("client portal contract", () => {
  it("pins a note with all of slideIndex, x and y or none", () => {
    expect(ClientFeedbackCreate.safeParse({ body: "Logo büyüsün" }).success).toBe(true);
    expect(
      ClientFeedbackCreate.safeParse({ body: "Burası", slideIndex: 0, x: 0.2, y: 0.9 }).success,
    ).toBe(true);
    expect(ClientFeedbackCreate.safeParse({ body: "Slayt 2", slideIndex: 1 }).success).toBe(true);
    expect(ClientFeedbackCreate.safeParse({ body: "x", x: 0.2, y: 0.9 }).success).toBe(false);
    expect(ClientFeedbackCreate.safeParse({ body: "x", slideIndex: 0, x: 0.2 }).success).toBe(
      false,
    );
    expect(ClientFeedbackCreate.safeParse({ body: "x", slideIndex: 0, x: 1.2, y: 0 }).success).toBe(
      false,
    );
    expect(ClientFeedbackCreate.safeParse({ body: "   " }).success).toBe(false);
    expect(ClientFeedbackCreate.safeParse({ body: "x".repeat(2001) }).success).toBe(false);
    // Strict: an unknown field (e.g. trying to pass a brand) is refused.
    expect(ClientFeedbackCreate.safeParse({ body: "x", brandId: "b" }).success).toBe(false);
  });

  it("approves by hash only", () => {
    expect(ClientApprove.safeParse({ contentHash: HASH }).success).toBe(true);
    expect(ClientApprove.safeParse({ contentHash: "nope" }).success).toBe(false);
    expect(ClientApprove.safeParse({ contentHash: HASH, state: "approved" }).success).toBe(false);
  });

  it("has defaults for sharing, uploads, lists and the calendar", () => {
    expect(ClientShareCreate.parse({})).toEqual({ mode: "approval" });
    expect(ClientShareCreate.safeParse({ mode: "publish" }).success).toBe(false);
    expect(ClientUploadFields.parse({ brandId: "b" })).toEqual({ brandId: "b", note: "" });
    expect(ClientContentListQuery.parse({})).toMatchObject({ limit: 20 });
    expect(ClientContentListQuery.safeParse({ state: "draft" }).success).toBe(false);
    expect(ClientCalendarQuery.safeParse({ from: "yesterday" }).success).toBe(false);
    expect(UserListQuery.parse({ role: "client" })).toEqual({ role: "client" });
  });

  it("carries no owner-only fields on a post", () => {
    const keys = Object.keys(ClientContent.shape);
    for (const internal of ["brief", "approval", "currentVersion", "publishDetails", "deletedAt"]) {
      expect(keys).not.toContain(internal);
    }
  });

  it("deletes an account with a password, and audits the customer actions", () => {
    expect(AccountDeleteRequest.safeParse({ password: "x" }).success).toBe(true);
    expect(AccountDeleteRequest.safeParse({}).success).toBe(false);
    for (const action of [
      "client.share",
      "client.approve",
      "client.request_changes",
      "client.comment",
      "client.upload",
      "user.self_delete",
      "user.invite_accept",
    ]) {
      expect(AUDIT_ACTIONS).toContain(action);
    }
  });
});
