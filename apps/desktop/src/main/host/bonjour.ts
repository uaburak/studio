// Advertises the LAN gateway as `_studio._tcp` (TXT: name, api, pairing, id, addr, port) so
// phones on the same network find the Mac (StudioKit `StudioBrowser`). Uses macOS's own
// `dns-sd -R`, which registers with mDNSResponder for as long as it runs — the same
// registration the AppKit app makes with DNSServiceRegister.
//
// Windows has neither `dns-sd` nor mDNSResponder by default: `BonjourServiceAdvertiser` answers
// mDNS in-process with the `bonjour-service` package (pure JavaScript, same service type and TXT).
import { type ChildProcess, spawn } from "node:child_process";
import { Bonjour, type Service } from "bonjour-service";

export const SERVICE_TYPE = "_studio._tcp";
/** TXT `api`: must match `LAN_API_VERSION` (contract) / `StudioBrowser.supportedAPIVersion`. */
export const LAN_API_VERSION = "1";

export interface AdvertiseInput {
  name: string;
  port: number;
  macId: string | null;
  addresses: string[];
}

/** TXT entries in a stable order (values cut to 255 bytes like the Swift version). */
export function txtRecord(input: AdvertiseInput): string[] {
  const entries: [string, string][] = [
    ["name", input.name],
    ["api", LAN_API_VERSION],
    ["pairing", "required"],
    ["addr", input.addresses.slice(0, 4).join(",")],
    ["port", String(input.port)],
  ];
  if (input.macId) entries.push(["id", input.macId]);
  return entries.map(([key, value]) => {
    const bytes = Buffer.from(value, "utf8").subarray(0, 255).toString("utf8");
    return `${key}=${bytes}`;
  });
}

export function dnsSdArguments(input: AdvertiseInput): string[] {
  return [
    "-R",
    input.name.slice(0, 63),
    SERVICE_TYPE,
    "local",
    String(input.port),
    ...txtRecord(input),
  ];
}

export interface Advertiser {
  readonly isAdvertising: boolean;
  start(input: AdvertiseInput): void;
  stop(): void;
}

export class DnsSdAdvertiser implements Advertiser {
  private child: ChildProcess | undefined;

  get isAdvertising(): boolean {
    return this.child !== undefined && this.child.exitCode === null;
  }

  start(input: AdvertiseInput): void {
    this.stop();
    try {
      const child = spawn("/usr/bin/dns-sd", dnsSdArguments(input), { stdio: "ignore" });
      child.once("exit", () => {
        if (this.child === child) this.child = undefined;
      });
      child.once("error", () => {
        if (this.child === child) this.child = undefined;
      });
      this.child = child;
    } catch {
      this.child = undefined;
    }
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null) child.kill("SIGTERM");
  }
}

/** `txtRecord` as the key → value object `bonjour-service` takes. */
export function txtObject(input: AdvertiseInput): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of txtRecord(input)) {
    const at = entry.indexOf("=");
    out[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return out;
}

/** What `BonjourServiceAdvertiser` publishes (`_studio._tcp`, the same TXT as `dns-sd -R`). */
export function bonjourServiceConfig(input: AdvertiseInput) {
  return {
    name: input.name.slice(0, 63),
    type: SERVICE_TYPE.replace(/^_/, "").replace(/\._tcp$/, ""),
    protocol: "tcp" as const,
    port: input.port,
    txt: txtObject(input),
  };
}

/** Windows (no `dns-sd`): mDNS answered in this process by `bonjour-service`. */
export class BonjourServiceAdvertiser implements Advertiser {
  private bonjour: Bonjour | undefined;
  private service: Service | undefined;

  get isAdvertising(): boolean {
    return this.service !== undefined && !this.service.destroyed;
  }

  start(input: AdvertiseInput): void {
    this.stop();
    try {
      this.bonjour = new Bonjour();
      const service = this.bonjour.publish(bonjourServiceConfig(input));
      service.on("error", () => {
        if (this.service === service) this.service = undefined;
      });
      this.service = service;
    } catch {
      this.stop();
    }
  }

  stop(): void {
    const bonjour = this.bonjour;
    this.bonjour = undefined;
    this.service = undefined;
    if (!bonjour) return;
    try {
      bonjour.unpublishAll(() => bonjour.destroy());
    } catch {
      // already closed
    }
  }
}

/** The advertiser of this platform. */
export function platformAdvertiser(platform: string = process.platform): Advertiser {
  return platform === "win32" ? new BonjourServiceAdvertiser() : new DnsSdAdvertiser();
}
