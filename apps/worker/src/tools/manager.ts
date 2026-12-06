// The tool manager (contract tools.ts): status of every tool Studio uses on the Mac, and the
// installs / removals the `tool.install` / `tool.uninstall` jobs run. Everything runs on the Mac,
// so an install can be started from the Mac app, the iPhone or the chat alike.
//
// Rules: nothing downloads by itself (only a job installs); every download is verified
// (pinned SHA-256, the official channel's SHA-256, npm's sha512 integrity, Apple Developer ID team
// with `codesign`) before anything is unpacked or run; an install is built in `tools/.tmp/` and
// moved into place with a rename, then `tools/bin/<name>` is switched with a rename of a fresh
// symlink; a copy the Mac already has (Homebrew, PATH) is never installed over nor removed.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  type HostPlatform,
  hostPlatform,
  TOOL_MANIFEST,
  type ToolArch,
  type ToolId,
  type ToolManifestEntry,
  type ToolStatus,
  type ToolTarget,
  toolsBinDir,
  toolTarget,
} from "@studio/contract";
import { execFileCapped } from "../generate/code/runtime.ts";
import { downloadVerified, ToolVerifyError } from "./download.ts";
import { findSystemExecutable, isExecutableFile } from "./paths.ts";
import { minimalEnv, systemTar } from "./platform.ts";

export { ToolVerifyError };

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type ExecFn = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string; signal?: AbortSignal },
) => Promise<ExecResult>;

/** What Studio's copy of a tool is (`tools/<id>/current.json`). */
export interface InstallRecord {
  id: ToolId;
  version: string;
  /** Folder of this version (`tools/<id>/<version>`). */
  dir: string;
  /** `[path inside dir, name in tools/bin]`. */
  binaries: [string, string][];
  /** Extra files (whisper's model), absolute. */
  files?: string[];
  /** Fallback Node binary recorded for an `npm` launcher wrapper. */
  nodeExecutable?: string;
  source: string;
  sha256?: string;
  installedAt: string;
}

export interface ChromiumHooks {
  /** The headless shell revision the bundled playwright-core wants (null: unknown). */
  revision(): string | null;
  /** Where it is installed (Studio's browsers folder or Playwright's cache). */
  find(): { path: string; location: "studio" | "system" } | null;
  /** Install into Studio's browsers folder; progress 0..1. */
  install(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void>;
  /** Remove Studio's copy. */
  remove(): Promise<void>;
}

export interface PythonHooks {
  /** A Python 3.9+ already on the Mac (Homebrew / STUDIO_CODE_PYTHON; never the CLT stub). */
  systemPython(): Promise<{ python: string; version: string } | null>;
  /** The code engine's virtualenv is built and current. */
  ready(): Promise<boolean>;
  /** Build the code engine's virtualenv from `python` (pip installs from PyPI). */
  setup(python: string, signal: AbortSignal, log: (line: string) => void): Promise<void>;
  /** Drop the virtualenv (it pointed at Studio's Python, which is being removed). */
  remove(): Promise<void>;
}

export interface WhisperHooks {
  /** whisper-cli on the Mac (it cannot be installed in the app). */
  binary(): string | null;
  /** A ggml model the worker would use (any folder it searches). */
  model(): string | null;
}

export interface ToolManagerOptions {
  toolsDir: string;
  arch?: ToolArch;
  /** `process.platform` (tests pass "win32" to run the Windows branches on a Mac). */
  platform?: string;
  fetch?: typeof globalThis.fetch;
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  /** Node to run npm tools with (Electron in Node mode when packaged). */
  node?: { executable: string; shim?: string; args: string[]; env: Record<string, string> };
  chromium?: ChromiumHooks;
  python?: PythonHooks;
  whisper?: WhisperHooks;
  manifest?: readonly ToolManifestEntry[];
  /** Skip `codesign` (tests; never in the app). */
  skipSignatureCheck?: boolean;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface InstallContext {
  jobId: string;
  signal: AbortSignal;
  progress(value: number, message?: string): void;
}

interface Active {
  jobId: string;
  progress: number;
  message: string | null;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unquoteShellSingle(raw: string): string {
  return raw.replaceAll(`'\\''`, "'");
}

function parseWrapperFallbackNode(wrapperPath: string): string | null {
  try {
    const text = readFileSync(wrapperPath, "utf8");
    const m = /^FALLBACK_NODE='(.*)'$/m.exec(text);
    if (m?.[1] !== undefined) return unquoteShellSingle(m[1]);
    const legacy = /^exec env (?:[A-Za-z0-9_]+='(?:[^']|'\\'')*'\s+)*'((?:[^']|'\\'')+)'/m.exec(
      text,
    );
    if (legacy?.[1] !== undefined) return unquoteShellSingle(legacy[1]);
    return null;
  } catch {
    return null;
  }
}

function extractNodeShim(node: {
  executable: string;
  shim?: string;
  args: string[];
  env: Record<string, string>;
}): { fallbackExec: string; fallbackShim: string; extraArgs: string[] } {
  let fallbackShim = node.shim ?? node.env.STUDIO_NODE_SHIM ?? "";
  const extraArgs: string[] = [];
  for (let i = 0; i < node.args.length; i++) {
    const a = node.args[i] ?? "";
    if ((a.startsWith("--require=") || a.startsWith("-r=")) && a.includes("node-shim")) {
      if (!fallbackShim) fallbackShim = a.slice(a.indexOf("=") + 1);
      continue;
    }
    if ((a === "--require" || a === "-r") && node.args[i + 1]?.includes("node-shim")) {
      if (!fallbackShim) fallbackShim = node.args[i + 1] ?? "";
      i++;
      continue;
    }
    extraArgs.push(a);
  }
  return { fallbackExec: node.executable, fallbackShim, extraArgs };
}

export class ToolManager {
  readonly toolsDir: string;
  private readonly arch: ToolArch;
  private readonly platform: HostPlatform;
  /** The manifest key of this machine (null: no pinned builds for it). */
  private readonly target: ToolTarget | null;
  private readonly fetch: typeof globalThis.fetch;
  private readonly exec: ExecFn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly manifest: readonly ToolManifestEntry[];
  private readonly active = new Map<ToolId, Active>();
  private readonly failures = new Map<ToolId, string>();
  private readonly versionCache = new Map<string, { mtime: number; version: string | null }>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  constructor(private readonly o: ToolManagerOptions) {
    this.toolsDir = o.toolsDir;
    this.arch = o.arch ?? (process.arch === "arm64" ? "arm64" : "x64");
    this.platform = hostPlatform(o.platform ?? process.platform);
    this.target = toolTarget(this.platform, this.arch);
    this.fetch = o.fetch ?? globalThis.fetch.bind(globalThis);
    this.exec = o.exec ?? execFileCapped;
    this.env = o.env ?? process.env;
    this.manifest = o.manifest ?? TOOL_MANIFEST;
    this.now = o.now ?? (() => new Date());
    this.log = o.log ?? (() => {});
  }

