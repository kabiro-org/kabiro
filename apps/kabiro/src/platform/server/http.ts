import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { z } from "zod";
import { SystemContractError } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";
import { logFailure } from "./failure-log";

const gzipAsync = promisify(gzip);

export const maximumHTTPRequestBytes = 128 * 1024 * 1024;

export function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, headers ? { status, headers } : { status });
}

export type ClassifiedCommandFailure = {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
};

export function classifyCommandFailure(cause: unknown): ClassifiedCommandFailure | undefined {
  if (cause instanceof CommandError)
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
  const classified = classifyCommandFailure(cause);
  if (classified && classified.status !== 422) {
    return json(
      classified.code
        ? { error: classified.message, code: classified.code }
        : { error: classified.message },
      classified.status,
    );
  }
  const custom = onUnclassified?.(request, cause);
  if (custom) return custom;
  if (!request.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError"))
    logFailure(`${request.method} ${new URL(request.url).pathname}`, cause);
  if (classified) return json({ error: classified.message }, classified.status);
  return json({ error: "Kabiro command failed" }, 500);
}

export type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: "missing" | "too-large" | "timeout" };

export async function readBoundedRequestBody(
  request: Pick<Request, "headers" | "body">,
  options: { readonly maxBytes: number; readonly timeoutMs?: number },
): Promise<BoundedBodyResult> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: "too-large" };
  }
  const reader = request.body?.getReader();
  if (!reader) return { ok: false, reason: "missing" };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timeout");
  const deadline =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => {
            void reader.cancel().catch(() => {});
            resolve(timedOut);
          }, options.timeoutMs);
        })
      : undefined;
  try {
    for (;;) {
      const next = deadline ? await Promise.race([reader.read(), deadline]) : await reader.read();
      if (next === timedOut) return { ok: false, reason: "timeout" };
      if (next.done) break;
      total += next.value.byteLength;
      if (total > options.maxBytes) return { ok: false, reason: "too-large" };
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

export type BoundedJSONResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string };

const BODY_ERRORS = {
  "too-large": { ok: false, status: 413, error: "Request body is too large." },
  timeout: { ok: false, status: 408, error: "Request body timed out." },
  missing: { ok: false, status: 400, error: "Request body is required." },
} as const satisfies Record<
  Extract<BoundedBodyResult, { ok: false }>["reason"],
  Extract<BoundedJSONResult, { ok: false }>
>;

export async function readBoundedJSON(
  request: Pick<Request, "headers" | "body">,
  options: { readonly maxBytes: number; readonly timeoutMs?: number },
): Promise<BoundedJSONResult> {
  const body = await readBoundedRequestBody(request, options);
  if (!body.ok) return BODY_ERRORS[body.reason];
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(body.bytes)) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request body." };
  }
}

export function maintenanceUnavailableResponse() {
  return json(
    {
      error: "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
    },
    503,
    { "retry-after": "30" },
  );
}

