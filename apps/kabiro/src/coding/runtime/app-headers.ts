import { kabiroRequestURL } from "../../platform/server/http";

const SCOPED_APP_PATH =
  /^\/runtime\/([0-9a-f-]{36})\/(app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)$/;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const PROTECTED_COOKIE = /^(?:__Host-|__Secure-)?(?:kabiro[._-]|better-auth[._-])/i;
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
  const [pathOnly] = normalized.split(/[?#]/, 1);
  let cur = pathOnly ?? "/";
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
  const m = LOCAL_ACTOR_URL.exec(raw.trim());
  const port = m?.[1] ? Number(m[1]) : 0;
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

function isSameAttemptAppOrigin(originHeader: string, targetURL: URL, attemptID: string) {
  if (originHeader === targetURL.origin) return targetURL.origin;
  let c: URL;
  try {
    c = new URL(originHeader);
  } catch {
    return undefined;
  }
  if (c.origin !== originHeader || c.protocol !== targetURL.protocol || c.port !== targetURL.port)
    return undefined;
  const [tDot, cDot] = [targetURL.hostname.indexOf("."), c.hostname.indexOf(".")];
  const tSuffix = tDot > 0 ? targetURL.hostname.slice(tDot) : "";
  if (cDot <= 0 || !tSuffix.startsWith(".runtime.") || tSuffix !== c.hostname.slice(cDot))
    return undefined;
  const label = new RegExp(`^${attemptID.replaceAll("-", "")}(?:-app|app-[a-z][a-z0-9-]{0,26})$`);
  return label.test(targetURL.hostname.slice(0, tDot)) && label.test(c.hostname.slice(0, cDot))
    ? c.origin
    : undefined;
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
      if (idx <= 0) return false;
      const name = v.slice(0, idx);
      return COOKIE_NAME.test(name) && !PROTECTED_COOKIE.test(name);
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
    if (!pair) continue;
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const name = pair.slice(0, idx);
    if (
      !COOKIE_NAME.test(name) ||
      /^(?:__Host-|__Secure-)/i.test(name) ||
      PROTECTED_COOKIE.test(name)
    )
      continue;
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
