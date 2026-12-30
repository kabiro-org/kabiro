import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { z } from "zod";
import { AttachmentBindingError } from "#db/attachment-binding";
import { SystemContractError } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import {
  isolatedRuntimeOrigin,
  parseRuntimeAppLabel,
  RUNTIME_LABEL_RE,
} from "../../shared/runtime-origins";
import { logFailure } from "./failure-log";

export const maximumHTTPRequestBytes = 128 * 1024 * 1024;
const COMPRESS_MIN_BYTES = 1536;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
export const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(value, headers ? { status, headers } : { status });

function parseEncodingWeight(header: string | null, names: readonly string[]): number {
  if (!header) return 0;
  let best = 0;
  for (const part of header.split(",")) {
    const [rawEnc, ...params] = part.split(";");
    const enc = rawEnc?.trim().toLowerCase();
    if (!enc || !names.includes(enc)) continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim().toLowerCase());
      if (k === "q" && v !== undefined) {
        const parsed = Number(v);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > best) best = q;
  }
  return best;
}

export function acceptsGzip(request: Request): boolean {
  return parseEncodingWeight(request.headers.get("accept-encoding"), ["gzip", "x-gzip"]) > 0;
}

function preferredEncoding(request: Request): "br" | "gzip" | null {
  const header = request.headers.get("accept-encoding");
  const brQ = parseEncodingWeight(header, ["br"]);
  const gzipQ = parseEncodingWeight(header, ["gzip", "x-gzip"]);
  if (brQ > 0 && brQ >= gzipQ) return "br";
  if (gzipQ > 0) return "gzip";
  return null;
}

const compressBytes = async (
  request: Request,
  raw: Uint8Array<ArrayBuffer>,
  headers: Headers,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (raw.byteLength < COMPRESS_MIN_BYTES) return raw;
  const enc = preferredEncoding(request);
  if (!enc) return raw;
  const compressed =
    enc === "br"
      ? new Uint8Array(
          await brotliAsync(raw, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          }),
        )
      : new Uint8Array(await gzipAsync(raw, { level: 4 }));
  if (compressed.byteLength >= raw.byteLength) return raw;
  headers.set("content-encoding", enc);
  headers.append("vary", "Accept-Encoding");
  return compressed;
};

export async function compressedJson(
  request: Request,
  value: unknown,
  status = 200,
  headers?: HeadersInit,
): Promise<Response> {
  const out = new Headers(headers);
  out.set("content-type", "application/json; charset=utf-8");
  const body = await compressBytes(request, new TextEncoder().encode(JSON.stringify(value)), out);
  return new Response(body, { status, headers: out });
}

export async function compressResponse(request: Request, response: Response): Promise<Response> {
  if (
    !response.ok ||
    response.status === 204 ||
    response.status === 304 ||
    response.headers.has("content-encoding") ||
    !preferredEncoding(request)
  )
    return response;
  const ct = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("json") && !ct.startsWith("text/")) return response;
  const raw = new Uint8Array(await response.arrayBuffer());
  const out = new Headers(response.headers);
  out.delete("content-length");
  const body = await compressBytes(request, raw, out);
  return new Response(body, { status: response.status, headers: out });
}

export type ClassifiedCommandFailure = {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
};

export function classifyCommandFailure(cause: unknown): ClassifiedCommandFailure | undefined {
  if (cause instanceof CommandError || cause instanceof AttachmentBindingError)
    return { status: cause.status, message: cause.message, code: cause.code };
  if (cause instanceof z.ZodError)
    return { status: 400, message: "Invalid command. Check the entered values." };
  if (cause instanceof SystemContractError) return { status: 422, message: cause.message };
  return undefined;
}

export function protocolFailure(
  request: Request,
  cause: unknown,
  onUnclassified?: (request: Request, cause: unknown) => Response | undefined,
): Response {
  const c = classifyCommandFailure(cause);
  if (c && c.status !== 422)
    return json(c.code ? { error: c.message, code: c.code } : { error: c.message }, c.status);
  const custom = onUnclassified?.(request, cause);
  if (custom) return custom;
  if (!request.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError"))
    logFailure(`${request.method} ${new URL(request.url).pathname}`, cause);
  return json({ error: c?.message ?? "Kabiro command failed" }, c?.status ?? 500);
}

export const wrapProtocolHandler =
  (
    kabiroOrigin: string | undefined,
    handle: (request: Request, url: URL) => Promise<Response>,
    onError?: (request: Request, cause: unknown) => Response,
  ) =>
  async (request: Request): Promise<Response> => {
    try {
      return await handle(request, kabiroRequestURL(request, kabiroOrigin));
    } catch (cause) {
      return onError ? onError(request, cause) : protocolFailure(request, cause);
    }
  };

export type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: "missing" | "too-large" | "timeout" };

