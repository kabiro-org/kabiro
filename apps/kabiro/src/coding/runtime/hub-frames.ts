import { kabiroRequestURL } from "../../platform/server/request-origin";

export { RuntimeParentOperationError } from "#domain/runtime";

export type RuntimeProcessSnapshot = {
  name: string;
  label?: string;
  state: "starting" | "running" | "stopping" | "stopped" | "failed";
  output: string;
  startedAt?: string;
  exitCode?: number;
};

interface ProcessEventSubscription {
  readonly attemptID: string;
  readonly accessToken: string;
  changed(): void;
  close(): void;
}

export class RuntimeProcessEvents {
  readonly #subscriptions = new Set<ProcessEventSubscription>();
  constructor(private readonly read: (attemptID: string) => RuntimeProcessSnapshot[]) {}

  subscribe(attemptID: string, accessToken: string, signal: AbortSignal) {
    if (
      this.#subscriptions.size >= 128 ||
      [...this.#subscriptions].filter((entry) => entry.attemptID === attemptID).length >= 8
    )
      throw new Error("Process event subscription limit reached");
    const encoder = new TextEncoder();
    let subscription: ProcessEventSubscription | undefined;
    let dirty = true;
    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const send = () => {
      timer = undefined;
      if (ended || !dirty || (controller.desiredSize ?? 0) <= 0) return;
      dirty = false;
      controller.enqueue(
        encoder.encode(
          `event: snapshot\ndata: ${JSON.stringify({ processes: this.read(attemptID).slice(0, 16) })}\n\n`,
        ),
      );
    };
    const close = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      clearInterval(keepalive);
      signal.removeEventListener("abort", close);
      if (subscription) this.#subscriptions.delete(subscription);
      controller.close();
    };
    const body = new ReadableStream<Uint8Array>({
      start: (target) => {
        controller = target;
        subscription = {
          attemptID,
          accessToken,
          close,
          changed: () => {
            dirty = true;
            if (!timer && !ended) timer = setTimeout(send, 50);
          },
        };
        this.#subscriptions.add(subscription);
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) {
          close();
          return;
        }
        send();
        keepalive = setInterval(() => {
          if (!ended && (controller.desiredSize ?? 0) > 0)
            controller.enqueue(encoder.encode(": keepalive\n\n"));
        }, 30_000);
        keepalive.unref();
      },
      pull: () => send(),
      cancel: () => {
        // Cancellation already closes the stream; only remove timers and ownership.
        ended = true;
        clearTimeout(timer);
        clearInterval(keepalive);
        signal.removeEventListener("abort", close);
        if (subscription) this.#subscriptions.delete(subscription);
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  }
  changed(attemptID: string) {
    for (const subscription of this.#subscriptions)
      if (subscription.attemptID === attemptID) subscription.changed();
  }
  hasView(attemptID: string) {
    return [...this.#subscriptions].some((subscription) => subscription.attemptID === attemptID);
  }
  closeAttempt(attemptID: string) {
    for (const subscription of this.#subscriptions)
      if (subscription.attemptID === attemptID) subscription.close();
  }
  revokeAccess(accessToken: string) {
    for (const subscription of this.#subscriptions)
      if (subscription.accessToken === accessToken) subscription.close();
  }
}

export const HUB_PROTOCOL = "kabiro-runtime-connector-v1";
const MAX_RESPONSE_COOKIES = 128;
const MAX_RESPONSE_COOKIE_BYTES = 64 << 10;
const MAX_BROWSER_APP_HEADERS = 128;
const MAX_BROWSER_APP_HEADER_BYTES = 64 << 10;
const MAX_APP_AUTHORIZATION_BYTES = 16 << 10;
export const MAX_BROWSER_SOCKET_FRAME_BYTES = 64 << 10;
export const MAX_BROWSER_SOCKET_QUEUE_BYTES = 1 << 20;

export type RuntimeSocketData =
  | {
      readonly kind: "connector";
      readonly role: "parent" | "child";
      readonly attemptID: string;
      readonly generation: number;
    }
  | {
      readonly kind: "browser";
      readonly attemptID: string;
      readonly channel: string;
      readonly path: string;
      readonly theiaConnectionToken?: string;
      readonly accessToken?: string;
      readonly headers?: Record<string, string>;
      readonly protocol?: string;
    };

export type ConnectorMessage = {
  type: string;
  role?: string;
  phase?: string;
  process?: string;
  processLabel?: string;
  processState?: string;
  startedAt?: string;
  exitCode?: number;
  terminalId?: string;
  terminalCount?: number;
  terminalBusy?: number;
  terminalRevision?: number;
  commandCount?: number;
  channels?: Array<{ name?: string; kind?: string; target?: string }>;
  sourceEpoch?: number;
  error?: string;
  streamId?: string;
  status?: number;
  headers?: Record<string, string>;
  cookies?: string[];
  data?: string;
  messageType?: number;
  protocol?: string;
  theiaConnectionToken?: string;
  operationId?: string;
  action?: string;
  commitSha?: string;
  remoteSha?: string;
};

export type ParentOperationResult = { commitSHA?: string; remoteSHA?: string; data?: string };
export type BrowserAppIdentity = { actorUID: string; generation: number; target: string };
export type BrowserAppFrame = { messageType: 1 | 2; data: Uint8Array };
export type ConnectorAuthority = {
  parentHash: string;
  childHash: string;
  generation: number;
  actorUID?: string;
};
export type StatusObservation = {
  authority: ConnectorAuthority | undefined;
  terminal: boolean;
  timer?: Timer;
};
export type AttemptActivity = {
  lastUse: number;
  terminals: number | null;
  busyTerminals: number | null;
  terminalObservedAt: number;
  revision: number;
};
export type ProcessMap = Map<string, RuntimeProcessSnapshot>;

export function createControlledStream<T>(
  cancel: () => void,
  strategy: QueuingStrategy<T>,
): { stream: ReadableStream<T>; controller: ReadableStreamDefaultController<T> } {
  let controller: ReadableStreamDefaultController<T> | undefined;
  const stream = new ReadableStream<T>(
    {
      start(value) {
        controller = value;
      },
      cancel,
    },
    strategy,
  );
  if (!controller) throw new Error("ReadableStream controller was not initialized");
  return { stream, controller };
}

export function browserAppRequestHeaders(input: Headers) {
  const connection = new Set(
    input
      .get("connection")
      ?.split(",")
      .map((name) => name.trim().toLowerCase()),
  );
  const headers: Record<string, string> = {};
  let appAuthorization: string | undefined;
  let count = 0;
  let bytes = 0;
  for (const [name, value] of input) {
    if (
      connection.has(name) ||
      /^(?:host|content-length|connection|keep-alive|te|trailer|transfer-encoding|upgrade|forwarded|via|x-real-ip)$/.test(
        name,
      ) ||
      /^(?:proxy-|x-forwarded-|x-kabiro-|ate-|sec-websocket-|x-original-|x-rewrite-)/.test(name)
    )
      continue;
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (
      ++count > MAX_BROWSER_APP_HEADERS ||
      bytes > MAX_BROWSER_APP_HEADER_BYTES ||
      /[^\t\x20-\x7e\x80-\xff]/.test(value)
    )
      throw new Error("Invalid Browser App request headers");
    if (name === "authorization") {
      if (
        Buffer.byteLength(value) > MAX_APP_AUTHORIZATION_BYTES ||
        /[^\x20-\x7e\x80-\xff]/.test(value)
      )
        throw new Error("Invalid Browser App authorization");
      appAuthorization = value;
    } else headers[name] = value;
  }
  return { headers, ...(appAuthorization ? { appAuthorization } : {}) };
}

export function runtimeResponseHeaders(message: ConnectorMessage) {
  const headers = new Headers(message.headers);
  if (message.cookies === undefined) return headers;
  if (!Array.isArray(message.cookies) || message.cookies.length > MAX_RESPONSE_COOKIES)
    throw new Error("Invalid runtime response cookies");
  headers.delete("set-cookie");
  let bytes = 0;
  for (const cookie of message.cookies) {
    if (
      typeof cookie !== "string" ||
      !cookie ||
      cookie.length > MAX_RESPONSE_COOKIE_BYTES ||
      /[^\t\x20-\x7e\x80-\xff]/.test(cookie)
    )
      throw new Error("Invalid runtime response cookies");
    bytes += Buffer.byteLength(cookie);
    if (bytes > MAX_RESPONSE_COOKIE_BYTES) throw new Error("Invalid runtime response cookies");
    headers.append("set-cookie", cookie);
  }
  return headers;
}

export function isAppProcessName(value: string | undefined): value is string {
  return value === "app" || /^app-[a-z][a-z0-9-]{0,26}$/.test(value ?? "");
}

const STRIPPED_RUNTIME_HEADERS = new Set([
  "authorization",
  "cookie",
  "connection",
  "host",
  "origin",
  "proxy-authorization",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
  "upgrade",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-prefix",
  "forwarded",
]);

export function safeRuntimeHeaders(headers: Headers) {
  const result: Record<string, string> = {};
  for (const [name, value] of headers)
    if (!STRIPPED_RUNTIME_HEADERS.has(name.toLowerCase())) result[name] = value;
  return result;
}

function isSameAttemptAppOrigin(
  originHeader: string,
  targetURL: URL,
  attemptID: string,
): string | undefined {
  if (originHeader === targetURL.origin) return targetURL.origin;
  let candidate: URL;
  try {
    candidate = new URL(originHeader);
  } catch {
    return undefined;
  }
  if (
    candidate.origin !== originHeader ||
    candidate.protocol !== targetURL.protocol ||
    candidate.port !== targetURL.port
  )
    return undefined;
  const targetDot = targetURL.hostname.indexOf(".");
  const candidateDot = candidate.hostname.indexOf(".");
  if (targetDot <= 0 || candidateDot <= 0) return undefined;
  const targetSuffix = targetURL.hostname.slice(targetDot);
  if (
    targetSuffix !== candidate.hostname.slice(candidateDot) ||
    !targetSuffix.startsWith(".runtime.")
  )
    return undefined;
  const appLabelPattern = new RegExp(
    `^${attemptID.replaceAll("-", "")}(?:-app|app-[a-z][a-z0-9-]{0,26})$`,
  );
  return appLabelPattern.test(targetURL.hostname.slice(0, targetDot)) &&
    appLabelPattern.test(candidate.hostname.slice(0, candidateDot))
    ? candidate.origin
    : undefined;
}

export function appRuntimeHeaders(request: Request, path: string, originScoped = false) {
  const headers = safeRuntimeHeaders(request.headers);
  const url = kabiroRequestURL(request, process.env["KABIRO_BASE_URL"]);
  const prefix = url.pathname.slice(0, url.pathname.length - new URL(path, url).pathname.length);
  if (!url.pathname.startsWith("/runtime/")) return headers;
  const match = prefix.match(
    /^\/runtime\/([a-f0-9-]{36})\/(app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)$/,
  );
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
    .map((value) => value.trim())
    .filter((value) => {
      const name = value.slice(0, value.indexOf("="));
      return (
        /^[A-Za-z0-9._~-]+$/.test(name) &&
        !/^(?:__Host-|__Secure-)?(?:kabiro[._-]|better-auth[._-]|theia-connection-token)/i.test(
          name,
        )
      );
    });
  if (cookies?.length) headers["cookie"] = cookies.join("; ");
  return headers;
}

export function appRuntimeSocketContext(request: Request, path: string, originScoped = false) {
  const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
  return {
    headers: appRuntimeHeaders(request, path, originScoped),
    ...(protocol && /^[!#$%&'*+.^_`|~A-Za-z0-9-]{1,128}$/.test(protocol) ? { protocol } : {}),
  };
}

export function theiaConnectionToken(headers: Headers) {
  const cookie = headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("theia-connection-token="));
  const token = cookie?.slice("theia-connection-token=".length);
  return token && token.length <= 256 && /^[A-Za-z0-9._~-]+$/.test(token) ? token : undefined;
}

export function scopeAppCookies(response: Response, path: string, originScoped = false) {
  if (!/^\/runtime\/[a-f0-9-]{36}\/(app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)$/.test(path))
    throw new Error("App cookie path is not scoped");
  const headers = new Headers(response.headers);
  const cookies = headers
    .getSetCookie()
    .flatMap((value) => value.split(/,(?=\s*[A-Za-z0-9._~-]+=)/));
  headers.delete("set-cookie");
  for (const cookie of cookies) {
    const [pair, ...attributes] = cookie.split(";").map((value) => value.trim());
    if (!pair) continue;
    const name = pair.slice(0, pair.indexOf("="));
    if (
      !/^[A-Za-z0-9._~-]+$/.test(name) ||
      /^(?:__Host-|(?:__Secure-)?(?:kabiro[._-]|better-auth[._-]|theia-connection-token))/i.test(
        name,
      )
    )
      continue;
    const safe = attributes.filter(
      (value) => !/^(?:domain|path|samesite|secure|partitioned)(?:\s*=|$)/i.test(value),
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

export function scopeTheiaConnectionCookie(response: Response, runtimePath: string) {
  const token = response.headers
    .get("set-cookie")
    ?.match(/(?:^|,\s*)theia-connection-token=([^;]+)/)?.[1];
  if (!token || !/^[A-Za-z0-9._~-]{1,256}$/.test(token)) return response;
  const headers = new Headers(response.headers);
  headers.set(
    "set-cookie",
    `theia-connection-token=${token}; Path=${runtimePath}; HttpOnly; SameSite=None; Secure; Partitioned`,
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function validateBrowserAppSocketPath(path: string): void {
  const target = new URL(path, "http://browser.internal");
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.length > 16 << 10 ||
    /[\r\n\0\\]/.test(path) ||
    target.origin !== "http://browser.internal" ||
    target.hash
  )
    throw new Error("Browser App WebSocket path is invalid");
}

export function parseBrowserAppSocketProtocol(headers: Headers): string {
  const protocols = headers.get("sec-websocket-protocol")?.split(",") ?? [];
  if (
    protocols.length > 16 ||
    protocols.some((value) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(value.trim()))
  )
    throw new Error("Browser App WebSocket protocol is invalid");
  return protocols[0]?.trim() ?? "";
}