  get binDir(): string {
    return toolsBinDir(this.toolsDir);
  }

  /** Called when a status changed (an install started, progressed or ended). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  entry(id: ToolId): ToolManifestEntry {
    const e = this.manifest.find((m) => m.id === id);
    if (!e) throw new Error(`bilinmeyen araç: ${id}`);
    return e;
  }

  // --- records ---------------------------------------------------------------------------------

  private recordFile(id: ToolId): string {
    return path.join(this.toolsDir, id, "current.json");
  }

  private resolvedNpmNode(r: InstallRecord): string | null {
    const envExec = this.env.STUDIO_NODE_EXECUTABLE?.trim();
    if (envExec) return envExec;
    if (typeof r.nodeExecutable === "string" && r.nodeExecutable.length > 0) {
      return r.nodeExecutable;
    }
    const firstRel = r.binaries[0]?.[0];
    if (!firstRel) return null;
    return parseWrapperFallbackNode(path.join(r.dir, firstRel));
  }

  /** Studio's copy, when its record is there and its binaries / files still exist. */
  record(id: ToolId): InstallRecord | null {
    try {
      const r = JSON.parse(readFileSync(this.recordFile(id), "utf8")) as InstallRecord;
      if (r.id !== id || typeof r.version !== "string" || !Array.isArray(r.binaries)) return null;
      for (const [rel] of r.binaries) {
        if (!isExecutableFile(path.join(r.dir, rel), this.platform)) return null;
      }
      for (const f of r.files ?? []) if (!existsSync(f)) return null;
      const manifestEntry = this.manifest.find((m) => m.id === id);
      if (manifestEntry?.kind === "npm") {
        const nodeBin = this.resolvedNpmNode(r);
        if (!nodeBin || !isExecutableFile(nodeBin, this.platform)) return null;
      }
      return r;
    } catch {
      return null;
    }
  }

  private brokenNpmNodeError(id: ToolId): string | null {
    const manifestEntry = this.manifest.find((m) => m.id === id);
    if (manifestEntry?.kind !== "npm") return null;
    try {
      const r = JSON.parse(readFileSync(this.recordFile(id), "utf8")) as InstallRecord;
      if (r.id !== id || typeof r.version !== "string" || !Array.isArray(r.binaries)) return null;
      const nodeBin = this.resolvedNpmNode(r);
      if (!nodeBin || !isExecutableFile(nodeBin, this.platform)) {
        return `Başlatıcı Node çalışma zamanı bulunamadı (${nodeBin ?? "bilinmiyor"}); aracı yeniden kurun.`;
      }
      return null;
    } catch {
      return null;
    }
  }

  // --- status ----------------------------------------------------------------------------------

  async statuses(): Promise<ToolStatus[]> {
    const out: ToolStatus[] = [];
    for (const e of this.manifest) out.push(await this.status(e.id));
    return out;
  }

  /** The first line's version-looking token of `<bin> <args>` (cached by path + mtime). */
  private async probeVersion(bin: string, args: readonly string[]): Promise<string | null> {
    if (args.length === 0) return null;
    let mtime = 0;
    try {
      mtime = (await stat(bin)).mtimeMs;
    } catch {
      return null;
    }
    const cached = this.versionCache.get(bin);
    if (cached && cached.mtime === mtime) return cached.version;
    let version: string | null = null;
    try {
      const res = await this.exec(bin, args, {
        timeoutMs: 8_000,
        env:
          this.platform === "win32"
            ? minimalEnv(this.env, this.platform, this.env.PATH ? { PATH: this.env.PATH } : {})
            : { PATH: this.env.PATH ?? "/usr/bin:/bin", HOME: this.env.HOME ?? "/tmp" },
      });
      const text = `${res.stdout}\n${res.stderr}`;
      version = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?)/.exec(text)?.[1] ?? null;
    } catch {
      version = null;
    }
    this.versionCache.set(bin, { mtime, version });
    return version;
  }

