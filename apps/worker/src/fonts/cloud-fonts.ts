/**
 * The cloud worker's brand fonts (brand-fonts.ts): before a brand's post is drawn, the files of
 * every family the brand uses by name are put into a folder fontconfig reads (`/data/fonts` in
 * the image, `apps/worker/cloud/fonts.conf`), so Chromium finds the family by the same name as
 * CoreText does on the Mac — same CSS, same glyphs.
 *
 * Where the files come from (both are the brand's own assets, read with the worker token):
 * 1. fonts the Mac worker mirrored (`sistem-fontu--<family>--…`, mirror.ts);
 * 2. font files the owner put in the brand kit under the same family name.
 *
 * Files are kept under `<dir>/<brand id>/<asset id>.<ext>` (assets never change, so a file there
 * is never fetched again) and checked against the asset's SHA-256. When new files arrive the
 * fontconfig cache is refreshed and `onInstalled` runs (the shared renderer starts a fresh
 * Chromium: a running one may not see them). A family with no file anywhere is logged once; the
 * linter then reports it as `font-missing` and the post says the fallback was used, as on a Mac
 * without the font.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Asset, BrandKit } from "@studio/contract";
import { findExecutable } from "../video/ffmpeg.ts";
import {
  type BrandFontInput,
  type BrandFontProvider,
  familyKey,
  fontExtensionFor,
  MAX_FONT_FILE_BYTES,
  systemFontAssetPrefix,
} from "./brand-fonts.ts";

export interface CloudFontInstallerOptions {
  /** The folder fontconfig reads (`STUDIO_FONTS_DIR`, default `<state dir>/fonts`). */
  dir: string;
  log: (level: "info" | "warn", line: string) => void;
  /** After new files were written (the renderer's `recycle()`). */
  onInstalled?: (files: string[]) => void | Promise<void>;
  /** Refresh fontconfig's cache for `dir` (default: `fc-cache <dir>` when it is installed). */
  refreshCache?: (dir: string) => Promise<void>;
  /** How long one brand's lookup is reused (default 5 min: one container session). */
  ttlMs?: number;
  now?: () => number;
}

export interface CloudFontReport {
  /** Families used by name. */
  families: string[];
  /** Files written now. */
  installed: string[];
  /** Families with no file in the brand's media. */
  missing: string[];
}

interface FontSource {
  assetId: string;
  /** Known for listed assets; kit entries are not looked up one by one. */
  sha256?: string;
  /** The family it was found for (kit entry or mirrored file name). */
  family: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");

/** `fc-cache <dir>` (a no-op where fontconfig is not installed, e.g. on a Mac). */
export async function refreshFontconfigCache(dir: string): Promise<void> {
  const bin = findExecutable(["fc-cache"]);
  if (!bin) return;
  await new Promise<void>((resolve) => {
    execFile(bin, [dir], { timeout: 30_000 }, () => resolve());
  });
}

export class CloudFontInstaller implements BrandFontProvider {
  private readonly checked = new Map<string, { at: number; report: CloudFontReport }>();
  private readonly running = new Map<string, Promise<CloudFontReport>>();
  private readonly warned = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: CloudFontInstallerOptions) {
    this.now = options.now ?? Date.now;
  }

  async prepare(input: BrandFontInput): Promise<void> {
    try {
      await this.ensure(input);
    } catch (error) {
      input.signal?.throwIfAborted();
      this.options.log(
        "warn",
        `fonts: marka fontları hazırlanamadı (${(error as Error).message}); yedek font kullanılabilir`,
      );
    }
  }