export async function readBoundedRequestBody(
  request: Pick<Request, "headers" | "body">,
  {
    maxBytes,
    timeoutMs,
    signal,
  }: { readonly maxBytes: number; readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<BoundedBodyResult> {
  if (signal?.aborted) {
    await request.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: "too-large" };
  }
  if (!request.body) return { ok: false, reason: "missing" };
  const timeout = timeoutMs && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const stop = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
  const reader = request.body.getReader();
  const onAbort = () => void reader.cancel(stop?.reason).catch(() => {});
  stop?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (stop?.aborted) throw stop.reason;
      if (done) {
        const buf = Buffer.concat(chunks, total);
        return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
      }
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
    }
  } catch (cause) {
    await reader.cancel(cause).catch(() => {});
    if (signal?.aborted) signal.throwIfAborted();
    if (timeout?.aborted) return { ok: false, reason: "timeout" };
    throw cause;
  } finally {
    stop?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export type BoundedJSONResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string };

const BODY_ERRORS = {
  "too-large": { ok: false, status: 413, error: "Request body is too large." },
  timeout: { ok: false, status: 408, error: "Request body timed out." },
  missing: { ok: false, status: 400, error: "Request body is required." },
} as const;

export async function readBoundedJSON(
  request: Pick<Request, "headers" | "body" | "arrayBuffer">,
  options: {
    readonly maxBytes: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<BoundedJSONResult> {
  const body = await readBoundedRequestBody(request, options);
  if (!body.ok) return BODY_ERRORS[body.reason];
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(body.bytes)) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request body." };
  }
}

export type ParsedKabiroOrigin = {
  readonly origin: string;
  readonly protocol: string;
  readonly host: string;
  readonly hostname: string;
  readonly port: string;
  readonly runtimeSuffix: string;
  readonly isHttps: boolean;
};

let lastParsedOrigin: { raw: string; parsed: ParsedKabiroOrigin } | undefined;

export function parseKabiroOrigin(kabiroOrigin: string): ParsedKabiroOrigin {
  if (lastParsedOrigin?.raw === kabiroOrigin) return lastParsedOrigin.parsed;
  const c = new URL(kabiroOrigin);
  if (
    (c.protocol !== "http:" && c.protocol !== "https:") ||
    c.username ||
    c.password ||
    c.pathname !== "/" ||
    c.search ||
    c.hash
  )
    throw new Error("Kabiro public URL must be an HTTP(S) origin");
  const parsed: ParsedKabiroOrigin = {
    origin: c.origin,
    protocol: c.protocol,
    host: c.host,
    hostname: c.hostname.toLowerCase(),
    port: c.port,
    runtimeSuffix: new URL(isolatedRuntimeOrigin(c.origin, "request")).hostname.slice(7),
    isHttps: c.protocol === "https:",
  };
  lastParsedOrigin = { raw: kabiroOrigin, parsed };
  return parsed;
}

export function requireKabiroOrigin(
  request: Request,
  kabiroOrigin?: string,
  options?: { readonly error?: string; readonly exact?: boolean; readonly headers?: HeadersInit },
): Response | undefined {
  const reject = () =>
    json({ error: options?.error ?? "Kabiro command origin is invalid" }, 403, options?.headers);
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "none" || !origin) return reject();
  try {
    const expected = parseKabiroOrigin(
      kabiroOrigin ?? process.env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000",
    );
    if (origin === expected.origin) return undefined;
    if (options?.exact) return reject();
    const actual = new URL(origin);
    const loopback = (h: string) => h === "localhost" || h === "127.0.0.1";
    return actual.origin === expected.origin ||
      (process.env["NODE_ENV"] !== "production" &&
        actual.protocol === expected.protocol &&
        actual.port === expected.port &&
        loopback(actual.hostname) &&
        loopback(expected.hostname))
      ? undefined
      : reject();
  } catch {
    return reject();
  }
}

function normalizeRequestURL(received: URL, configured: ParsedKabiroOrigin): URL {
  if (received.protocol !== "http:" || !configured.isHttps) return received;
  const matches =
    received.host === configured.host ||
    (received.port === configured.port &&
      received.hostname.endsWith(configured.runtimeSuffix) &&
      RUNTIME_LABEL_RE.test(received.hostname.slice(0, -configured.runtimeSuffix.length)));
  if (!matches) return received;
  const publicURL = new URL(received);
  publicURL.protocol = configured.protocol;
  return publicURL;
}

export const kabiroRequestURL = (request: Request, kabiroOrigin?: string) => {
  const received = new URL(request.url);
  return kabiroOrigin ? normalizeRequestURL(received, parseKabiroOrigin(kabiroOrigin)) : received;
};

export function resolveTransportRequest(
  connectionRequest: Request,
  configured: ParsedKabiroOrigin,
): { request: Request; url: URL; originApp: { attemptID: string; channel: string } | undefined } {
  const url = normalizeRequestURL(new URL(connectionRequest.url), configured);
  const originApp =
    url.protocol === configured.protocol &&
    url.port === configured.port &&
    url.hostname.endsWith(configured.runtimeSuffix)
      ? parseRuntimeAppLabel(url.hostname.slice(0, -configured.runtimeSuffix.length))
      : undefined;
  if (!originApp) return { request: connectionRequest, url, originApp: undefined };
  const prefix = `/runtime/${originApp.attemptID}/preview/${originApp.channel}`;
  const existing =
    url.pathname === prefix ||
    url.pathname.startsWith(`${prefix}/`) ||
    (originApp.channel === "app" &&
      url.pathname.startsWith(`/runtime/${originApp.attemptID}/app/`));
  if (!existing) url.pathname = `${prefix}${url.pathname}`;
  return { request: new Request(url, connectionRequest), url, originApp };
}