  async status(id: ToolId): Promise<ToolStatus> {
    return this.computeStatus(id, false);
  }

  private async computeStatus(id: ToolId, ignoreActive: boolean): Promise<ToolStatus> {
    const e = this.entry(id);
    const active = ignoreActive ? null : (this.active.get(id) ?? null);
    const brokenNpm = this.brokenNpmNodeError(id);
    const failure = this.failures.get(id) ?? brokenNpm;
    const base = {
      id,
      label: e.label,
      purpose: e.purpose,
      source: e.source,
      sourceUrl: e.sourceUrl,
      sizeBytes: this.sizeOf(e),
      targetVersion: e.kind === "pinned" ? e.version : null,
      optional: e.optional,
      progress: active ? active.progress : null,
      jobId: active?.jobId ?? null,
    };
    const finish = (s: {
      state: ToolStatus["state"];
      version: string | null;
      path: string | null;
      location: ToolStatus["location"];
      installable: boolean;
      removable: boolean;
      note: string | null;
    }): ToolStatus => {
      let state = s.state;
      if (active) state = "installing";
      else if (failure && (state === "missing" || state === "outdated")) state = "failed";
      return {
        ...base,
        ...s,
        state,
        note: active?.message ?? s.note,
        error: !active && state === "failed" ? failure : null,
      };
    };

    if (id === "chromium") {
      const hooks = this.o.chromium;
      const found = hooks?.find() ?? null;
      const revision = hooks?.revision() ?? null;
      return finish({
        state: found ? "installed" : "missing",
        version: revision,
        path: found?.path ?? null,
        location: found?.location ?? null,
        installable: Boolean(hooks) && !found,
        removable: found?.location === "studio",
        note: hooks ? null : "Bu worker Chromium kuramıyor.",
      });
    }

    const unsupported = e.unsupported?.[this.platform];
    if (unsupported) {
      return finish({
        state: "missing",
        version: null,
        path: null,
        location: null,
        installable: false,
        removable: false,
        note: unsupported,
      });
    }

    if (id === "python") {
      const rec = this.record(id);
      const managedPython = rec ? path.join(rec.dir, rec.binaries[0]?.[0] ?? "") : null;
      const system = rec ? null : ((await this.o.python?.systemPython()) ?? null);
      const ready = (await this.o.python?.ready()) ?? false;
      const pythonPath = managedPython ?? system?.python ?? null;
      const outdated = rec !== null && e.version !== null && rec.version !== e.version;
      return finish({
        state: !pythonPath ? "missing" : !ready ? "missing" : outdated ? "outdated" : "installed",
        version: rec?.version ?? system?.version ?? null,
        path: pythonPath,
        location: rec ? "studio" : system ? "system" : null,
        installable: Boolean(this.o.python) && (!ready || outdated || rec !== null),
        removable: rec !== null,
        note:
          pythonPath && !ready
            ? "Python var; kod motorunun paketleri (Pillow, numpy, OpenCV, skia) PyPI'dan kurulacak."
            : null,
      });
    }

    if (id === "whisper") {
      const bin =
        this.o.whisper?.binary() ?? findSystemExecutable(e.commands, this.env, this.platform);
      const rec = this.record(id);
      const model = rec?.files?.[0] ?? this.o.whisper?.model() ?? null;
      return finish({
        state: bin && model ? "installed" : "missing",
        version: bin ? await this.probeVersion(bin, []) : null,
        path: bin,
        location: bin ? "system" : null,
        installable: Boolean(bin) && !model && Boolean(e.extra),
        removable: rec !== null,
        note: !bin
          ? (e.note ?? null)
          : !model
            ? `whisper-cli var, model yok: ${e.extra?.label ?? "model"} indirilebilir (Hugging Face).`
            : null,
      });
    }

    const rec = this.record(id);
    if (rec) {
      const bin = path.join(rec.dir, rec.binaries[0]?.[0] ?? "");
      const outdated = e.kind === "pinned" && e.version !== null && rec.version !== e.version;
      return finish({
        state: outdated ? "outdated" : "installed",
        version: rec.version,
        path: bin,
        location: "studio",
        installable: e.kind !== "none",
        removable: true,
        note: null,
      });
    }
    const system = findSystemExecutable(e.commands, this.env, this.platform);
    if (system) {
      return finish({
        state: "installed",
        version: await this.probeVersion(system, e.versionArgs),
        path: system,
        location: "system",
        installable: false,
        removable: false,
        note: "Mac'te zaten kurulu; Studio onun yerine kurmaz.",
      });
    }
    return finish({
      state: "missing",
      version: null,
      path: null,
      location: null,
      installable: e.kind !== "none" && this.installableHere(e),
      removable: Boolean(brokenNpm),
      note: e.kind === "none" ? (e.note ?? null) : null,
    });
  }

  private installableHere(e: ToolManifestEntry): boolean {
    if (e.kind === "pinned") return Boolean(this.target && e.artifacts?.[this.target]);
    if (e.kind === "npm") return Boolean(this.o.node);
    return true;
  }

  private sizeOf(e: ToolManifestEntry): number | null {
    if (e.kind === "pinned")
      return (this.target ? e.artifacts?.[this.target]?.size : undefined) ?? e.sizeBytes;
    if (e.id === "whisper") return e.extra?.size ?? e.sizeBytes;
    return e.sizeBytes;
  }

