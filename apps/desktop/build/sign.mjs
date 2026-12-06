/**
 * electron-builder's `mac.sign` for a Developer ID build (electron-builder.config.cjs with
 * STUDIO_SIGN=developer-id; scripts/release.mjs sets it): electron-builder's own signing
 * (@electron/osx-sign, hardened runtime, build/entitlements.mac.plist) with one change — codesign
 * gets the certificate's SHA-1, not its name. electron-builder hands codesign the name
 * ("Developer ID Application: Bilal koç (Q6GDNC3V8B)"), and codesign cannot match a name with a
 * non-ASCII letter ("no identity found"). The hash is looked up by team, so a renewed certificate
 * needs no change here. Same as Wecra's build/sign.mjs.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

export const TEAM_ID = "Q6GDNC3V8B";

/** The SHA-1 of the keychain's "Developer ID Application: … (Q6GDNC3V8B)" identity. */
export function developerIdHash(output) {
  const out =
    output ??
    execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
    });
  const line = out
    .split("\n")
    .find((l) => l.includes('"Developer ID Application: ') && l.includes(`(${TEAM_ID})"`));
  const hash = line && /\b([0-9A-F]{40})\b/.exec(line)?.[1];
  if (!hash) {
    throw new Error(`No "Developer ID Application: … (${TEAM_ID})" identity in the keychain`);
  }
  return hash;
}

/** @electron/osx-sign as electron-builder has it (pnpm: not a dependency of this package). */
function osxSign() {
  const own = createRequire(import.meta.url);
  const builder = createRequire(own.resolve("electron-builder"));
  const lib = createRequire(builder.resolve("app-builder-lib"));
  return lib("@electron/osx-sign");
}

export default async function sign(opts) {
  await osxSign().signAsync({ ...opts, identity: developerIdHash(), identityValidation: false });
}
