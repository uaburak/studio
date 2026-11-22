// The chat demo's script ("/demo" or "/test" in a new chat): one data-only JSON shared with the
// iPhone (StudioKit `ChatDemo`, apps/apple/StudioKit/Sources/StudioKit/Sample/ChatDemoScript.json),
// so both apps play the same steps in the same order. Its `about` lists every chat part and card
// kind the steps cover:
//   text / markdown, streaming text, tool steps (running, done with thumbnail, error), progress
//   (thinking, plan card, counts), question cards (single with recommended + preview, multiple,
//   "Diğer" text, text-only, a multi-question card with headers, Atla), consent cards (schedule,
//   install_tool "Mac'e kurulum izni", denied, expired), plan proposal (items, similar mark,
//   hand-made item) accepted with generation, approval requests (product image, variant with two
//   candidates, product photo upgrade), post card (content_ref), generated images (attachments),
//   a user message with an image attachment + @alias + @product, a queued message, stop (run
//   cancelled), an error with "Yeniden dene", a failed reply, the Claude limit / Gemini notice,
//   connection states (connecting, live, waiting, polling) and a run waiting for an offline Mac.
import type {
  ApprovalRequest,
  ContentType,
  MessagePart,
  Plan,
  ProgressPart,
} from "@studio/contract";
import raw from "../../../../../apple/StudioKit/Sources/StudioKit/Sample/ChatDemoScript.json";

export interface DemoImage {
  id: string;
  title: string;
  from: string;
  to: string;
  width: number;
  height: number;
  filename: string;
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
  title: string;
  type: ContentType;
  status: "draft" | "approved";
  slides: string[];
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
  | { do: "pick"; options: string[] }
  | { do: "other"; text: string }
  | { do: "type"; text: string }
  | { do: "next" }
  | { do: "send" }
  | { do: "skip" }
  | { do: "consent"; allow: boolean }
  | { do: "acceptPlan"; generate: boolean }
  | { do: "approve"; pick?: number }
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
  "retry",
  "stop",
]);

export interface DemoScript {
  version: number;
  stepMs: number;
  conversation: { id: string; brandId: string; title: string };
  createdAt: string;
  images: DemoImage[];
  products: DemoProduct[];
  posts: DemoPost[];
  plans: Plan[];
  approvals: ApprovalRequest[];
  steps: DemoStep[];
}

export const DEMO_SCRIPT = raw as unknown as DemoScript;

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

export function demoImageUrls(script: DemoScript = DEMO_SCRIPT): Record<string, string> {
  return Object.fromEntries(script.images.map((image) => [image.id, demoImageUrl(image)]));
}

/** Every part type and card kind the script shows (for tests and the banner). */
export function coveredKinds(script: DemoScript = DEMO_SCRIPT): string[] {
  const kinds = new Set<string>();
  for (const step of script.steps) {
    if (step.do === "stream") kinds.add("text");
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
