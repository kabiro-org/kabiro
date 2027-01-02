import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { RuntimeParentOperationError } from "#domain/runtime";
import { kabiroRequestURL } from "../../platform/server/http";
import { configuredPreviewDomain } from "../../shared/runtime-origins";
import { waitForRuntimeCondition } from "./demand";

export type RouterTLS = {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  rejectUnauthorized: boolean;
  serverName: string;
};

const routerTLSCache = new Map<string, { sig: string; value: RouterTLS }>();

const routerHttpURL = (routerURL: string) =>
  routerURL.replace(/^ws(s?):/, "http$1:").replace(/\/$/, "");

function fileFingerprint(path: string): string {
  const s = statSync(path);
  return `${s.ino}:${s.size}:${s.mtimeMs}`;
}

async function loadRouterTLS(caFile: string, credentialFile: string): Promise<RouterTLS> {
  const key = `${caFile}\0${credentialFile}`;
  const sig = `${fileFingerprint(caFile)}\0${fileFingerprint(credentialFile)}`;
  const cached = routerTLSCache.get(key);
  if (cached && cached.sig === sig) return cached.value;
  const [ca, cred] = await Promise.all([readFile(caFile), readFile(credentialFile)]);
  const value: RouterTLS = {
    ca,
    cert: cred,
    key: cred,
    rejectUnauthorized: true,
    serverName: "atenet-router.ate-system.svc",
  };
  routerTLSCache.set(key, { sig, value });
  if (routerTLSCache.size > 64) {
    const oldest = routerTLSCache.keys().next().value;
    if (oldest !== undefined) routerTLSCache.delete(oldest);
  }
  return value;
}

export async function resolveRouterEndpoint(
  config: { routerURL: string; caFile: string; credentialFile: string },
  target: { atespace: string; actorName: string },
) {
  return {
    baseURL: routerHttpURL(config.routerURL),
    tls: await loadRouterTLS(config.caFile, config.credentialFile),
    targetActor: `${target.atespace}/${target.actorName}`,
  };
}

type ActorEndpoint = {
  baseURL: string;
  headers: Record<string, string>;
  tls?: RouterTLS | undefined;
};

export function requestActorHTTP(endpoint: ActorEndpoint, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(endpoint.headers)) headers.set(name, value);
  return fetch(`${endpoint.baseURL}${path}`, {
    ...init,
    headers,
    ...(endpoint.tls ? { tls: endpoint.tls } : {}),
  });
}

export async function waitForActorRouter(endpoint: ActorEndpoint, signal?: AbortSignal) {
  let attempts = 0;
  const ready = await waitForRuntimeCondition({
    workspaceID: endpoint.headers["ate-target-actor"] ?? endpoint.baseURL,
    timeoutMS: 60_000,
    signal,
    initialDelayMS: 50,
    maxDelayMS: 500,
    nextDelayMS: (delay) => delay * 2,
    check: async () => {
      signal?.throwIfAborted();
      try {
        const deadline = AbortSignal.timeout(10_000);
        const response = await requestActorHTTP(endpoint, "/readyz", {
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) return "done";
        throw new Error(`Native Actor readiness failed (${response.status})`);
      } catch (cause) {
        signal?.throwIfAborted();
        if (++attempts >= 5) throw cause;
        return "wait";
      }
    },
  });
  signal?.throwIfAborted();
  if (!ready) throw new Error("Native Actor readiness was not confirmed");
}

export const kabiroCallbackURL = (binding: unknown, path: string): string => {
  const connectorURL =
    typeof binding === "string"
      ? binding
      : (binding as { connectorURL?: string } | null)?.connectorURL;
  if (!connectorURL) throw new Error("Kabiro connector URL is required");
  return new URL(path, new URL(connectorURL).origin).href;
};

export const forgeActorOrigin = (repositoryURL: string): string =>
  new URL(
    process.env["KABIRO_FORGEJO_ACTOR_URL"] ||
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] ||
      repositoryURL,
  ).origin;

