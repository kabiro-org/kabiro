import { z } from "zod";
import { SystemContractError } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";
import { logFailure } from "./failure-log";

export const maximumHTTPRequestBytes = 128 * 1024 * 1024;

export const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(value, headers ? { status, headers } : { status });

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
  if (classified && classified.status !== 422)
    return json(
      classified.code
        ? { error: classified.message, code: classified.code }
        : { error: classified.message },
      classified.status,
    );
  const custom = onUnclassified?.(request, cause);
  if (custom) return custom;
  if (!request.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError"))
    logFailure(`${request.method} ${new URL(request.url).pathname}`, cause);
  return json({ error: classified?.message ?? "Kabiro command failed" }, classified?.status ?? 500);
}

export type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: "missing" | "too-large" | "timeout" };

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
  const cancelReader = () => (cancelPromise ??= reader.cancel().catch(() => {}));
  options.signal?.addEventListener("abort", cancelReader, { once: true });
  const deadline =
    options.timeoutMs && options.timeoutMs > 0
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
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes };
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

const BODY_ERRORS: Record<
  Extract<BoundedBodyResult, { ok: false }>["reason"],
  Extract<BoundedJSONResult, { ok: false }>
> = {
  "too-large": { ok: false, status: 413, error: "Request body is too large." },
  timeout: { ok: false, status: 408, error: "Request body timed out." },
  missing: { ok: false, status: 400, error: "Request body is required." },
};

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

export const maintenanceUnavailableResponse = () =>
  json(
    { error: "Kabiro is being updated. Your saved work is retained. Try again after maintenance." },
    503,
    { "retry-after": "30" },
  );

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
const RUNTIME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RUNTIME_APP_LABEL_RE = /^([a-f0-9]{32})(?:-(app)|(app-[a-z][a-z0-9-]{0,26}))$/;

export function parseKabiroOrigin(kabiroOrigin: string): ParsedKabiroOrigin {
  const cached = parsedOriginCache.get(kabiroOrigin);
  if (cached) return cached;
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
    runtimeSuffix: new URL(isolatedRuntimeOrigin(c.origin, "request")).hostname.slice(
      "request".length,
    ),
    isHttps: c.protocol === "https:",
  };
  if (parsedOriginCache.size >= 32) {
    const oldest = parsedOriginCache.keys().next().value;
    if (oldest !== undefined) parsedOriginCache.delete(oldest);
  }
  parsedOriginCache.set(kabiroOrigin, parsed);
  return parsed;
}

export function requireKabiroOrigin(
  request: Request,
  kabiroOrigin?: string,
  error = "Kabiro command origin is invalid",
): Response | undefined {
  const origin = request.headers.get("origin");
  if (!origin) return json({ error }, 403);
  try {
    const expected = parseKabiroOrigin(
      kabiroOrigin ?? process.env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000",
    );
    if (origin === expected.origin) return undefined;
    const actual = new URL(origin);
    const loopback = (h: string) => h === "localhost" || h === "127.0.0.1";
    const ok =
      actual.origin === expected.origin ||
      (process.env["NODE_ENV"] !== "production" &&
        actual.protocol === expected.protocol &&
        actual.port === expected.port &&
        loopback(actual.hostname) &&
        loopback(expected.hostname));
    return ok ? undefined : json({ error }, 403);
  } catch {
    return json({ error }, 403);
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

export function resolveTransportRequest(
  connectionRequest: Request,
  configured: ParsedKabiroOrigin,
): { request: Request; url: URL; originApp: { attemptID: string; channel: string } | undefined } {
  const url = normalizeRequestURL(new URL(connectionRequest.url), configured);
  const label =
    url.protocol === configured.protocol &&
    url.port === configured.port &&
    url.hostname.endsWith(configured.runtimeSuffix)
      ? url.hostname.slice(0, -configured.runtimeSuffix.length).match(RUNTIME_APP_LABEL_RE)
      : null;
  const hex = label?.[1];
  const channel = label?.[2] ?? label?.[3];
  if (!hex || !channel) return { request: connectionRequest, url, originApp: undefined };
  const attemptID = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const prefix = `/runtime/${attemptID}/preview/${channel}`;
  const existing =
    url.pathname === prefix ||
    url.pathname.startsWith(`${prefix}/`) ||
    (channel === "app" && url.pathname.startsWith(`/runtime/${attemptID}/app/`));
  if (!existing) url.pathname = `${prefix}${url.pathname}`;
  return { request: new Request(url, connectionRequest), url, originApp: { attemptID, channel } };
}
