// A small S3 client for R2's S3-compatible API (AWS Signature Version 4, node:crypto only).
// Used only when the owner provides an R2 API token (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY in the environment); much faster than one wrangler process per object.
// Credentials are read from the environment and never printed.
import { createHash, createHmac } from "node:crypto";
import { MigrationError } from "./util.mjs";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** RFC 3986 encoding as SigV4 wants it (unreserved characters stay, `/` optionally). */
export function uriEncode(text, keepSlash) {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlash && ch === "/")) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/**
 * Signs a request. `path` is the raw (unencoded) path, `query` an object, `headers` lower-case
 * names (host included). Returns the headers to send (authorization, x-amz-date added).
 */
export function signV4(input) {
  const { method, path, query = {}, headers, payloadHash, accessKeyId, secretAccessKey } = input;
  const region = input.region ?? "auto";
  const service = input.service ?? "s3";
  const amzDate = input.amzDate ?? new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const all = { ...headers, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash };
  const names = Object.keys(all)
    .map((n) => n.toLowerCase())
    .sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), v]));
  const canonicalHeaders = names
    .map((n) => `${n}:${String(lower[n]).trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k, false)}=${uriEncode(String(query[k]), false)}`)
    .join("&");
  const canonicalRequest = [
    method,
    uriEncode(path, true),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, region), service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    ...lower,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    signature,
  };
}

function decodeXml(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? decodeXml(m[1]) : null;
}

/** Credentials from the environment, or null when the S3 path is not configured. */
export function s3CredentialsFromEnv(env = process.env) {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) return null;
  return { accountId, accessKeyId, secretAccessKey };
}

export class S3Bucket {
  constructor({ accountId, accessKeyId, secretAccessKey, bucket, fetch: fetchImpl, endpoint }) {
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.bucket = bucket;
    this.fetch = fetchImpl ?? globalThis.fetch;
    this.endpoint = new URL(endpoint ?? `https://${accountId}.r2.cloudflarestorage.com`);
  }

  async request(method, key, { query = {}, headers = {}, body, payloadHash } = {}) {
    const path = `/${this.bucket}${key === null ? "" : `/${key}`}`;
    for (const [name, value] of Object.entries(headers)) {
      if (!/^[\x20-\x7e]*$/.test(String(value))) {
        throw new MigrationError(
          `S3 başlığı ASCII değil (${name}); bu nesne wrangler yoluyla yüklenmeli.`,
        );
      }
    }
    const signed = signV4({
      method,
      path,
      query,
      headers: { ...headers, host: this.endpoint.host },
      payloadHash: payloadHash ?? EMPTY_SHA256,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
    });
    const { signature: _signature, host: _host, ...send } = signed;
    const qs = Object.keys(query)
      .sort()
      .map((k) => `${uriEncode(k, false)}=${uriEncode(String(query[k]), false)}`)
      .join("&");
    const url = `${this.endpoint.origin}${uriEncode(path, true)}${qs ? `?${qs}` : ""}`;
    return this.fetch(url, { method, headers: send, body });
  }

  async head(key) {
    const res = await this.request("HEAD", key);
    if (res.status === 404) return null;
    if (!res.ok) throw new MigrationError(`R2 HEAD ${key}: HTTP ${res.status}`);
    const meta = {};
    for (const [name, value] of res.headers) {
      if (name.startsWith("x-amz-meta-")) meta[name.slice("x-amz-meta-".length)] = value;
    }
    return {
      size: Number(res.headers.get("content-length")),
      etag: (res.headers.get("etag") ?? "").replaceAll('"', ""),
      contentType: res.headers.get("content-type"),
      customMetadata: meta,
    };
  }

  async put(key, body, { headers = {}, sha256: bodySha, md5: bodyMd5 } = {}) {
    const res = await this.request("PUT", key, {
      body,
      payloadHash: bodySha,
      headers: {
        ...headers,
        "content-length": String(body.length),
        "content-md5": Buffer.from(bodyMd5, "hex").toString("base64"),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new MigrationError(
        `R2 PUT ${key}: HTTP ${res.status} ${tag(text, "Code") ?? ""}`.trim(),
      );
    }
    return (res.headers.get("etag") ?? "").replaceAll('"', "");
  }

  /**
   * One object's bytes and metadata, or null when it does not exist:
   * { bytes, size, etag, httpMetadata: { contentType, … }, customMetadata }.
   */
  async get(key) {
    const res = await this.request("GET", key);
    if (res.status === 404) return null;
    if (!res.ok) throw new MigrationError(`R2 GET ${key}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const length = res.headers.get("content-length");
    if (length !== null && Number(length) !== bytes.length) {
      throw new MigrationError(`R2 GET ${key}: eksik indirme (${bytes.length}/${length} bayt)`);
    }
    const httpMetadata = {};
    const map = [
      ["content-type", "contentType"],
      ["content-language", "contentLanguage"],
      ["content-disposition", "contentDisposition"],
      ["content-encoding", "contentEncoding"],
      ["cache-control", "cacheControl"],
    ];
    for (const [header, field] of map) {
      const value = res.headers.get(header);
      if (value) httpMetadata[field] = value;
    }
    const customMetadata = {};
    for (const [name, value] of res.headers) {
      if (name.startsWith("x-amz-meta-")) customMetadata[name.slice("x-amz-meta-".length)] = value;
    }
    return {
      bytes,
      size: bytes.length,
      etag: (res.headers.get("etag") ?? "").replaceAll('"', ""),
      httpMetadata,
      customMetadata,
    };
  }

  async delete(key) {
    const res = await this.request("DELETE", key);
    if (!res.ok && res.status !== 404)
      throw new MigrationError(`R2 DELETE ${key}: HTTP ${res.status}`);
  }

  /** Every object: [{ key, size, etag }]. */
  async list(prefix = "") {
    const out = [];
    let token = null;
    for (;;) {
      const query = { "list-type": "2", "max-keys": "1000" };
      if (prefix) query.prefix = prefix;
      if (token) query["continuation-token"] = token;
      const res = await this.request("GET", null, { query });
      const xml = await res.text();
      if (!res.ok)
        throw new MigrationError(`R2 listeleme: HTTP ${res.status} ${tag(xml, "Code") ?? ""}`);
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        out.push({
          key: tag(m[1], "Key"),
          size: Number(tag(m[1], "Size")),
          etag: (tag(m[1], "ETag") ?? "").replaceAll('"', ""),
        });
      }
      if (tag(xml, "IsTruncated") !== "true") break;
      token = tag(xml, "NextContinuationToken");
      if (!token) break;
    }
    return out;
  }
}