  // --- install ---------------------------------------------------------------------------------

  async install(
    id: ToolId,
    ctx: InstallContext,
    options: { update?: boolean } = {},
  ): Promise<{ tool: ToolStatus; message: string }> {
    const entry = this.entry(id);
    if (this.active.has(id)) throw new Error(`${entry.label} zaten kuruluyor.`);
    this.active.set(id, { jobId: ctx.jobId, progress: 0, message: null });
    this.changed();
    let attempted = false;
    try {
      const before = await this.computeStatus(id, true);
      if (before.location === "system" && before.state === "installed" && id !== "python") {
        return { tool: before, message: `${before.label} Mac'te zaten kurulu (${before.path}).` };
      }
      if (before.state === "installed" && before.location === "studio" && !options.update) {
        return { tool: before, message: `${before.label} zaten kurulu (${before.version}).` };
      }
      if (!before.installable && before.state !== "outdated") {
        throw new Error(before.note ?? `${before.label} uygulama içinden kurulamaz.`);
      }
      attempted = true;
      this.failures.delete(id);
      const message = await this.perform(id, ctx, options);
      this.active.delete(id);
      this.changed();
      return { tool: await this.status(id), message };
    } catch (error) {
      this.active.delete(id);
      if (attempted && !ctx.signal.aborted) this.failures.set(id, messageOf(error));
      this.changed();
      throw error;
    } finally {
      if (this.active.has(id)) {
        this.active.delete(id);
        this.changed();
      }
    }
  }

  private report(id: ToolId, ctx: InstallContext, value: number, message: string): void {
    const a = this.active.get(id);
    const clamped = Math.max(0, Math.min(1, value));
    if (a) {
      a.progress = clamped;
      a.message = message;
    }
    ctx.progress(clamped, message);
    this.changed();
  }