export async function postActorOperation(
  endpoint: ActorEndpoint,
  op: { operationId: string; action: string } & Record<string, unknown>,
  signal: AbortSignal,
  failureMessage?: string,
): Promise<{ commitSHA?: string; remoteSHA?: string; data?: string }> {
  const res = await requestActorHTTP(endpoint, "/operation", {
    method: "POST",
    headers: { ...endpoint.headers, "content-type": "application/json" },
    body: JSON.stringify({ type: "operation-request", ...op }),
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(failureMessage ?? `Runtime operation failed (${res.status})`);
  }
  const parsed = (await res.json()) as {
    commitSha?: string;
    remoteSha?: string;
    data?: string;
    error?: string;
  };
  if (parsed.error) throw new RuntimeParentOperationError(op.action, parsed.error);
  return {
    ...(parsed.commitSha !== undefined ? { commitSHA: parsed.commitSha } : {}),
    ...(parsed.remoteSha !== undefined ? { remoteSHA: parsed.remoteSha } : {}),
    ...(parsed.data !== undefined ? { data: parsed.data } : {}),
  };
}

const SCOPED_APP_PATH =
  /^\/runtime\/([0-9a-f-]{36})\/(app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)$/;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const PROTECTED_COOKIE = /^(?:__Host-|__Secure-)?(?:kabiro[._-]|better-auth[._-])/i;
function isProtectedCookieName(name: string): boolean {
  if (/^(?:__Host-|__Secure-)/i.test(name) || PROTECTED_COOKIE.test(name)) return true;
  const customPrefix = process.env["KABIRO_AUTH_COOKIE_PREFIX"]?.trim().toLowerCase();
  if (!customPrefix) return false;
  const lower = name.toLowerCase();
  return (
    lower.startsWith(`${customPrefix}.`) ||
    lower.startsWith(`${customPrefix}_`) ||
    lower.startsWith(`${customPrefix}-`)
  );
}
const WS_PROTO = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const BAD_HEADER_VALUE = /[\r\n\0]/;
const VALID_CHANNEL = /^(?:source|agent|terminal|language|ssh|app(?:-[a-z][a-z0-9-]{0,26})?)$/;
const LOCAL_ACTOR_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;

export const isAppProcessName = (value: string | undefined): value is string =>
  value === "app" || /^app-[a-z][a-z0-9-]{0,26}$/.test(value ?? "");

export function assertSafeChannelAndPath(channel: string, rawPath: string): string {
  if (!VALID_CHANNEL.test(channel)) throw new Error("Invalid runtime channel");
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (/[\r\n\0\\]/.test(normalized)) throw new Error("Invalid runtime path");
  let cur = normalized.split(/[?#]/, 1)[0] ?? "/";
  for (let i = 0; i < 2; i++) {
    if (/[\r\n\0\\]/.test(cur) || /(?:^|\/)\.\.(?:\/|$)/.test(cur))
      throw new Error("Runtime path traversal rejected");
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch {
      throw new Error("Invalid runtime path encoding");
    }
  }
  if (/[\r\n\0\\]/.test(cur) || /(?:^|\/)\.\.(?:\/|$)/.test(cur))
    throw new Error("Runtime path traversal rejected");
  return normalized;
}

export function validateLocalListenURL(raw: string): string | null {
  const port = Number(LOCAL_ACTOR_URL.exec(raw.trim())?.[1] ?? 0);
  return port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : null;
}

export function filterRuntimeHeaders(raw: Headers, mode: "runtime" | "browser-app") {
  const conn = new Set(
    (raw.get("connection") ?? "")
      .split(",")
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean),
  );
  const headers: Record<string, string> = {};
  let appAuthorization: string | undefined;
  let [count, bytes] = [0, 0];
  for (const [k, value] of raw.entries()) {
    const name = k.toLowerCase();
    if (
      (mode === "runtime" &&
        (name === "authorization" || name === "origin" || name === "cookie")) ||
      conn.has(name) ||
      /^(?:host|content-length|connection|keep-alive|te|trailer|transfer-encoding|upgrade|forwarded|via|x-real-ip)$/.test(
        name,
      ) ||
      /^(?:proxy-|x-forwarded-|x-kabiro-|ate-|sec-websocket-|x-original-|x-rewrite-)/.test(name)
    )
      continue;
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (++count > 128 || bytes > 64 << 10 || BAD_HEADER_VALUE.test(value))
      throw new Error("Invalid Browser App request headers");
    if (name === "authorization") {
      if (Buffer.byteLength(value) > 16 << 10 || /[^\x20-\x7e\x80-\xff]/.test(value))
        throw new Error("Invalid Browser App authorization");
      appAuthorization = value;
    } else headers[name] = value;
  }
  return { headers, ...(appAuthorization ? { appAuthorization } : {}) };
}

export function isSameAttemptAppOrigin(originHeader: string, targetURL: URL, attemptID: string) {
  if (originHeader === targetURL.origin) return targetURL.origin;
  try {
    const c = new URL(originHeader);
    if (c.origin !== originHeader || c.protocol !== targetURL.protocol || c.port !== targetURL.port)
      return undefined;
    const [tDot, cDot] = [targetURL.hostname.indexOf("."), c.hostname.indexOf(".")];
    const tSuffix = tDot > 0 ? targetURL.hostname.slice(tDot) : "";
    const preview = configuredPreviewDomain();
    const validSuffix = preview ? tSuffix === `.${preview}` : tSuffix.startsWith(".runtime.");
    if (cDot <= 0 || !validSuffix || tSuffix !== c.hostname.slice(cDot)) return undefined;
    const label = new RegExp(`^${attemptID.replaceAll("-", "")}(?:-app|app-[a-z][a-z0-9-]{0,26})$`);
    return label.test(targetURL.hostname.slice(0, tDot)) && label.test(c.hostname.slice(0, cDot))
      ? c.origin
      : undefined;
  } catch {
    return undefined;
  }
}

export function appRuntimeHeaders(request: Request, path: string, originScoped = false) {
  const headers = filterRuntimeHeaders(request.headers, "runtime").headers;
  const url = kabiroRequestURL(request, process.env["KABIRO_BASE_URL"]);
  const prefix = url.pathname.slice(0, url.pathname.length - new URL(path, url).pathname.length);
  if (!url.pathname.startsWith("/runtime/")) return headers;
  const match = prefix.match(SCOPED_APP_PATH);
  if (!match?.[1]) throw new Error("App runtime path is not scoped");
  headers["x-forwarded-host"] = url.host;
  headers["x-forwarded-proto"] = url.protocol.slice(0, -1);
  headers["x-forwarded-prefix"] = originScoped ? "" : prefix;
  const originHeader = request.headers.get("origin");
  const allowedOrigin = originHeader
    ? isSameAttemptAppOrigin(originHeader, url, match[1])
    : undefined;
  if (allowedOrigin) headers["origin"] = allowedOrigin;
  const cookies = request.headers
    .get("cookie")
    ?.split(";")
    .map((v) => v.trim())
    .filter((v) => {
      const idx = v.indexOf("=");
      return (
        idx > 0 && COOKIE_NAME.test(v.slice(0, idx)) && !PROTECTED_COOKIE.test(v.slice(0, idx))
      );
    });
  if (cookies?.length) headers["cookie"] = cookies.join("; ");
  return headers;
}

export function appRuntimeSocketContext(request: Request, path: string, originScoped = false) {
  const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
  return {
    headers: appRuntimeHeaders(request, path, originScoped),
    ...(protocol && WS_PROTO.test(protocol) ? { protocol } : {}),
  };
}

export function scopeAppCookies(response: Response, path: string, originScoped = false) {
  if (!SCOPED_APP_PATH.test(path)) throw new Error("App cookie path is not scoped");
  const headers = new Headers(response.headers);
  const cookies = headers.getSetCookie().flatMap((v) => v.split(/,(?=\s*[A-Za-z0-9._~-]+=)/));
  headers.delete("set-cookie");
  for (const cookie of cookies) {
    const [pair, ...attrs] = cookie.split(";").map((v) => v.trim());
    const idx = pair?.indexOf("=") ?? -1;
    if (!pair || idx <= 0) continue;
    const name = pair.slice(0, idx);
    if (!COOKIE_NAME.test(name) || isProtectedCookieName(name)) continue;
    const safe = attrs.filter(
      (v) => !/^(?:domain|path|samesite|secure|partitioned)(?:\s*=|$)/i.test(v),
    );
    headers.append(
      "set-cookie",
      [
        pair,
        ...safe,
        `Path=${originScoped ? "/" : path}`,
        "SameSite=None",
        "Secure",
        "Partitioned",
      ].join("; "),
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
