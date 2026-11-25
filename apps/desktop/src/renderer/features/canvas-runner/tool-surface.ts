// What the Wecra engine's design agent may call in a canvas session (`canvas.session`): Wecra's
// own MCP tools — their definitions and JSON Schemas exactly as Wecra's MCP server lists them
// (`@shared/agents/tools`, vendored), Wecra's own agent instructions (`@shared/agents/prompts`) and
// Wecra's default skills (`@shared/agents/defaultSkills`, answered by `get_skill` as Wecra's main
// process answers it) — plus Studio's few additions for a post (the slide count, the review).
//
// None of Wecra's text lives in Studio's repository: it is read here, from the vendored copy, and
// handed to the worker at run time (`tools` action). Studio only chooses which tools a post's
// design needs (no motion, prototype, Social board, files, comments or app settings: the session
// is one headless document) and says where Studio differs: pictures are the brand's media by
// `assetId` (never a file path or bytes), the slide frames are fixed.

import { DEFAULT_SKILLS, skillToAnswer, withDefaults } from "@shared/agents/defaultSkills";
import { MCP_INSTRUCTIONS } from "@shared/agents/prompts";
import { TOOL_BY_NAME, type ToolDef, type ToolResult, textResult } from "@shared/agents/tools";
import type { CanvasSessionTool } from "@studio/contract";
import { DEVICE_FRAME_SESSION_TOOL } from "./device-frame.ts";

const versions = import.meta.glob<{ appVersion?: string }>(
  "../../vendor/wecra-editor/VERSION.json",
  { eager: true, import: "default" },
);

/** The vendored Wecra's version ("1.6.4"), when it is known. */
export function wecraAppVersion(): string | undefined {
  const v = Object.values(versions)[0]?.appVersion;
  return typeof v === "string" ? v.slice(0, 64) : undefined;
}

/** Wecra's tools a post's design uses (read back, write, styles, variables, the skills). */
export const SESSION_WECRA_TOOLS = [
  "get_selection",
  "get_metadata",
  "get_design_context",
  "get_screenshot",
  "get_variable_defs",
  "describe_schema",
  "create_nodes",
  "update_nodes",
  "set_properties",
  "delete_nodes",
  "duplicate_nodes",
  "reparent_nodes",
  "set_auto_layout",
  "place_image",
  "pathfinder",
  "run_command",
  "apply_style",
  "create_paint_style",
  "create_text_style",
  "create_effect_style",
  "create_grid_style",
  "bind_variable",
  "create_variable_collection",
  "edit_variable_collection",
  "create_variable",
  "set_variable_value",
  "edit_variable",
  "set_variable_mode",
  "get_skill",
] as const;

/** Engine commands `run_command` may run here (shape and layer operations, never pages or undo). */
export const SESSION_ENGINE_COMMANDS: ReadonlySet<string> = new Set([
  "GROUP",
  "UNGROUP",
  "FRAME_SELECTION",
  "FLIP_HORIZONTAL",
  "FLIP_VERTICAL",
  "BRING_FORWARD",
  "SEND_BACKWARD",
  "BRING_TO_FRONT",
  "SEND_TO_BACK",
  "NUDGE",
  "ALIGN_LEFT",
  "ALIGN_HORIZONTAL_CENTER",
  "ALIGN_RIGHT",
  "ALIGN_TOP",
  "ALIGN_VERTICAL_CENTER",
  "ALIGN_BOTTOM",
  "DISTRIBUTE_HORIZONTAL",
  "DISTRIBUTE_VERTICAL",
  "DISTRIBUTE_LEFT",
  "DISTRIBUTE_HORIZONTAL_CENTERS",
  "DISTRIBUTE_RIGHT",
  "DISTRIBUTE_TOP",
  "DISTRIBUTE_VERTICAL_CENTERS",
  "DISTRIBUTE_BOTTOM",
  "TIDY_UP",
  "PACK_HORIZONTAL",
  "PACK_VERTICAL",
  "ADD_AUTO_LAYOUT",
  "REMOVE_AUTO_LAYOUT",
  "BOOLEAN_UNION",
  "BOOLEAN_SUBTRACT",
  "BOOLEAN_INTERSECT",
  "BOOLEAN_EXCLUDE",
  "FLATTEN",
  "OUTLINE_STROKE",
  "USE_AS_MASK",
  "SET_END_CAPS",
  "VECTOR_SIMPLIFY",
  "VECTOR_OFFSET",
  "VECTOR_JOIN",
  "VECTOR_SPLIT",
  "SET_STROKE_KIND",
  "SET_WIDTH_PROFILE",
  "FLIP_WIDTH_POINTS",
  "CREATE_TEXT_PATH",
  "FLIP_TEXT_PATH",
  "SET_TEXT_PATH_START",
  "ADD_TRANSFORM_MODIFIER",
  "SET_TRANSFORM_MODIFIER",
  "REMOVE_TRANSFORM_MODIFIER",
  "MOVE_TRANSFORM_MODIFIER",
  "APPLY_TRANSFORMS",
  "ROUND_TO_PIXEL",
  "REMOVE_KEEP_CONTENTS",
]);

/** Wecra's default skills a post's design may read (`get_skill`); the others need tools not here. */
export const SESSION_SKILLS = [
  "canvas-design",
  "turkish-microcopy",
  "theme-factory",
  "brand-guidelines",
  "accessibility-audit",
] as const;

