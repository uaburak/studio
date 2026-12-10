// The chat demo's script ("/demo" or "/test" in a chat): the steps of one made-up conversation
// that shows every part of the chat as it works today — the turn's task list, pictures made on
// their own, a post from its frame to its cover, variants with a failure and "Yeniden dene", a
// plan and its board, picture cards, tags in both directions, permissions, errors and the
// connection's states. The steps are built from a cast (cast.ts): the brand's real pictures and
// posts when it has them, gradient tiles when it has none (scenario.ts builds them).
//
// The iPhone plays its own copy (StudioKit `ChatDemo`, ChatDemoScript.json); the two are no
// longer the same list (2026-12-10: the Mac's follows the new chat).
import type {
  ApprovalRequest,
  ContentType,
  JobStatus,
  JobType,
  MessagePart,
  Plan,
  ProgressPart,
} from "@studio/contract";
import { fallbackCast } from "./cast.ts";
import { buildScript } from "./scenario.ts";

export interface DemoImage {
  id: string;
  title: string;
  /** Gradient colours of its tile (a real picture has none: it is read from the brand's media). */
  from: string;
  to: string;
  width: number;
  height: number;
  filename: string;
  /** A real asset of the brand (no local tile). */
  real?: boolean;
}

export interface DemoProduct {
  id: string;
  slug: string;
  label: string;
  imageAssetId: string | null;
  detail: string;
}

export interface DemoPost {
  id: string;
  /** Its mention name (`@stoller-n-hib`). */
  slug: string;
  title: string;
  type: ContentType;
  status: "draft" | "approved";
  slides: string[];
  width: number;
  height: number;
  /** It exists before the conversation (false: the demo makes it; its design comes with a step). */
  ready: boolean;
}

export type DemoConnection = "connecting" | "live" | "waiting" | "polling";

export type DemoStep =
  | { do: "connection"; state: DemoConnection }
  | { do: "presence"; online: boolean }
  | { do: "user"; text: string; attach?: string[]; mentions?: string[] }
  | { do: "run"; status: "queued" | "running" | "completed" | "failed" | "cancelled" }
  | { do: "reply"; status: "streaming" | "complete" | "failed" | "cancelled" }
  | { do: "part"; key: string; part: MessagePart }
  | { do: "set"; key: string; part: MessagePart }
  | { do: "stream"; key: string; text: string; chunks?: number }
  | { do: "plan"; id: string }
  | { do: "planGeneration"; id: string; status: "running" | "succeeded" }
  | { do: "system"; text: string }
  /**
   * A background job of the conversation (new, or its next state): the frames, the task list and
   * the plan's board follow it. `picture`: a picture job — made on its own, for a post's slot, or
   * a product photo's upgrade. `approvalId`: the card its finished picture wrote.
   */
  | {
      do: "job";
      id: string;
      type: JobType;
      status: JobStatus;
      contentId?: string;
      progress?: number;
      message?: string;
      error?: string;
      aspect?: string;
      picture?: "own" | "post" | "upgrade";
      approvalId?: string;
    }
  /** Several agent steps at once (a job ends and the next one starts in the same moment). */
  | { do: "batch"; steps: DemoStep[] }
  /** A post's design is ready (its cover shows) or gone again. */
  | { do: "post"; id: string; ready: boolean }
  /** A finished picture's own message: the server's words and its card (its name in the chat). */
  | { do: "picture"; approvalId: string; text: string }
  | { do: "pick"; options: string[] }
  | { do: "other"; text: string }
  | { do: "type"; text: string }
  | { do: "next" }
  | { do: "send" }
  | { do: "skip" }
  | { do: "consent"; allow: boolean }
  | { do: "acceptPlan"; generate: boolean }
  /** "Onayla" on a picture card (`id`: that one; else the first one waiting). */
  | { do: "approve"; id?: string; pick?: number }
  /** A picture's "⋯" menu: Sakla (keep) or Sil. */
  | { do: "keep"; approvalId: string; keep: boolean }
  /** "Yeniden dene" on what failed to be made (its job is queued again). */
  | { do: "retryJob"; id: string }
  | { do: "retry" }
  | { do: "stop" };

export type DemoStepKind = DemoStep["do"];

/** Steps the simulated user plays (typing, answering cards, pressing buttons). */
export const USER_STEPS: ReadonlySet<DemoStepKind> = new Set([
  "user",
  "pick",
  "other",
  "type",
  "next",
  "send",
  "skip",
  "consent",
  "acceptPlan",
  "approve",
  "keep",
  "retryJob",
  "retry",
  "stop",
]);

export interface DemoScript {
  version: number;
  stepMs: number;
  conversation: { id: string; brandId: string; title: string };
  createdAt: string;
  /** Its pictures and posts are the brand's own (false: gradient tiles). */
  real: boolean;
  images: DemoImage[];
  products: DemoProduct[];
  posts: DemoPost[];
  plans: Plan[];
  /** The post each plan item becomes when the plan is accepted. */
  planPosts: Record<string, string>;
  approvals: ApprovalRequest[];
  steps: DemoStep[];
}

/** The script with gradient tiles (tests, the chat lab, a brand with nothing made yet). */
export const DEMO_SCRIPT: DemoScript = buildScript(fallbackCast());

/** "/demo" or "/test" (alone) in a new chat starts the demo instead of sending. */
export function isDemoCommand(text: string): boolean {
  const t = text.trim().toLowerCase();
  return t === "/demo" || t === "/test";
}

/** A gradient tile with the image's title (no network: a data URL). */
export function demoImageUrl(image: DemoImage): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${image.from}"/><stop offset="1" stop-color="${image.to}"/></linearGradient></defs><rect width="${image.width}" height="${image.height}" fill="url(#g)"/><text x="28" y="44" font-family="-apple-system" font-size="15" letter-spacing="2" fill="#fff" font-weight="600">TEST</text><text x="28" y="${image.height - 80}" font-family="-apple-system" font-size="30" fill="#fff" font-weight="700">${image.title}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Local URLs of the script's tiles (a real picture is read from the brand's media instead). */
export function demoImageUrls(script: DemoScript = DEMO_SCRIPT): Record<string, string> {
  return Object.fromEntries(
    script.images.filter((image) => !image.real).map((image) => [image.id, demoImageUrl(image)]),
  );
}

/** Every part type and card kind the script shows (for tests and the banner). */
export function coveredKinds(script: DemoScript = DEMO_SCRIPT): string[] {
  const kinds = new Set<string>();
  const flat = (steps: DemoStep[]): DemoStep[] =>
    steps.flatMap((s) => (s.do === "batch" ? flat(s.steps) : [s]));
  for (const step of flat(script.steps)) {
    if (step.do === "stream") kinds.add("text");
    if (step.do === "job") kinds.add(`job:${step.type}`);
    if (step.do === "picture") kinds.add("approval_request");
    if (step.do !== "part" && step.do !== "set") continue;
    const part = step.part;
    if (part.type === "consent") kinds.add(`consent:${part.state}:${part.tool}`);
    else if (part.type === "question") kinds.add(`question:${part.mode}`);
    else if (part.type === "progress")
      kinds.add(`progress:${(part as ProgressPart).stepId === "thinking" ? "thinking" : "plan"}`);
    else kinds.add(part.type);
  }
  return [...kinds].sort();
}