export function requireKabiroOrigin(
  request: Request,
  kabiroOrigin?: string,
  error = "Kabiro command origin is invalid",
): Response | undefined {
  return sameKabiroOrigin(request, kabiroOrigin) ? undefined : json({ error }, 403);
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

const parsedOriginCache = new Map<string, ParsedKabiroOrigin>();
const MAX_PARSED_ORIGIN_CACHE = 32;

export function parseKabiroOrigin(kabiroOrigin: string): ParsedKabiroOrigin {
  const cached = parsedOriginCache.get(kabiroOrigin);
  if (cached) return cached;
  const configured = new URL(kabiroOrigin);
  if (
    (configured.protocol !== "http:" && configured.protocol !== "https:") ||
    configured.username ||
    configured.password ||
    configured.pathname !== "/" ||
    configured.search ||
    configured.hash
  )
    throw new Error("Kabiro public URL must be an HTTP(S) origin");
  const parsed: ParsedKabiroOrigin = {
    origin: configured.origin,
    protocol: configured.protocol,
    host: configured.host,
    hostname: configured.hostname.toLowerCase(),
    port: configured.port,
    runtimeSuffix: new URL(isolatedRuntimeOrigin(configured.origin, "request")).hostname.slice(
      "request".length,
    ),
    isHttps: configured.protocol === "https:",
  };
  if (parsedOriginCache.size >= MAX_PARSED_ORIGIN_CACHE) {
    const oldest = parsedOriginCache.keys().next().value;
    if (oldest !== undefined) parsedOriginCache.delete(oldest);
  }
  parsedOriginCache.set(kabiroOrigin, parsed);
  return parsed;
}

const RUNTIME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RUNTIME_APP_LABEL_RE = /^([a-f0-9]{32})(?:-(app)|(app-[a-z][a-z0-9-]{0,26}))$/;

function sameKabiroOrigin(request: Request, kabiroOrigin?: string) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const expected = parseKabiroOrigin(
      kabiroOrigin ?? process.env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000",
    );
    if (origin === expected.origin) return true;
    const actual = new URL(origin);
    if (actual.origin === expected.origin) return true;
    const loopback = (host: string) => host === "localhost" || host === "127.0.0.1";
    return (
      process.env["NODE_ENV"] !== "production" &&
      actual.protocol === expected.protocol &&
      actual.port === expected.port &&
      loopback(actual.hostname) &&
      loopback(expected.hostname)
    );
  } catch {
    return false;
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

// TLS ends at Ingress; restore configured public origins from preserved Host only.
export function kabiroRequestURL(request: Request, kabiroOrigin?: string) {
  const received = new URL(request.url);
  return kabiroOrigin ? normalizeRequestURL(received, parseKabiroOrigin(kabiroOrigin)) : received;
}

function matchRuntimeAppRoute(
  configured: ParsedKabiroOrigin,
  url: URL,
): { attemptID: string; channel: string } | undefined {
  if (
    url.protocol !== configured.protocol ||
    url.port !== configured.port ||
    !url.hostname.endsWith(configured.runtimeSuffix)
  )
    return undefined;
  const match = url.hostname.slice(0, -configured.runtimeSuffix.length).match(RUNTIME_APP_LABEL_RE);
  const hex = match?.[1];
  const channel = match?.[2] ?? match?.[3];
  if (!hex || !channel) return undefined;
  return {
    attemptID: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    channel,
  };
}

export function resolveTransportRequest(
  connectionRequest: Request,
  configured: ParsedKabiroOrigin,
): {
  request: Request;
  url: URL;
  originApp: { attemptID: string; channel: string } | undefined;
} {
  const url = normalizeRequestURL(new URL(connectionRequest.url), configured);
  const originApp = matchRuntimeAppRoute(configured, url);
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

const COMPRESSION_MIN_BYTES = 1024;

function acceptsGzip(header: string | null): boolean {
  if (!header) return false;
  let wildcardQ = -1;
  for (const part of header.split(",")) {
    const [rawEnc = "", ...params] = part.toLowerCase().split(";");
    const encoding = rawEnc.trim();
    if (encoding !== "gzip" && encoding !== "*") continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const parsed = qParam ? Number(qParam.slice(2)) : 1;
    const q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
    if (encoding === "gzip") return q > 0;
    wildcardQ = q;
  }
  return wildcardQ > 0;
}

function isCompressibleContentType(contentType: string | null): boolean {
  const mime = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mime === "application/json" ||
    mime === "text/html" ||
    mime === "text/plain" ||
    mime.endsWith("+json")
  );
}

function applyGzipHeaders(headers: Headers, byteLength?: number) {
  headers.set("content-encoding", "gzip");
  if (byteLength !== undefined) headers.set("content-length", String(byteLength));
  else headers.delete("content-length");
  const etag = headers.get("etag")?.trim();
  if (etag && !etag.startsWith("W/")) {
    headers.set("etag", etag.startsWith("w/") ? `W/${etag.slice(2)}` : `W/${etag}`);
  }
  const vary = headers.get("vary");
  if (!vary) {
    headers.set("vary", "Accept-Encoding");
  } else if (
    !vary.split(",").some((item) => {
      const token = item.trim().toLowerCase();
      return token === "accept-encoding" || token === "*";
    })
  ) {
    headers.set("vary", `${vary}, Accept-Encoding`);
  }
}

export async function compressResponse(request: Request, response: Response): Promise<Response> {
  if (
    request.method === "HEAD" ||
    response.body === null ||
    response.bodyUsed ||
    response.headers.has("content-encoding") ||
    response.status < 200 ||
    response.status >= 300 ||
    response.status === 204 ||
    response.status === 206 ||
    !isCompressibleContentType(response.headers.get("content-type")) ||
    (response.headers
      .get("cache-control")
      ?.split(",")
      .some((d) => d.trim().toLowerCase() === "no-transform") ??
      false)
  )
    return response;
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed <= COMPRESSION_MIN_BYTES) return response;
  }
  if (!acceptsGzip(request.headers.get("accept-encoding"))) return response;
  const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (declared === null && mime === "text/html") {
    const headers = new Headers(response.headers);
    applyGzipHeaders(headers);
    return new Response(response.body.pipeThrough(new CompressionStream("gzip")), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  const raw = new Uint8Array(await response.arrayBuffer());
  const headers = new Headers(response.headers);
  let body: Uint8Array<ArrayBuffer> = raw;
  if (raw.byteLength > COMPRESSION_MIN_BYTES) {
    const compressed = await gzipAsync(raw);
    if (compressed.byteLength < raw.byteLength) {
      applyGzipHeaders(headers, compressed.byteLength);
      body = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
    }
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