/** Studio's own tools of a session (answered by the runner, session.ts). */
export const STUDIO_SESSION_TOOLS: CanvasSessionTool[] = [
  {
    name: "set_slide_count",
    title: "Set slide count",
    description:
      "Studio: sets how many slides (top-level slide frames) the post has — blank frames are added at the end, or the last ones removed with their layers. Only within the range the brief gives; returns the frames' ids in reading order. Slide frames themselves are never created, moved, resized, hidden or deleted with the other tools.",
    inputSchema: {
      type: "object",
      properties: { count: { type: "integer", minimum: 1 } },
      required: ["count"],
    },
  },
  {
    name: "check_design",
    title: "Check design",
    description:
      "Studio: reviews the slides as the post's checks will: each slide's layers (ids, names, boxes in slide px, fills, effects, blend modes, opacity, corner radius; texts with their characters, the font as Wecra resolved it, size, line height, letter spacing, case, alignment) and the concrete problems — text that overflows its box, leaves the slide or the platform's safe area, text under the minimum size, fonts that are missing (drawn in a fallback), pictures that did not load, texts overlapping each other or a picture area, an empty slide. `blocking` problems must be fixed before the design is done. Optional `slide` (1-based) for one slide.",
    inputSchema: {
      type: "object",
      properties: { slide: { type: "integer", minimum: 1 } },
    },
  },
  DEVICE_FRAME_SESSION_TOOL,
];

const STUDIO_IMAGE_ARG =
  "A picture to fill the layer with (it replaces its fills; a new layer without width/height gets the picture's size): `assetId` — one of the brand's pictures listed in the brief (an SVG logo given to create_nodes becomes the logo's vector layers). `scaleMode`: FILL (default), FIT, CROP, TILE.";

type Schema = Record<string, unknown>;

/**
 * Wecra's schema with Studio's picture argument: wherever a picture is a file `path` or its bytes
 * `data`, it is `assetId` here (the brand's media; the runner reads the bytes).
 */
export function withAssetIds(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withAssetIds);
  if (!schema || typeof schema !== "object") return schema;
  const out: Schema = {};
  for (const [k, v] of Object.entries(schema as Schema)) out[k] = withAssetIds(v);
  const props = out.properties as Schema | undefined;
  if (props && typeof props === "object" && "path" in props && "data" in props) {
    const { path: _path, data: _data, ...rest } = props;
    out.properties = {
      assetId: {
        type: "string",
        description: "A picture of the brand's media by its asset id (listed in the brief).",
      },
      ...rest,
    };
    if (typeof out.description === "string" && /`path`/.test(out.description))
      out.description = STUDIO_IMAGE_ARG;
  }
  return out;
}

function describeFor(def: ToolDef): string {
  switch (def.name) {
    case "place_image":
      return `${def.description} In Studio the picture is \`assetId\` (one of the brand's pictures listed in the brief; a file path or bytes are not available). An SVG logo goes through create_nodes {nodes: [{name: "Logo", image: {assetId}, x, y, width}]} instead (vector layers).`;
    case "run_command":
      return `${def.description} In Studio: engineCommand only (no editor commands, no pages, no undo), one of ${[...SESSION_ENGINE_COMMANDS].join(", ")}.`;
    case "delete_nodes":
    case "duplicate_nodes":
    case "reparent_nodes":
      return `${def.description} In Studio the slide frames themselves are fixed: use set_slide_count to add or remove slides.`;
    default:
      return def.description;
  }
}

/** One of Wecra's tools as the session lists it. */
function sessionTool(def: ToolDef): CanvasSessionTool {
  return {
    name: def.name,
    title: def.title,
    description: describeFor(def),
    inputSchema: withAssetIds(def.inputSchema) as Record<string, unknown>,
  };
}

/** The tools, Wecra's instructions and the skills (the `tools` action). */
export function sessionToolSurface(wecraVersion?: string): {
  tools: CanvasSessionTool[];
  instructions: string;
  skills: { name: string; description: string }[];
  wecraVersion?: string;
} {
  const tools: CanvasSessionTool[] = [];
  for (const name of SESSION_WECRA_TOOLS) {
    const def = TOOL_BY_NAME.get(name);
    if (def) tools.push(sessionTool(def));
  }
  tools.push(...STUDIO_SESSION_TOOLS);
  const skills = DEFAULT_SKILLS.filter((s) =>
    (SESSION_SKILLS as readonly string[]).includes(s.name),
  ).map((s) => ({ name: s.name, description: s.description }));
  return {
    tools,
    instructions: MCP_INSTRUCTIONS,
    skills,
    ...(wecraVersion ? { wecraVersion } : {}),
  };
}

/** Whether `name` is one of the session's tools. */
export function isSessionTool(name: string): boolean {
  return (
    (SESSION_WECRA_TOOLS as readonly string[]).includes(name) ||
    STUDIO_SESSION_TOOLS.some((t) => t.name === name)
  );
}

/** `get_skill {name}` as Wecra's main process answers it, from Wecra's default skills. */
export function getSkill(name: unknown): ToolResult {
  const wanted = String(name ?? "")
    .trim()
    .replace(/^\//, "")
    .toLowerCase();
  if (!(SESSION_SKILLS as readonly string[]).includes(wanted))
    return textResult(
      `No Skill named “${wanted}” is available here. The Skills you can use: ${SESSION_SKILLS.join(", ")}.`,
      true,
    );
  const skill = skillToAnswer(wanted, withDefaults([]));
  if (!skill) return textResult(`No enabled Skill is named “${wanted}”.`, true);
  return textResult(`<skill name="${skill.name}">\n${skill.instructions}\n</skill>`);
}