  /** Install the brand's by-name families (cached per brand for `ttlMs`). */
  async ensure(input: BrandFontInput): Promise<CloudFontReport> {
    const families = [...new Set(input.context.manifest.systemFontFamilies)];
    if (families.length === 0) return { families, installed: [], missing: [] };
    const key = `${input.brandId}\n${families.map(familyKey).sort().join("\n")}`;
    const hit = this.checked.get(key);
    if (hit && this.now() - hit.at < (this.options.ttlMs ?? 5 * 60_000)) return hit.report;
    let p = this.running.get(key);
    if (!p) {
      p = this.install(input, families).finally(() => this.running.delete(key));
      this.running.set(key, p);
    }
    const report = await p;
    this.checked.set(key, { at: this.now(), report });
    return report;
  }

  private async install(input: BrandFontInput, families: string[]): Promise<CloudFontReport> {
    const { api, brandId, signal } = input;
    const init = signal ? { signal } : undefined;
    const wanted = new Map(families.map((f) => [familyKey(f), f]));
    const sources = new Map<string, FontSource>();

    // 1. The Mac's mirrored files, family by family.
    for (const family of families) {
      const prefix = systemFontAssetPrefix(family);
      const page = await api.client.assets.list(
        { brandId, kind: "font", q: prefix.replace(/-+$/, ""), limit: 100 },
        init,
      );
      for (const a of page.items as Asset[]) {
        if (a.deletedAt || !a.originalFilename?.startsWith(prefix)) continue;
        sources.set(a.id, { assetId: a.id, sha256: a.sha256, family });
      }
    }
    // 2. Font files of the kit under the same family name.
    const kit: BrandKit | null =
      input.kit?.kit ?? (await api.client.brandKits.get(brandId, init).catch(() => null));
    for (const f of kit?.fonts ?? []) {
      const family = wanted.get(familyKey(f.family));
      if (f.source !== "file" || !f.assetId || !family || sources.has(f.assetId)) continue;
      sources.set(f.assetId, { assetId: f.assetId, family });
    }

    const brandDir = path.join(this.options.dir, safe(brandId));
    await mkdir(brandDir, { recursive: true });
    const present = new Set(await readdir(brandDir).catch(() => [] as string[]));
    const found = new Set<string>();
    const installed: string[] = [];
    for (const src of sources.values()) {
      const already = [...present].find((name) => name.startsWith(`${safe(src.assetId)}.`));
      if (already) {
        found.add(familyKey(src.family));
        continue;
      }
      const { bytes, contentType } = await api.downloadAsset(src.assetId, {
        maxBytes: MAX_FONT_FILE_BYTES + 1024 * 1024,
        ...(signal ? { signal } : {}),
      });
      if (src.sha256) {
        const sha = createHash("sha256").update(bytes).digest("hex");
        if (sha !== src.sha256) {
          this.options.log("warn", `fonts: ${src.assetId} SHA-256 tutmuyor; kurulmadı`);
          continue;
        }
      }
      const file = path.join(
        brandDir,
        `${safe(src.assetId)}${fontExtensionFor(contentType, bytes)}`,
      );
      const tmp = `${file}.part`;
      await writeFile(tmp, bytes);
      await rename(tmp, file);
      installed.push(file);
      found.add(familyKey(src.family));
    }

    if (installed.length > 0) {
      await (this.options.refreshCache ?? refreshFontconfigCache)(this.options.dir).catch(
        () => undefined,
      );
      this.options.log(
        "info",
        `fonts: ${installed.length} marka fontu dosyası kuruldu (${families.join(", ")})`,
      );
      await this.options.onInstalled?.(installed);
    }
    const missing = families.filter((f) => !found.has(familyKey(f)));
    for (const family of missing) {
      const warnKey = `${brandId}\n${familyKey(family)}`;
      if (this.warned.has(warnKey)) continue;
      this.warned.add(warnKey);
      this.options.log(
        "warn",
        `fonts: "${family}" bu markanın medyasında yok (Mac'te yüklü bir font ya da Apple'ın kendi fontu); ` +
          "bulutta yedek font kullanılır. Mac'teki Studio açılınca kullanıcı fontları kendiliğinden " +
          "yüklenir; ya da font dosyasını marka kitine aynı adla ekleyin.",
      );
    }
    return { families, installed, missing };
  }
}
