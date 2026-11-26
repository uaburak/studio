/**
 * U-12: the pictures a tool returns (view_post, canvas_screenshot…) reach the API models: Gemini
 * gets them as `inlineData` parts after the function responses, OpenAI Responses as one user
 * message of `input_image`s after the function outputs; within the count / size limits.
 */
import { describe, expect, it } from "vitest";
import {
  TOOL_RESULT_MAX_IMAGE_CHARS,
  TOOL_RESULT_MAX_IMAGES,
  toolImagesForModel,
} from "../src/chat/images.ts";
import { runGeminiApiTurn } from "../src/gemini/api-runner.ts";
import { GeminiError } from "../src/gemini/errors.ts";
import { ProviderError } from "../src/providers/cli.ts";
import { runOpenAiTurn } from "../src/providers/openai.ts";

const PNG = "iVBORw0KGgo=";

const executor = {
  geminiFunctionDeclarations: () => [
    { name: "view_post", description: "x", parameters: { type: "object", properties: {} } },
  ],
  execute: async () => ({
    data: { ok: true },
    isError: false,
    images: [
      { mediaType: "image/png", data: PNG },
      { mediaType: "image/svg+xml", data: "PHN2Zz4=" },
    ],
  }),
} as never;

function sse(events: unknown[]): Response {
  const body = events.map((ev) => `data: ${JSON.stringify(ev)}\r\n\r\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("tool pictures to API models (U-12)", () => {
  it("Gemini: inlineData after the function response in the same user turn", async () => {
    const bodies: { contents: { role: string; parts: Record<string, unknown>[] }[] }[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return sse([
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { id: "f1", name: "view_post", args: {} } }],
                },
              },
            ],
          },
        ]);
      }
      return sse([{ candidates: [{ content: { role: "model", parts: [{ text: "Gördüm." }] } }] }]);
    };
    await runGeminiApiTurn({
      apiKey: "k",
      modelId: "gemini-test",
      system: "s",
      contents: [{ role: "user", parts: [{ text: "postuma bak" }] }],
      executor,
      fetch: fakeFetch,
    });
    const last = bodies[1]?.contents.at(-1);
    expect(last?.role).toBe("user");
    expect(last?.parts[0]).toHaveProperty("functionResponse");
    expect(last?.parts.slice(1)).toEqual([
      { text: "[view_post aracının görselleri: 1]" },
      { inlineData: { mimeType: "image/png", data: PNG } },
    ]);
  });

  it("OpenAI: a user message with input_image after the function outputs", async () => {
    const bodies: { input: unknown[] }[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return Response.json({
          id: "resp_1",
          status: "completed",
          output: [{ type: "function_call", call_id: "c1", name: "view_post", arguments: "{}" }],
        });
      }
      return Response.json({
        id: "resp_2",
        status: "completed",
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ok" }] },
        ],
      });
    };
    await runOpenAiTurn({
      apiKey: "sk-test",
      model: "gpt-test",
      system: "s",
      contents: [{ role: "user", parts: [{ text: "postuma bak" }] }],
      executor,
      fetch: fakeFetch,
    });
    expect(bodies[1]?.input).toEqual([
      { type: "function_call_output", call_id: "c1", output: JSON.stringify({ ok: true }) },
      {
        role: "user",
        content: [
          { type: "input_text", text: "[view_post aracının görselleri: 1]" },
          { type: "input_image", image_url: `data:image/png;base64,${PNG}` },
        ],
      },
    ]);
  });

  it("caps the number and size of pictures", () => {
    const many = Array.from({ length: TOOL_RESULT_MAX_IMAGES + 3 }, () => ({
      mediaType: "image/jpeg",
      data: PNG,
    }));
    expect(toolImagesForModel(many)).toHaveLength(TOOL_RESULT_MAX_IMAGES);
    const huge = { mediaType: "image/png", data: "A".repeat(TOOL_RESULT_MAX_IMAGE_CHARS + 1) };
    expect(toolImagesForModel([huge, { mediaType: "image/png", data: PNG }])).toEqual([
      { mediaType: "image/png", data: PNG },
    ]);
    expect(toolImagesForModel(undefined)).toEqual([]);
  });
});

// --- the safety net: a refused picture format does not fail the turn --------------------------

const geminiCall = () =>
  sse([
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { id: "f1", name: "view_post", args: {} } }],
          },
        },
      ],
    },
  ]);
const geminiText = () =>
  sse([{ candidates: [{ content: { role: "model", parts: [{ text: "Tamam." }] } }] }]);
const invalid = () =>
  Response.json(
    { error: { message: "Invalid value at contents[2].parts[2]", status: "INVALID_ARGUMENT" } },
    { status: 400 },
  );
const tooMany = () => Response.json({ error: { message: "Too many requests" } }, { status: 429 });

const openAiCall = () =>
  Response.json({
    id: "resp_x",
    status: "completed",
    output: [{ type: "function_call", call_id: "c1", name: "view_post", arguments: "{}" }],
  });
const openAiText = () =>
  Response.json({
    id: "resp_y",
    status: "completed",
    output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ok" }] },
    ],
  });

/** Runs a Gemini turn whose answers come from `answers` (one per request, in order). */
async function geminiTurn(answers: (() => Response)[]) {
  const bodies: string[] = [];
  const warnings: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    bodies.push(String(init?.body));
    const next = answers[bodies.length - 1];
    if (!next) throw new Error("unexpected request");
    return next();
  };
  const result = await runGeminiApiTurn({
    apiKey: "k",
    modelId: "gemini-test",
    system: "s",
    contents: [{ role: "user", parts: [{ text: "postuma bak" }] }],
    executor,
    fetch: fakeFetch,
    sleep: async () => {},
    logger: { warn: (m: string) => void warnings.push(m) },
  }).catch((e: unknown) => e);
  return { result, bodies, warnings };
}

async function openAiTurn(answers: (() => Response)[]) {
  const bodies: string[] = [];
  const warnings: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    bodies.push(String(init?.body));
    const next = answers[bodies.length - 1];
    if (!next) throw new Error("unexpected request");
    return next();
  };
  const result = await runOpenAiTurn({
    apiKey: "sk-test",
    model: "gpt-test",
    system: "s",
    contents: [{ role: "user", parts: [{ text: "postuma bak" }] }],
    executor,
    fetch: fakeFetch,
    sleep: async () => {},
    logger: { warn: (m: string) => void warnings.push(m) },
  }).catch((e: unknown) => e);
  return { result, bodies, warnings };
}

describe("tool pictures refused by the API (U-12 safety net)", () => {
  it("Gemini: a 400 resends once without pictures; later tool rounds carry none", async () => {
    const { result, bodies, warnings } = await geminiTurn([
      geminiCall,
      invalid,
      geminiCall,
      geminiText,
    ]);
    expect(result).toMatchObject({ rounds: 3 });
    expect(bodies[1]).toContain("inlineData");
    expect(bodies[2]).not.toContain("inlineData");
    expect(bodies[3]).not.toContain("inlineData");
    expect(bodies[3]).not.toContain("aracının görselleri");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(PNG);
  });

  it("Gemini: still fails when the request without pictures is refused too", async () => {
    const { result, bodies } = await geminiTurn([geminiCall, invalid, invalid]);
    expect(result).toBeInstanceOf(GeminiError);
    expect((result as GeminiError).status).toBe(400);
    expect(bodies).toHaveLength(3);
  });

  it("Gemini: no fallback on 429", async () => {
    const { result, bodies, warnings } = await geminiTurn([
      geminiCall,
      ...Array.from({ length: 20 }, () => tooMany),
    ]);
    expect(result).toBeInstanceOf(GeminiError);
    expect((result as GeminiError).code).toBe("rate_limit");
    expect(bodies.slice(1).every((b) => b.includes("inlineData"))).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("OpenAI: a 400 resends once without pictures; later tool rounds carry none", async () => {
    const { result, bodies, warnings } = await openAiTurn([
      openAiCall,
      invalid,
      openAiCall,
      openAiText,
    ]);
    expect(result).toMatchObject({ rounds: 3 });
    expect(bodies[1]).toContain("input_image");
    expect(bodies[2]).not.toContain("input_image");
    expect(bodies[2]).toContain("function_call_output");
    expect(bodies[3]).not.toContain("input_image");
    expect(warnings).toHaveLength(1);
  });

  it("OpenAI: still fails when the request without pictures is refused too", async () => {
    const { result, bodies } = await openAiTurn([openAiCall, invalid, invalid]);
    expect(result).toBeInstanceOf(ProviderError);
    expect((result as ProviderError).status).toBe(400);
    expect(bodies).toHaveLength(3);
  });

  it("OpenAI: no fallback on 429", async () => {
    const { result, bodies, warnings } = await openAiTurn([openAiCall, tooMany, openAiText]);
    expect(result).toBeInstanceOf(ProviderError);
    expect((result as ProviderError).code).toBe("rate_limit");
    expect(bodies).toHaveLength(2);
    expect(warnings).toEqual([]);
  });
});
