import { z } from "zod";
import { SystemContractError } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";
import { installationInMaintenance } from "../installation/maintenance";
import { logFailure } from "./failure-log";

export const maximumHTTPRequestBytes = 128 * 1024 * 1024;
export const MAINTENANCE_MESSAGE =
  "Kabiro is being updated. Your saved work is retained. Try again after maintenance.";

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

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0] && chunks[0].buffer instanceof ArrayBuffer)
    return chunks[0] as Uint8Array<ArrayBuffer>;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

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
  const reader = request.body?.getReader();
  if (!reader) return { ok: false, reason: "missing" };
  const timeout = timeoutMs && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const stop = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
  const cancel = () => void reader.cancel().catch(() => {});
  stop?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) signal.throwIfAborted();
      if (timeout?.aborted) return { ok: false, reason: "timeout" };
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return { ok: false, reason: "too-large" };
      chunks.push(value);
    }
    return { ok: true, bytes: concatChunks(chunks, total) };
  } catch (cause) {
    if (signal?.aborted) signal.throwIfAborted();
    if (timeout?.aborted) return { ok: false, reason: "timeout" };
    throw cause;
  } finally {
    stop?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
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

export const isInstallationInMaintenance = (
  database: Parameters<typeof installationInMaintenance>[0],
  helmRelease?: string,
): Promise<boolean> =>
  (helmRelease ?? process.env["KABIRO_HELM_RELEASE"])
    ? installationInMaintenance(database)
    : Promise.resolve(false);

export async function requireNotInMaintenance(
  database: Parameters<typeof installationInMaintenance>[0],
  helmRelease?: string,
): Promise<Response | undefined> {
  return (await isInstallationInMaintenance(database, helmRelease))
    ? json({ error: MAINTENANCE_MESSAGE }, 503, { "retry-after": "30" })
    : undefined;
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
const RUNTIME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RUNTIME_APP_LABEL_RE = /^([a-f0-9]{32})(?:-(app)|(app-[a-z][a-z0-9-]{0,26}))$/;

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
    runtimeSuffix: new URL(isolatedRuntimeOrigin(c.origin, "request")).hostname.slice(
      "request".length,
    ),
    isHttps: c.protocol === "https:",
  };
  lastParsedOrigin = { raw: kabiroOrigin, parsed };
  return parsed;
}

export function requireKabiroOrigin(
  request: Request,
  kabiroOrigin?: string,
  options?: {
    readonly error?: string;
    readonly exact?: boolean;
    readonly headers?: HeadersInit;
  },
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
    const ok =
      actual.origin === expected.origin ||
      (process.env["NODE_ENV"] !== "production" &&
        actual.protocol === expected.protocol &&
        actual.port === expected.port &&
        loopback(actual.hostname) &&
        loopback(expected.hostname));
    return ok ? undefined : reject();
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
