#!/usr/bin/env node
// Prints a new ES256 (P-256) private JWK with a `kid` for DIRECTORY_TICKET_KEY, the key the
// account directory signs pairing tickets with (src/lib/directory/tickets.ts). Pipe it straight
// into the Worker secret so it never lands in a file or the shell history:
//
//   node scripts/directory-ticket-key.mjs | npx wrangler secret put DIRECTORY_TICKET_KEY -c wrangler.cloud.jsonc
//
// `--public` reads such a JWK on stdin and prints its public half (what computers trust).
import { webcrypto } from "node:crypto";

const { subtle } = webcrypto;

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

if (process.argv.includes("--public")) {
  const jwk = JSON.parse(await readStdin());
  const { d: _private, ...publicJwk } = jwk;
  process.stdout.write(`${JSON.stringify(publicJwk)}\n`);
} else {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = await subtle.exportKey("jwk", pair.privateKey);
  const kid = `t${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${webcrypto
    .getRandomValues(new Uint8Array(3))
    .reduce((s, b) => s + b.toString(16).padStart(2, "0"), "")}`;
  process.stdout.write(
    JSON.stringify({ kid, kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }),
  );
}
