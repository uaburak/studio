import { describe, expect, it } from "vitest";
import { emailAllowed } from "../src/lib/directory/google.ts";

describe("emailAllowed", () => {
  it("lets every verified Google account in with *", () => {
    expect(emailAllowed({ DIRECTORY_ALLOWED_EMAILS: "*" }, "anyone@gmail.com")).toBe(true);
  });

  it("fails closed when unset or empty", () => {
    expect(emailAllowed({}, "anyone@gmail.com")).toBe(false);
    expect(emailAllowed({ DIRECTORY_ALLOWED_EMAILS: " " }, "anyone@gmail.com")).toBe(false);
  });

  it("still honours exact addresses and *@domain", () => {
    const env = { DIRECTORY_ALLOWED_EMAILS: "a@x.com, *@family.test" };
    expect(emailAllowed(env, "A@x.com")).toBe(true);
    expect(emailAllowed(env, "kid@family.test")).toBe(true);
    expect(emailAllowed(env, "b@x.com")).toBe(false);
  });
});
