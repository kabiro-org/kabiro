import { z } from "zod";
import { SystemContractError } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";
import { logFailure } from "./failure-log";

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

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readBoundedRequestBody(
  request: Pick<Request, "headers" | "body">,
  options: {
    readonly maxBytes: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<BoundedBodyResult> {
  if (options.signal?.aborted) {
    await request.body?.cancel().catch(() => {});
    options.signal.throwIfAborted();
  }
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
  let cancelPromise: Promise<unknown> | undefined;
  const timedOut = Symbol("timeout");
  const cancelReader = () => {
    cancelPromise ??= reader.cancel().catch(() => {});
    return cancelPromise;
  };
  options.signal?.addEventListener("abort", cancelReader, { once: true });
  const deadline =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => {
            void cancelReader();
            resolve(timedOut);
          }, options.timeoutMs);
        })
      : undefined;
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const read = reader.read();
      if (deadline) void read.catch(() => {});
      const next = deadline ? await Promise.race([read, deadline]) : await read;
      if (options.signal?.aborted) {
        await cancelReader();
        options.signal.throwIfAborted();
      }
      if (next === timedOut) return { ok: false, reason: "timeout" };
      if (next.done) break;
      total += next.value.byteLength;
      if (total > options.maxBytes) return { ok: false, reason: "too-large" };
      chunks.push(next.value);
    }
    options.signal?.throwIfAborted();
    return { ok: true, bytes: concatChunks(chunks, total) };
  } finally {
    options.signal?.removeEventListener("abort", cancelReader);
    if (timer !== undefined) clearTimeout(timer);
    await cancelReader();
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
