import { invalidateDeveloperIDEEndpoint } from "#runtime-kubernetes/developer-ide";
import { CommandError } from "../command-error";
import { json } from "../http";
import {
  scopeRuntimeEmbedding,
  scopeTheiaConnectionCookie,
  theiaConnectionToken,
} from "../runtime/api";
import { developerIDEPath } from "./developer-ide-access";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import { boundedSourceBody } from "./source-body";

const editorApplicationFile = /^\/[\w.-]+\.(?:js|css|wasm|woff2?|ttf|svg)$/;
const hashedEditorApplicationFile =
  /^\/(?:[\w.-]+\.[0-9a-f]{8,}|[0-9a-f]{16,})\.(?:js|css|woff2?|ttf|svg|wasm)$/i;

export function reconnectingEditorDocument() {
  // Only the initial, unsuccessful document retries its read. A working Theia
  // document never receives this timer, so dirty buffers are not reloaded.
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="1"><title>Opening your editor</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif}p{max-width:36ch;padding:24px;text-align:center}</style></head><body><p role="status">Reconnecting to your editor…</p></body></html>`,
    {
      status: 503,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "retry-after": "1",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
      },
    },
  );
}

function buildUpstreamHeaders(request: Request, application: boolean): Headers {
  const headers = new Headers();
  for (const name of ["accept", "accept-language", "content-type", "if-none-match"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Theia's own application files are large and identical for every user. They
  // pass through in the encoding the browser negotiated; fingerprinted bundles
  // are cached immutably while unhashed entry files revalidate by ETag.
  const encoding = request.headers.get("accept-encoding");
  if (application && encoding) headers.set("accept-encoding", encoding);
  const token = theiaConnectionToken(request.headers);
  if (token) headers.set("cookie", `theia-connection-token=${token}`);
  return headers;
}

function applicationCacheControl(suffix: string, upstream: Response): string {
  if (![200, 304].includes(upstream.status)) return "no-store";
  if (hashedEditorApplicationFile.test(suffix)) return "private, max-age=3600, immutable";
  return upstream.headers.has("etag") ? "private, no-cache" : "no-store";
}

function buildProxyHeaders(
  upstream: Response,
  target: URL,
  origin: string,
  userID: string,
  epoch: number,
  application: boolean,
  method: string,
  suffix: string,
): Headers {
  const outgoing = new Headers(upstream.headers);
  outgoing.delete("set-cookie");
  if (application) {
    outgoing.set("vary", "Accept-Encoding");
    outgoing.set("cache-control", applicationCacheControl(suffix, upstream));
  } else {
    outgoing.delete("content-length");
    outgoing.delete("content-encoding");
    const isIndex = suffix === "/" || suffix === "/index.html";
    const cacheableIndex = method === "GET" && isIndex && [200, 304].includes(upstream.status);
    outgoing.set("cache-control", cacheableIndex ? "private, no-cache" : "no-store");
  }
  const location = upstream.headers.get("location");
  if (location) {
    const redirected = new URL(location, target);
    if (redirected.origin !== origin) throw new Error("Editor attempted an external redirect");
    outgoing.set(
      "location",
      `${developerIDEPath(userID, epoch).slice(0, -1)}${redirected.pathname}${redirected.search}`,
    );
  }
  return outgoing;
}

function applyTheiaConnectionCookie(
  response: Response,
  upstreamHeaders: Headers,
  userID: string,
  epoch: number,
) {
  const connectionCookie = upstreamHeaders
    .get("set-cookie")
    ?.match(/(?:^|,\s*)theia-connection-token=([A-Za-z0-9._~-]{1,256})(?:;|$)/);
  if (!connectionCookie) return;
  const scoped = scopeTheiaConnectionCookie(
    new Response(null, { headers: upstreamHeaders }),
    developerIDEPath(userID, epoch),
  ).headers.get("set-cookie");
  if (scoped) response.headers.set("set-cookie", scoped);
}

type UpstreamFetchResult =
  | { kind: "invalid-path" }
  | { kind: "ok"; upstream: Response; origin: string; target: URL };

async function fetchUpstreamWithRefresh(input: {
  request: Request;
  editors: ReturnType<typeof createDeveloperIDEController>;
  userID: string;
  epoch: number;
  suffix: string;
  search: string;
  headers: Headers;
  body: Uint8Array<ArrayBuffer> | undefined;
  signal: AbortSignal;
  application: boolean;
}): Promise<UpstreamFetchResult> {
  const unavailable = () =>
    new CommandError("unavailable", "Editor connection is temporarily unavailable");
  const fetchTarget = (target: URL) =>
    fetch(target, {
      method: input.request.method,
      headers: input.headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
      signal: input.signal,
      redirect: "manual",
      ...(input.application ? { decompress: false } : {}),
    });

  const origin = await input.editors.connection(input.userID, input.epoch);
  const target = new URL(`${input.suffix}${input.search}`, origin);
  if (target.origin !== origin) return { kind: "invalid-path" };

  try {
    return { kind: "ok", upstream: await fetchTarget(target), origin, target };
  } catch {
    if (input.signal.aborted) throw unavailable();
  }

  invalidateDeveloperIDEEndpoint(input.userID, input.epoch);
  const refreshedOrigin = await input.editors.connection(input.userID, input.epoch);
  if (refreshedOrigin === origin) throw unavailable();
  const refreshedTarget = new URL(`${input.suffix}${input.search}`, refreshedOrigin);
  if (refreshedTarget.origin !== refreshedOrigin) return { kind: "invalid-path" };

  const upstream = await fetchTarget(refreshedTarget).catch(() => {
    throw unavailable();
  });
  return { kind: "ok", upstream, origin: refreshedOrigin, target: refreshedTarget };
}

export type ProxyEditorResult =
  | { kind: "direct"; response: Response }
  | { kind: "track"; response: Response };

export async function proxyEditorUpstream(input: {
  request: Request;
  url: URL;
  editors: ReturnType<typeof createDeveloperIDEController>;
  kabiroOrigin: string;
  userID: string;
  epoch: number;
  suffix: string;
  signal: AbortSignal;
  initialDocument: boolean;
}): Promise<ProxyEditorResult> {
  const application = input.request.method === "GET" && editorApplicationFile.test(input.suffix);
  const headers = buildUpstreamHeaders(input.request, application);
  const body =
    input.request.method !== "GET" && input.request.method !== "HEAD"
      ? await boundedSourceBody(input.request, input.signal)
      : undefined;

  const fetched = await fetchUpstreamWithRefresh({
    request: input.request,
    editors: input.editors,
    userID: input.userID,
    epoch: input.epoch,
    suffix: input.suffix,
    search: input.url.search,
    headers,
    body,
    signal: input.signal,
    application,
  });
  if (fetched.kind === "invalid-path") {
    return { kind: "direct", response: json({ error: "Editor path is invalid" }, 400) };
  }
  const { upstream, origin, target } = fetched;
  if (input.initialDocument && upstream.status === 503) {
    await upstream.body?.cancel();
    return {
      kind: "direct",
      response: scopeRuntimeEmbedding(reconnectingEditorDocument(), input.kabiroOrigin),
    };
  }
  const outgoing = buildProxyHeaders(
    upstream,
    target,
    origin,
    input.userID,
    input.epoch,
    application,
    input.request.method,
    input.suffix,
  );
  const response = new Response(upstream.body, { status: upstream.status, headers: outgoing });
  applyTheiaConnectionCookie(response, upstream.headers, input.userID, input.epoch);
  return { kind: "track", response };
}
