/**
 * The Mac worker's half of brand fonts used by name (brand-fonts.ts): the installed family's
 * files are copied into the brand's media once, so the cloud worker can draw the brand's text
 * with the same font when the Mac is off (cloud-fonts.ts).
 *
 * - Only when the worker talks to the cloud API (a Mac on the local API needs no copy) and
 *   `STUDIO_MIRROR_SYSTEM_FONTS` is not `0`.
 * - Only fonts the owner installed (`~/Library/Fonts`, `/Library/Fonts`): Apple's own fonts
 *   (`/System/…`, the neutral default's Helvetica Neue, Avenir Next) are licensed for Apple
 *   hardware and never leave the Mac; the cloud image brings a stand-in for Helvetica Neue.
 * - At most once per brand and family per worker run, in the background (a job never waits for
 *   it); a file already in the brand's media (same SHA-256) is not sent again.
 * - Stored as `generated` font assets (`sistem-fontu--<family>--<file>`), at most 5 MiB each.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Asset } from "@studio/contract";
import {
  type BrandFontInput,
  type BrandFontProvider,
  familyKey,
  fontMimeFor,
  MAX_FONT_FILE_BYTES,
  systemFontAssetName,
  systemFontAssetPrefix,
} from "./brand-fonts.ts";

/** The files of an installed family (absolute paths; empty when it is not installed). */
export type FontFileLocator = (family: string) => Promise<string[]>;

/** JXA: a family's members → the files they are in (NSFontDescriptor's file URL). */
export const FAMILY_FILES_SCRIPT = `function run(argv) {
  ObjC.import('AppKit');
  const fm = $.NSFontManager.sharedFontManager;
  const members = fm.availableMembersOfFontFamily(argv[0]);
  const out = [];
  if (!members.isNil()) {
    for (let j = 0; j < members.count; j++) {
      const ps = members.objectAtIndex(j).objectAtIndex(0).js;
      const font = $.NSFont.fontWithNameSize(ps, 12);
      if (font.isNil()) continue;
      const url = font.fontDescriptor.objectForKey($('NSCTFontFileURLAttribute'));
      if (!url.isNil()) out.push(url.path.js);
    }
  }
  return JSON.stringify(out);
}`;

/** The Mac's locator: AppKit through `osascript -l JavaScript` (~0.3 s a family). */
export function macFontLocator(timeoutMs = 15_000): FontFileLocator {
  return (family) =>
    new Promise((resolve) => {
      execFile(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", FAMILY_FILES_SCRIPT, family],
        { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) return resolve([]);
          try {
            const list = JSON.parse(String(stdout).trim()) as unknown;
            resolve(
              Array.isArray(list)
                ? [...new Set(list.filter((p): p is string => typeof p === "string"))]
                : [],
            );
          } catch {
            resolve([]);
          }
        },
      );
    });
}

/** Fonts the owner installed (never Apple's own, never anything else on the disk). */
export function userInstalledFont(file: string, home: string = homedir()): boolean {
  const resolved = path.resolve(file);
  const roots = [path.join(home, "Library", "Fonts"), "/Library/Fonts"];
  return roots.some((root) => resolved.startsWith(`${root}${path.sep}`));
}

/** `STUDIO_API_URL` / the hub address points at a remote (cloud) API. */
export function isRemoteApi(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return !(
      host === "localhost" ||
      host === "::1" ||
      host.endsWith(".localhost") ||
      /^127\./.test(host)
    );
  } catch {
    return false;
  }
}

export interface SystemFontMirrorOptions {
  locate: FontFileLocator;
  log: (level: "info" | "warn" | "debug", line: string) => void;
  /** Which files may leave the Mac (default: `userInstalledFont`). */
  allowFile?: (file: string) => boolean;
  readBytes?: (file: string) => Promise<Uint8Array>;
  fileSize?: (file: string) => Promise<number>;
}

export class SystemFontMirror implements BrandFontProvider {
  private readonly done = new Set<string>();
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly options: SystemFontMirrorOptions) {}

  /** Starts the copy in the background; the job goes on at once. */
  async prepare(input: BrandFontInput): Promise<void> {
    const families = input.context.manifest.systemFontFamilies.filter(
      (f) => !this.done.has(`${input.brandId}\n${familyKey(f)}`),
    );
    if (families.length === 0) return;
    for (const f of families) this.done.add(`${input.brandId}\n${familyKey(f)}`);
    // The job's signal must not cancel the copy: it outlives the job on purpose.
    const run = { api: input.api, brandId: input.brandId };
    this.pending = this.pending
      .then(() => this.mirror(run, families))
      .catch((error: unknown) => {
        // Tried again on the brand's next post.
        for (const f of families) this.done.delete(`${input.brandId}\n${familyKey(f)}`);
        this.options.log("warn", `fonts: sistem fontu kopyalanamadı: ${(error as Error).message}`);
      });
  }

  /** Waits for the copies started so far (tests, shutdown). */
  flush(): Promise<void> {
    return this.pending;
  }

  private async mirror(
    input: Pick<BrandFontInput, "api" | "brandId">,
    families: string[],
  ): Promise<void> {
    const allow = this.options.allowFile ?? ((f: string) => userInstalledFont(f));
    const read = this.options.readBytes ?? (async (f: string) => new Uint8Array(await readFile(f)));
    const size = this.options.fileSize ?? (async (f: string) => (await stat(f)).size);
    for (const family of families) {
      const files = (await this.options.locate(family)).filter((f) => fontMimeFor(f));
      const allowed = files.filter(allow);
      if (allowed.length === 0) {
        this.options.log(
          "debug",
          files.length > 0
            ? `fonts: "${family}" Apple'ın kendi fontu; buluta kopyalanmaz`
            : `fonts: "${family}" bu Mac'te yüklü değil`,
        );
        continue;
      }
      const prefix = systemFontAssetPrefix(family);
      const page = await input.api.client.assets.list({
        brandId: input.brandId,
        kind: "font",
        q: prefix.replace(/-+$/, ""),
        limit: 100,
      });
      const stored = new Set(
        (page.items as Asset[])
          .filter((a) => !a.deletedAt && a.originalFilename?.startsWith(prefix))
          .map((a) => a.sha256),
      );
      let sent = 0;
      for (const file of allowed) {
        if ((await size(file)) > MAX_FONT_FILE_BYTES) {
          this.options.log("warn", `fonts: ${path.basename(file)} 5 MB'tan büyük; kopyalanmadı`);
          continue;
        }
        const bytes = await read(file);
        const sha = createHash("sha256").update(bytes).digest("hex");
        if (stored.has(sha)) continue;
        await input.api.client.assets.upload({
          brandId: input.brandId,
          kind: "font",
          source: "generated",
          file: new Blob([bytes.slice()], { type: fontMimeFor(file) ?? "font/ttf" }),
          filename: systemFontAssetName(family, file),
        });
        stored.add(sha);
        sent++;
      }
      if (sent > 0) {
        this.options.log(
          "info",
          `fonts: "${family}" fontunun ${sent} dosyası bulut worker'ı için markanın medyasına kopyalandı`,
        );
      }
    }
  }
}