  private async perform(
    id: ToolId,
    ctx: InstallContext,
    options: { update?: boolean },
  ): Promise<string> {
    const e = this.entry(id);
    await mkdir(path.join(this.toolsDir, ".tmp"), { recursive: true });
    const tmp = path.join(this.toolsDir, ".tmp", `${id}-${randomBytes(6).toString("hex")}`);
    await mkdir(tmp, { recursive: true });
    try {
      switch (e.kind) {
        case "pinned":
          if (id === "python") return await this.installPython(e, tmp, ctx, options);
          return await this.installPinned(e, tmp, ctx);
        case "claude-channel":
          return await this.installClaude(e, tmp, ctx);
        case "npm":
          return await this.installNpm(e, tmp, ctx);
        case "playwright":
          return await this.installChromium(ctx);
        case "none":
          if (id === "whisper") return await this.installWhisperModel(e, tmp, ctx);
          throw new Error(e.note ?? `${e.label} uygulama içinden kurulamaz.`);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  private downloadProgress(id: ToolId, ctx: InstallContext, label: string, share = 0.8) {
    return (received: number, total: number | null) => {
      const mb = (received / 1_000_000).toFixed(0);
      const fraction = total ? received / total : 0;
      this.report(
        id,
        ctx,
        fraction * share,
        total
          ? `${label} indiriliyor… ${mb}/${(total / 1_000_000).toFixed(0)} MB`
          : `${label} indiriliyor… ${mb} MB`,
      );
    };
  }

  private async extract(archive: string, into: string, signal: AbortSignal): Promise<void> {
    await mkdir(into, { recursive: true });
    // bsdtar (macOS' own /usr/bin/tar, Windows' own System32\tar.exe) reads zip and tar.gz
    // alike; never a shell.
    const res = await this.exec(systemTar(this.platform, this.env), ["-xf", archive, "-C", into], {
      timeoutMs: 300_000,
      signal,
    });
    if (res.code !== 0) throw new Error(`arşiv açılamadı: ${res.stderr.trim().slice(-300)}`);
  }

  /** Apple Developer ID check of a downloaded binary: valid Apple-anchored signature of the expected team. */
  private async checkSignature(file: string, teamId: string | undefined): Promise<void> {
    if (this.o.skipSignatureCheck) return;
    // No `codesign` on Windows: a Windows download is verified by its pinned / published SHA-256.
    if (this.platform === "win32") return;
    if (teamId && !/^[A-Z0-9]{10}$/.test(teamId)) {
      throw new ToolVerifyError(`geçersiz Apple Team ID (${teamId}); kurulmadı`);
    }
    const req = teamId
      ? `anchor apple generic and certificate leaf[subject.OU] = "${teamId}"`
      : "anchor apple generic";
    const verify = await this.exec(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", `-R=${req}`, file],
      { timeoutMs: 60_000 },
    );
    if (verify.code !== 0) {
      throw new ToolVerifyError(
        `imza doğrulanamadı (${path.basename(file)}): ${verify.stderr.trim().slice(-200)}; kurulmadı`,
      );
    }
  }

  /** Drop the quarantine flag of what we downloaded and verified ourselves (best effort). */
  private async unquarantine(dir: string): Promise<void> {
    if (this.platform === "win32") return;
    try {
      await this.exec("/usr/bin/xattr", ["-dr", "com.apple.quarantine", dir], {
        timeoutMs: 60_000,
      });
    } catch {
      // nothing to remove, or no xattr: Node's downloads are not quarantined anyway
    }
  }

  /** Runs `<bin> <versionArgs>`; a binary that does not start is not installed. */
  private async smoke(bin: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
    if (args.length === 0) return;
    const res = await this.exec(bin, args, {
      timeoutMs: 60_000,
      env: env ?? minimalEnv(this.env, this.platform),
    });
    if (res.code !== 0) {
      throw new Error(
        `${path.basename(bin)} çalışmadı (çıkış ${res.code}): ${(res.stderr || res.stdout).trim().slice(-300)}`,
      );
    }
  }

  /**
   * Move a built folder into `tools/<id>/<version>` (rename), point `tools/bin` at its binaries
   * (a fresh symlink renamed over the old one), record it, and drop older versions.
   */
  private async commit(
    id: ToolId,
    version: string,
    built: string,
    binaries: [string, string][],
    extra: Pick<InstallRecord, "source" | "sha256" | "files" | "nodeExecutable">,
  ): Promise<InstallRecord> {
    const toolRoot = path.join(this.toolsDir, id);
    const dir = path.join(toolRoot, version);
    await mkdir(toolRoot, { recursive: true });
    const previous = this.record(id);
    if (existsSync(dir)) {
      const aside = path.join(this.toolsDir, ".tmp", `${id}-old-${randomBytes(4).toString("hex")}`);
      await rename(dir, aside);
      await rm(aside, { recursive: true, force: true });
    }
    await rename(built, dir);
    await mkdir(this.binDir, { recursive: true });
    for (const [rel, name] of binaries) {
      const target = path.join(this.binDir, name);
      const tmpLink = `${target}.tmp-${randomBytes(4).toString("hex")}`;
      if (this.platform === "win32") {
        // Symlinks need Developer Mode or admin rights on Windows: a hard link (same volume),
        // else a copy. `removeLinksInto` finds them by the record's binary names.
        try {
          await link(path.join(dir, rel), tmpLink);
        } catch {
          await copyFile(path.join(dir, rel), tmpLink);
        }
      } else {
        await symlink(path.join(dir, rel), tmpLink);
      }
      await rename(tmpLink, target);
    }
    // A binary the previous version had and this one does not.
    for (const [, name] of previous?.binaries ?? []) {
      if (!binaries.some(([, n]) => n === name))
        await rm(path.join(this.binDir, name), { force: true });
    }
    const record: InstallRecord = {
      id,
      version,
      dir,
      binaries,
      ...extra,
      installedAt: this.now().toISOString(),
    };
    const recTmp = `${this.recordFile(id)}.${randomUUID()}.tmp`;
    await writeFile(recTmp, `${JSON.stringify(record, null, 2)}\n`);
    await rename(recTmp, this.recordFile(id));
    for (const name of await readdir(toolRoot)) {
      if (
        name === version ||
        name === "current.json" ||
        name.startsWith("current.json.") ||
        name === "models"
      )
        continue;
      await rm(path.join(toolRoot, name), { recursive: true, force: true });
    }
    return record;
  }

  private async installPinned(
    e: ToolManifestEntry,
    tmp: string,
    ctx: InstallContext,
    last = true,
  ): Promise<string> {
    const artifact = this.target ? e.artifacts?.[this.target] : undefined;
    if (!artifact || !e.version) {
      const where =
        this.platform === "win32"
          ? `bu bilgisayar (${this.target ?? this.arch})`
          : `bu Mac (${this.arch})`;
      throw new Error(`${e.label} ${where} için yok.`);
    }
    const file = path.join(tmp, `download.${artifact.archive}`);
    this.log(`${e.id}: ${artifact.url}`);
    await downloadVerified(
      artifact.url,
      file,
      { sha256: artifact.sha256, size: artifact.size },
      {
        fetch: this.fetch,
        signal: ctx.signal,
        onProgress: this.downloadProgress(e.id, ctx, e.label),
      },
    );
    this.report(e.id, ctx, 0.82, "Doğrulandı, açılıyor…");
    const root = path.join(tmp, "root");
    const binaries: [string, string][] = artifact.binaries.map(([a, b]) => [a, b]);
    if (artifact.archive === "exe") {
      // A bare program (cloudflared on Windows): the download is the first binary itself.
      const first = binaries[0]?.[0];
      if (!first) throw new Error(`${e.label}: çalıştırılacak dosya tanımlı değil`);
      await mkdir(path.dirname(path.join(root, first)), { recursive: true });
      await rename(file, path.join(root, first));
    } else {
      await this.extract(file, root, ctx.signal);
    }
    const teamId = this.target ? e.teamId?.[this.target] : undefined;
    for (const [rel] of binaries) {
      const bin = path.join(root, rel);
      if (!isExecutableFile(bin, this.platform) && existsSync(bin)) await chmod(bin, 0o755);
      if (!isExecutableFile(bin, this.platform)) throw new Error(`arşivde ${rel} yok`);
      if (teamId) await this.checkSignature(bin, teamId);
    }
    await this.unquarantine(root);
    this.report(e.id, ctx, 0.9, "Deneniyor…");
    const first = binaries[0];
    if (first) await this.smoke(path.join(root, first[0]), e.versionArgs);
    await this.commit(e.id, e.version, root, binaries, {
      source: artifact.url,
      sha256: artifact.sha256,
    });
    if (last) this.report(e.id, ctx, 1, "Kuruldu");
    return `${e.label} ${e.version} kuruldu.`;
  }

  private async installPython(
    e: ToolManifestEntry,
    tmp: string,
    ctx: InstallContext,
    options: { update?: boolean },
  ): Promise<string> {
    const hooks = this.o.python;
    if (!hooks) throw new Error("Bu worker kod motorunu kuramıyor.");
    let rec = this.record("python");
    const system = rec ? null : await hooks.systemPython();
    const needsDownload = options.update || (rec ? rec.version !== e.version : system === null);
    if (needsDownload) {
      await this.installPinned(e, tmp, ctx, false);
      rec = this.record("python");
    }
    const python = rec ? path.join(rec.dir, rec.binaries[0]?.[0] ?? "") : system?.python;
    if (!python) throw new Error("Python kurulamadı.");
    this.report(
      "python",
      ctx,
      needsDownload ? 0.92 : 0.1,
      "Kod motorunun paketleri kuruluyor (PyPI)…",
    );
    await hooks.setup(python, ctx.signal, (line) => {
      this.log(`python: ${line}`);
      const a = this.active.get("python");
      if (a) this.report("python", ctx, Math.min(0.98, a.progress + 0.02), `Paketler: ${line}`);
    });
    this.report("python", ctx, 1, "Kuruldu");
    return needsDownload
      ? `Python ${e.version} ve kod motorunun paketleri kuruldu.`
      : "Kod motorunun paketleri Mac'teki Python ile kuruldu.";
  }

  private async getJson(url: string, signal: AbortSignal): Promise<unknown> {
    const res = await this.fetch(url, { signal });
    if (!res.ok) throw new Error(`okunamadı (HTTP ${res.status}): ${url}`);
    return res.json();
  }

  private async getText(url: string, signal: AbortSignal): Promise<string> {
    const res = await this.fetch(url, { signal });
    if (!res.ok) throw new Error(`okunamadı (HTTP ${res.status}): ${url}`);
    return (await res.text()).trim();
  }

  /** Claude Code the way https://claude.ai/install.sh does it: channel → manifest → binary. */
  private async installClaude(
    e: ToolManifestEntry,
    tmp: string,
    ctx: InstallContext,
  ): Promise<string> {
    const base = e.channelUrl;
    if (!base) throw new Error("Claude Code'un kanal adresi yok.");
    const version = await this.getText(`${base}/stable`, ctx.signal);
    if (!SEMVER.test(version))
      throw new ToolVerifyError("Claude Code kanalı geçersiz sürüm döndü.");
    // Anthropic's channel names its builds like the manifest keys (darwin-arm64, win32-x64 …).
    const platform = this.target;
    if (!platform) throw new Error(`Claude Code bu bilgisayar (${this.arch}) için yok.`);
    const exe = this.platform === "win32" ? "claude.exe" : "claude";
    const manifest = (await this.getJson(`${base}/${version}/manifest.json`, ctx.signal)) as {
      platforms?: Record<string, { checksum?: unknown; size?: unknown }>;
    };
    const entry = manifest.platforms?.[platform];
    const checksum = typeof entry?.checksum === "string" ? entry.checksum : "";
    const size = typeof entry?.size === "number" ? entry.size : undefined;
    if (!/^[a-f0-9]{64}$/.test(checksum)) {
      throw new ToolVerifyError(`Claude Code sürüm listesinde ${platform} yok.`);
    }
    const root = path.join(tmp, "root");
    await mkdir(root, { recursive: true });
    const bin = path.join(root, exe);
    const url = `${base}/${version}/${platform}/${exe}`;
    this.log(`claude: ${url}`);
    await downloadVerified(
      url,
      bin,
      { sha256: checksum, ...(size !== undefined ? { size } : {}) },
      {
        fetch: this.fetch,
        signal: ctx.signal,
        onProgress: this.downloadProgress("claude", ctx, e.label),
      },
    );
    await chmod(bin, 0o755);
    this.report("claude", ctx, 0.85, "İmza doğrulanıyor…");
    await this.checkSignature(bin, e.teamId?.[platform]);
    await this.unquarantine(root);
    await this.smoke(
      bin,
      e.versionArgs,
      this.platform === "win32"
        ? minimalEnv(this.env, this.platform, { DISABLE_AUTOUPDATER: "1" })
        : { PATH: "/usr/bin:/bin", HOME: this.env.HOME ?? "/tmp", DISABLE_AUTOUPDATER: "1" },
    );
    await this.commit("claude", version, root, [[exe, exe]], {
      source: url,
      sha256: checksum,
    });
    this.report("claude", ctx, 1, "Kuruldu");
    return `Claude Code ${version} kuruldu. Ayarlar → Yapay zekâ'dan Claude'a giriş yap.`;
  }

  /** An npm package with a self-contained bundle (Gemini CLI): tarball + integrity + launcher. */
  private async installNpm(
    e: ToolManifestEntry,
    tmp: string,
    ctx: InstallContext,
  ): Promise<string> {
    const node = this.o.node;
    if (!node || !e.npmPackage) throw new Error(`${e.label} için Node yok.`);
    const meta = (await this.getJson(
      `https://registry.npmjs.org/${e.npmPackage.replace("/", "%2f")}/latest`,
      ctx.signal,
    )) as {
      version?: unknown;
      bin?: unknown;
      dist?: { tarball?: unknown; integrity?: unknown };
      dependencies?: Record<string, string>;
    };
    const version = typeof meta.version === "string" ? meta.version : "";
    const tarball = typeof meta.dist?.tarball === "string" ? meta.dist.tarball : "";
    const integrity = typeof meta.dist?.integrity === "string" ? meta.dist.integrity : "";
    if (!SEMVER.test(version) || !tarball.startsWith("https://registry.npmjs.org/") || !integrity) {
      throw new ToolVerifyError(`${e.label}: npm kaydı beklenen biçimde değil.`);
    }
    if (meta.dependencies && Object.keys(meta.dependencies).length > 0) {
      throw new Error(
        `${e.label} ${version} artık tek parça değil (bağımlılıkları var); kurulmadı.`,
      );
    }
    const command = e.commands[0] ?? e.id;
    const binMap =
      meta.bin && typeof meta.bin === "object" ? (meta.bin as Record<string, unknown>) : null;
    const binRel =
      typeof meta.bin === "string"
        ? meta.bin
        : binMap
          ? typeof binMap[command] === "string"
            ? (binMap[command] as string)
            : Object.values(binMap).find((v): v is string => typeof v === "string")
          : undefined;
    if (
      typeof binRel !== "string" ||
      !binRel.trim() ||
      path.isAbsolute(binRel) ||
      binRel.includes("..")
    ) {
      throw new ToolVerifyError(`${e.label}: çalıştırılacak dosya bulunamadı.`);
    }
    const file = path.join(tmp, "package.tgz");
    await downloadVerified(
      tarball,
      file,
      { integrity },
      {
        fetch: this.fetch,
        signal: ctx.signal,
        onProgress: this.downloadProgress(e.id, ctx, e.label),
      },
    );
    this.report(e.id, ctx, 0.82, "Doğrulandı, açılıyor…");
    const root = path.join(tmp, "root");
    await this.extract(file, root, ctx.signal);
    const pkgDir = path.join(root, "package");
    const entry = path.resolve(pkgDir, binRel);
    if (!existsSync(entry)) throw new Error(`paketin içinde ${binRel} yok`);
    const realPkgDir = await realpath(pkgDir);
    const realEntry = await realpath(entry);
    if (!realEntry.startsWith(realPkgDir + path.sep)) {
      throw new ToolVerifyError(`${e.label}: çalıştırılacak dosya paket dizininin dışına çıkıyor.`);
    }
    const cleanRel = path.relative(realPkgDir, realEntry);
    const smokeEnv =
      this.platform === "win32"
        ? { ...minimalEnv(this.env, this.platform), HOME: tmp, ...node.env }
        : {
            PATH: "/usr/bin:/bin",
            HOME: tmp,
            ...node.env,
          };
    await this.smoke(node.executable, [...node.args, realEntry, ...e.versionArgs], smokeEnv);
    // The launcher runs the bundle with Studio's current Node (resolved dynamically via env if Studio.app moved).
    const finalEntry = path.join(this.toolsDir, e.id, version, "package", cleanRel);
    const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    const { fallbackExec, fallbackShim, extraArgs } = extractNodeShim(node);
    const staticEnvLines = Object.entries(node.env)
      .filter(([k]) => k !== "STUDIO_NODE_EXECUTABLE" && k !== "STUDIO_NODE_SHIM")
      .map(([k, v]) => `export ${k}=${q(v)}`);
    const extraArgTokens = extraArgs.length > 0 ? ` ${extraArgs.map(q).join(" ")}` : "";
    const shDefault = (envVar: string, fallbackVar: string) => `\${${envVar}:-$${fallbackVar}}`;
    const launcher = [
      "#!/bin/sh",
      `# Studio: ${e.npmPackage}@${version} (${tarball})`,
      ...staticEnvLines,
      `FALLBACK_NODE=${q(fallbackExec)}`,
      `FALLBACK_SHIM=${q(fallbackShim)}`,
      `NODE_BIN="${shDefault("STUDIO_NODE_EXECUTABLE", "FALLBACK_NODE")}"`,
      `SHIM="${shDefault("STUDIO_NODE_SHIM", "FALLBACK_SHIM")}"`,
      'if [ -n "$SHIM" ] && [ -f "$SHIM" ]; then',
      `  exec "$NODE_BIN" --require "$SHIM"${extraArgTokens} ${q(finalEntry)} "$@"`,
      "fi",
      `exec "$NODE_BIN"${extraArgTokens} ${q(finalEntry)} "$@"`,
      "",
    ].join("\n");
    if (this.platform === "win32") {
      // Windows: a `.cmd` launcher. Studio never runs it through cmd.exe: the worker reads the
      // quoted entry out of it and runs that with its own Node (tools/platform.ts); the Node
      // line is for a terminal. Absolute paths, so the hard link / copy in tools/bin works.
      const name = `${command}.cmd`;
      const shimArgs = [...(fallbackShim ? ["--require", fallbackShim] : []), ...extraArgs];
      const quote = (s: string) => `"${s.replaceAll('"', "")}"`;
      const cmd = [
        "@echo off",
        `rem Studio: ${e.npmPackage}@${version} (${tarball})`,
        ...Object.entries(node.env)
          .filter(([k]) => /^[A-Z0-9_]+$/.test(k))
          .map(([k, v]) => `set "${k}=${v.replaceAll('"', "")}"`),
        `${[quote(fallbackExec), ...shimArgs.map(quote), quote(finalEntry)].join(" ")} %*`,
        "",
      ].join("\r\n");
      await writeFile(path.join(root, name), cmd);
      await this.commit(e.id, version, root, [[name, name]], {
        source: tarball,
        nodeExecutable: fallbackExec,
      });
      this.report(e.id, ctx, 1, "Kuruldu");
      return `${e.label} ${version} kuruldu.`;
    }
    await writeFile(path.join(root, command), launcher, { mode: 0o755 });
    await this.commit(e.id, version, root, [[command, command]], {
      source: tarball,
      nodeExecutable: fallbackExec,
    });
    this.report(e.id, ctx, 1, "Kuruldu");
    return `${e.label} ${version} kuruldu.`;
  }

  private async installChromium(ctx: InstallContext): Promise<string> {
    const hooks = this.o.chromium;
    if (!hooks) throw new Error("Bu worker Chromium kuramıyor.");
    this.report("chromium", ctx, 0, "Chromium indiriliyor…");
    await hooks.install(
      (fraction) =>
        this.report(
          "chromium",
          ctx,
          fraction,
          `Chromium indiriliyor… %${Math.round(fraction * 100)}`,
        ),
      ctx.signal,
    );
    if (!hooks.find()) throw new Error("Chromium kurulumu bitti ama tarayıcı bulunamadı.");
    this.report("chromium", ctx, 1, "Kuruldu");
    return `Chromium (sürüm ${hooks.revision() ?? "?"}) kuruldu.`;
  }

  private async installWhisperModel(
    e: ToolManifestEntry,
    tmp: string,
    ctx: InstallContext,
  ): Promise<string> {
    const extra = e.extra;
    if (!extra) throw new Error(e.note ?? "whisper.cpp kurulamaz.");
    const bin =
      this.o.whisper?.binary() ?? findSystemExecutable(e.commands, this.env, this.platform);
    if (!bin) throw new Error(e.note ?? "whisper.cpp kurulamaz.");
    const root = path.join(tmp, "root");
    await mkdir(path.join(root, "models"), { recursive: true });
    const file = path.join(root, "models", extra.name);
    await downloadVerified(
      extra.url,
      file,
      { sha256: extra.sha256, size: extra.size },
      {
        fetch: this.fetch,
        signal: ctx.signal,
        onProgress: this.downloadProgress(e.id, ctx, extra.label, 0.98),
      },
    );
    const finalFile = path.join(this.toolsDir, e.id, "models-v1", "models", extra.name);
    await this.commit(e.id, "models-v1", root, [], {
      source: extra.url,
      sha256: extra.sha256,
      files: [finalFile],
    });
    this.report(e.id, ctx, 1, "Model indirildi");
    return `${extra.label} indirildi; Reels altyazıları yerelde yazılabilir.`;
  }

  // --- uninstall -------------------------------------------------------------------------------

  async uninstall(id: ToolId, ctx: InstallContext): Promise<{ tool: ToolStatus; message: string }> {
    const entry = this.entry(id);
    if (this.active.has(id)) throw new Error(`${entry.label} şu an kuruluyor.`);
    const label = entry.label;
    this.active.set(id, { jobId: ctx.jobId, progress: 0, message: "Kaldırılıyor…" });
    this.changed();
    try {
      if (id === "chromium") {
        const found = this.o.chromium?.find();
        if (found?.location !== "studio") throw new Error("Studio'nun kendi Chromium kopyası yok.");
        await this.o.chromium?.remove();
      } else {
        const rec = this.record(id);
        const root = path.join(this.toolsDir, id);
        if (!rec && !existsSync(root)) throw new Error(`Studio'nun kendi ${label} kopyası yok.`);
        if (id === "python") await this.o.python?.remove();
        await this.removeLinksInto(root, rec);
        const aside = path.join(
          this.toolsDir,
          ".tmp",
          `${id}-rm-${randomBytes(4).toString("hex")}`,
        );
        await mkdir(path.dirname(aside), { recursive: true });
        await rename(root, aside);
        await rm(aside, { recursive: true, force: true });
      }
      this.failures.delete(id);
      this.active.delete(id);
      this.changed();
      ctx.progress(1, "Kaldırıldı");
      return { tool: await this.status(id), message: `Studio'nun ${label} kopyası kaldırıldı.` };
    } finally {
      if (this.active.has(id)) {
        this.active.delete(id);
        this.changed();
      }
    }
  }

  /** Remove every `tools/bin` symlink that points into `root`. */
  private async removeLinksInto(root: string, rec: InstallRecord | null = null): Promise<void> {
    if (this.platform === "win32") {
      // Hard links / copies (see `commit`): the record names them.
      for (const [, name] of rec?.binaries ?? []) {
        await rm(path.join(this.binDir, name), { force: true });
      }
      return;
    }
    let names: string[] = [];

    try {
      names = await readdir(this.binDir);
    } catch {
      return;
    }
    for (const name of names) {
      const link = path.join(this.binDir, name);
      try {
        if (!(await lstat(link)).isSymbolicLink()) continue;
        const target = path.resolve(this.binDir, await readlink(link));
        if (target.startsWith(`${root}${path.sep}`)) await rm(link, { force: true });
      } catch {
        // gone meanwhile
      }
    }
  }

  /** Leftovers of an interrupted install (`tools/.tmp`), removed at start. */
  cleanLeftovers(): void {
    try {
      for (const name of readdirSync(path.join(this.toolsDir, ".tmp"))) {
        void rm(path.join(this.toolsDir, ".tmp", name), { recursive: true, force: true });
      }
    } catch {
      // none
    }
  }
}
