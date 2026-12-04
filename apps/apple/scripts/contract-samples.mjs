#!/usr/bin/env node
// Builds JSON samples of the contract's response models straight from the API's OpenAPI schema
// (apps/mcp/openapi.json, generated from packages/contract), for StudioKit's conformance test
// (ContractConformanceTests). Three samples per model:
// - `minimal`: only the required fields, every nullable one `null` — what an API may send at
//   the least. A Swift model that requires a field the API can leave out fails here (the
//   `editorDocument.formatVersion` bug decoded hand-written fixtures only).
// - `full`: every field, nullable ones filled — catches wrong types.
// - `latest`: like `full`, but every enum takes its LAST value. New values are appended, so a
//   model that cannot decode a value added after it was written fails here.
// It also writes every named enum of the contract with all its values (`contract-enums.json`):
// the test checks that the phone's open enums know each one (an unknown value decodes as
// `unknown` instead of failing, but the phone then cannot name it or act on it).
//
//   node apps/apple/scripts/contract-samples.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(readFileSync(join(here, "../../mcp/openapi.json"), "utf8"));
const schemas = spec.components.schemas;
const fixtures = join(here, "../StudioKit/Tests/StudioKitTests/Fixtures");
const out = join(fixtures, "contract-samples.json");
const enumsOut = join(fixtures, "contract-enums.json");

/** Response models the phone decodes (and keeps on disk). */
const MODELS = [
  "Brand",
  "BrandProduct",
  "Asset",
  "Content",
  "ContentVersion",
  "ContentVersionSummary",
  "Schedule",
  "Plan",
  "PlanItem",
  "ApprovalRequest",
  "Conversation",
  "Job",
  "SocialAccount",
  "OAuthFlow",
  "OAuthFlowStarted",
  "OAuthAppConfig",
  "BrandCheckSettings",
  "PlanScheduleResult",
  "MusicTrack",
  "MusicTrackList",
];

const TIME = "2026-11-26T10:00:00.000Z";

function resolve(schema) {
  let s = schema;
  while (s?.$ref) s = schemas[s.$ref.split("/").pop()];
  return s ?? {};
}

function isNullable(schema) {
  const s = resolve(schema);
  if (Array.isArray(s.type) && s.type.includes("null")) return true;
  for (const key of ["anyOf", "oneOf"]) {
    if (s[key]?.some((o) => resolve(o).type === "null")) return true;
  }
  return false;
}

/** The enum value a sample uses: the first one, or the newest (last) one in `latest`. */
function enumValue(values, mode) {
  const usable = values.filter((v) => v !== null);
  return (mode === "latest" ? usable.at(-1) : usable[0]) ?? null;
}

function stringSample(s, mode) {
  if (s.enum) return enumValue(s.enum, mode);
  if (s.const !== undefined) return s.const;
  if (s.format === "date-time") return TIME;
  if (s.format === "date") return "2026-11-26";
  if (s.format === "uri" || s.format === "url") return "https://example.com/a";
  if (s.format === "email") return "a@example.com";
  if (s.pattern === "^[0-9a-f]{64}$") return "a".repeat(64);
  if (s.pattern === "^\\d{4}-\\d{2}-\\d{2}$") return "2026-11-26";
  if (s.pattern === "^#[0-9a-fA-F]{6}$") return "#ff6600";
  const length = Math.max(s.minLength ?? 1, 1);
  return "x".repeat(Math.min(length, 8)).padEnd(length, "x");
}

function sample(schema, mode, depth = 0) {
  const s = resolve(schema);
  if (depth > 12) return null;
  if (mode === "minimal" && isNullable(s)) return null;
  for (const key of ["anyOf", "oneOf"]) {
    if (s[key]) {
      const option = s[key].find((o) => resolve(o).type !== "null") ?? s[key][0];
      return sample(option, mode, depth + 1);
    }
  }
  if (s.allOf) return Object.assign({}, ...s.allOf.map((o) => sample(o, mode, depth + 1)));
  if (s.const !== undefined) return s.const;
  if (s.enum) return enumValue(s.enum, mode);
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  switch (type) {
    case "string":
      return stringSample(s, mode);
    case "integer":
      return Math.max(s.minimum ?? 1, s.exclusiveMinimum !== undefined ? s.exclusiveMinimum + 1 : 1);
    case "number":
      return Math.max(s.minimum ?? 1, 1);
    case "boolean":
      return false;
    case "array": {
      const count = Math.max(s.minItems ?? 0, mode === "minimal" ? 0 : 1);
      return Array.from({ length: count }, () => sample(s.items ?? {}, mode, depth + 1));
    }
    case "object":
    default: {
      if (!s.properties) return {};
      const required = new Set(s.required ?? []);
      const object = {};
      for (const [name, prop] of Object.entries(s.properties)) {
        if (mode === "minimal" && !required.has(name)) continue;
        object[name] = sample(prop, mode, depth + 1);
      }
      return object;
    }
  }
}

const samples = {};
for (const name of MODELS) {
  if (!schemas[name]) throw new Error(`no schema ${name} in openapi.json`);
  samples[name] = {
    minimal: sample(schemas[name], "minimal"),
    full: sample(schemas[name], "full"),
    latest: sample(schemas[name], "latest"),
  };
}
writeFileSync(out, `${JSON.stringify(samples, null, 2)}\n`);
console.log(`${out}: ${MODELS.length} models`);

const enums = {};
for (const name of Object.keys(schemas).sort()) {
  const values = schemas[name].enum;
  if (Array.isArray(values)) enums[name] = values.filter((v) => typeof v === "string");
}
writeFileSync(enumsOut, `${JSON.stringify(enums, null, 2)}\n`);
console.log(`${enumsOut}: ${Object.keys(enums).length} enums`);
