/**
 * A stand-in for `studio-vision` (apps/vision-helper) in unit tests: deterministic answers by
 * file name, so the U9 pipeline and the tagging job run without Apple's Vision. The real helper
 * is exercised by the `*.vision.test.ts` cases when it is built.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type {
  AnalyzeResult,
  Box,
  InstanceMasksResult,
  MaskResult,
  OcrLine,
  OcrResult,
  SaliencyResult,
  VisionHelper,
} from "../src/vision/helper.ts";
import { VisionHelperError } from "../src/vision/helper.ts";

export interface FakeVisionOptions {
  /** The product's box on the reference (normalized); the mask cuts this rectangle out. */
  productBox?: Box;
  /** OCR answers by file name prefix: `reference`, `final-product`, `scene`, else `other`. */
  ocr?: Partial<Record<"reference" | "final-product" | "scene" | "generated" | "other", OcrLine[]>>;
  saliency?: SaliencyResult;
  analyze?: AnalyzeResult;
  /** foreground-mask fails with this code. */
  maskError?: string;
  /** instance-masks: the objects (boxes, normalized); each mask is its box filled white. */
  instances?: { box: Box; area?: number }[];
  /** instance-masks fails with this code (and message). */
  instancesError?: { code: string; message: string };
}

export interface FakeVision extends VisionHelper {
  calls: { command: string; file: string }[];
}

function ocrResult(lines: OcrLine[]): OcrResult {
  return {
    languages: ["tr-TR", "en-US"],
    unsupportedLanguages: [],
    lines,
    text: lines.map((l) => l.text).join("\n"),
  };
}

export function line(text: string, box: Box, confidence = 0.95): OcrLine {
  return { text, confidence, box };
}

export function fakeVision(options: FakeVisionOptions = {}): FakeVision {
  const calls: { command: string; file: string }[] = [];
  const which = (file: string): "reference" | "final-product" | "scene" | "generated" | "other" => {
    const name = path.basename(file);
    if (name.startsWith("generated")) return "generated";
    if (name.startsWith("reference")) return "reference";
    if (name.startsWith("final-product")) return "final-product";
    if (name.startsWith("scene")) return "scene";
    return "other";
  };
  const helper: FakeVision = {
    bin: "/fake/studio-vision",
    calls,
    available: async () => true,
    info: async () => ({
      helperVersion: "fake",
      os: "macOS",
      ocrLanguages: ["tr-TR", "en-US"],
      foregroundMask: true,
      featurePrintRevision: 2,
    }),
    run: async () => {
      throw new Error("not used");
    },
    ocr: async (file) => {
      calls.push({ command: "ocr", file });
      return ocrResult(options.ocr?.[which(file)] ?? []);
    },
    classify: async (file) => {
      calls.push({ command: "classify", file });
      return { labels: options.analyze?.classify?.labels ?? [] };
    },
    featurePrint: async (file) => {
      calls.push({ command: "feature-print", file });
      return options.analyze?.featurePrint ?? { revision: 2, count: 1, data: "AACAPw==" };
    },
    foregroundMask: async (file, output): Promise<MaskResult> => {
      calls.push({ command: "foreground-mask", file });
      if (options.maskError) throw new VisionHelperError(options.maskError, "fake mask failure");
      const box = options.productBox ?? { x: 0.25, y: 0.2, width: 0.5, height: 0.6 };
      const meta = await sharp(file).metadata();
      const w = meta.width ?? 1;
      const h = meta.height ?? 1;
      const rect = {
        left: Math.round(box.x * w),
        top: Math.round(box.y * h),
        width: Math.round(box.width * w),
        height: Math.round(box.height * h),
      };
      const png = await sharp(file).extract(rect).ensureAlpha().png().toBuffer();
      await writeFile(output, png);
      return {
        instances: [{ instance: 1, area: box.width * box.height }],
        used: [1],
        box,
        pixelBox: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        coverage: box.width * box.height,
        width: rect.width,
        height: rect.height,
        output,
        png: null,
      };
    },
    saliency: async (file) => {
      calls.push({ command: "saliency", file });
      return (
        options.saliency ?? {
          objects: [],
          columns: 2,
          rows: 2,
          grid: [1, 1, 0, 0],
        }
      );
    },
    instanceMasks: async (file, opts): Promise<InstanceMasksResult> => {
      calls.push({ command: "instance-masks", file });
      if (options.instancesError) {
        throw new VisionHelperError(options.instancesError.code, options.instancesError.message);
      }
      const meta = await sharp(file).metadata();
      const w = meta.width ?? 1;
      const h = meta.height ?? 1;
      const side = opts?.maxSide ?? 1024;
      const scale = Math.max(w, h) > side ? side / Math.max(w, h) : 1;
      const width = Math.max(1, Math.round(w * scale));
      const height = Math.max(1, Math.round(h * scale));
      const objects: InstanceMasksResult["objects"] = [];
      for (const [i, object] of (options.instances ?? []).entries()) {
        const pixels = Buffer.alloc(width * height);
        const x0 = Math.round(object.box.x * width);
        const y0 = Math.round(object.box.y * height);
        const x1 = Math.round((object.box.x + object.box.width) * width);
        const y1 = Math.round((object.box.y + object.box.height) * height);
        for (let y = y0; y < y1; y++) pixels.fill(255, y * width + x0, y * width + x1);
        const png = await sharp(pixels, { raw: { width, height, channels: 1 } })
          .png()
          .toBuffer();
        objects.push({
          instance: i + 1,
          area: object.area ?? object.box.width * object.box.height,
          box: object.box,
          png: png.toString("base64"),
        });
      }
      return { width, height, objects };
    },
    analyze: async (file, ops) => {
      calls.push({ command: `analyze:${ops.join(",")}`, file });
      return { result: options.analyze ?? { errors: {} }, helperVersion: "fake" };
    },
  };
  return helper;
}
