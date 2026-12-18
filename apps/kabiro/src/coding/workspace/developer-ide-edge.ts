import type { ServerWebSocket } from "bun";
import { and, eq, exists, isNull } from "drizzle-orm";
import { hasActivePolicySession } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import { authUser, projectMembership } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  buildGrantRedeemResponse,
  createGrantCache,
  type RuntimeIdentityPolicyReader,
  readGrantCookies,
} from "../../platform/access/runtime";
import { json, kabiroRequestURL } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { developerIDEOrigin } from "../../shared/runtime-origins";
import { scopeRuntimeEmbedding } from "../runtime/api";
import type { createDeveloperIDERuntime } from "./developer-ide-runtime";
import { boundedSourceBody, linkAbortSignal, trackStreamingResponse } from "./source-cache";
import type { createWorkspaceSourceController } from "./source-controller";

function resolveDeveloperIDEOrigin(configuredURL?: string): string {
  const raw = (configuredURL ?? process.env["KABIRO_DEVELOPER_IDE_URL"])?.trim();
  if (!raw) throw new CommandError("unavailable", "Developer IDE service is not configured");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CommandError("unavailable", "Developer IDE service URL is invalid");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  )
    throw new CommandError("unavailable", "Developer IDE service URL is invalid");
  return parsed.origin;
}

export async function resolveDeveloperIDEConnection(
  database: ReturnType<typeof createDatabase>,
  userID: string,
  configuredURL?: string,
): Promise<string> {
  const [access] = await database.db
    .select({
      administratorSince: authUser.administratorSince,
      isDeveloper: exists(
        database.db
          .select({ userID: projectMembership.userId })
          .from(projectMembership)
          .where(
            and(eq(projectMembership.userId, userID), eq(projectMembership.role, "developer")),
          ),
      ),
    })
    .from(authUser)
    .where(and(eq(authUser.id, userID), isNull(authUser.disabledAt)));
  if (!access) throw new CommandError("forbidden", "Account access is disabled");
  if (!access.administratorSince && !access.isDeveloper)
    throw new CommandError("forbidden", "Developer access required");
  return resolveDeveloperIDEOrigin(configuredURL);
}

const THEIA_TOKEN_RE = /^[A-Za-z0-9._~-]{1,256}$/;

function theiaConnectionToken(headers: Headers) {
  const tok = headers
    .get("cookie")
    ?.split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith("theia-connection-token="))
    ?.slice(23);
  return tok && THEIA_TOKEN_RE.test(tok) ? tok : undefined;
}

function scopeTheiaConnectionCookie(headers: Headers, runtimePath: string): string | undefined {
  const rawCookies = headers.getSetCookie();
  const candidates = rawCookies.length ? rawCookies : [headers.get("set-cookie") ?? ""];
  for (const header of candidates) {
    const tok = header.match(/(?:^|,\s*)theia-connection-token=([^;,]+)(?:;|,|$)/)?.[1];
    if (tok && THEIA_TOKEN_RE.test(tok)) {
      return `theia-connection-token=${tok}; Path=${runtimePath}; HttpOnly; SameSite=None; Secure; Partitioned`;
    }
  }
  return undefined;
}

export interface DeveloperIDEGrant {
  readonly userID: string;
  readonly sessionID: string;
  readonly expires: number;
  readonly embedded: boolean;
}
type CachedIDEGrant = DeveloperIDEGrant & {
  readonly kind: "exchange" | "access";
  endpoint: string | null;
  verified: boolean;
};
export const developerIDEPath = (userID: string, epoch = 1) => `/editor/${userID}/${epoch}/`;

const MAX_IDE_GRANTS = 4_096;

export interface DeveloperEditorSocketData {
  readonly kind: "developer-editor";
  readonly token: string;
  readonly userID: string;
  readonly backendURL: string;
  readonly connectionToken?: string;
}
type EditorSocket = ServerWebSocket<DeveloperEditorSocketData>;
const BackendWebSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};
interface Connection {
  readonly backend: WebSocket;
  readonly queue: Array<string | Uint8Array>;
  bytes: number;
  readonly deadline: ReturnType<typeof setTimeout>;
}

const editorRoute = /^\/editor\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/1(\/.*)$/;
const sourceContextRoute = /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/context$/;
const sourceActionRoute =
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|files|read|write|mkdir|rename|delete|search|events)$/;
const editorApplicationFile =
  /^\/(?:[\w.-]+\/)*[\w.-]+\.(?:m?js|css|json|map|wasm|woff2?|ttf|eot|svg)$/;
export const IDE_ACCENT_PATTERN = /^#[0-9a-f]{3,8}$/i;
export const IDE_SURFACE_PATTERN = /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/;
export const isEditorApplicationFile = (suffix: string) =>
  !suffix.startsWith("/__kabiro/") &&
  editorApplicationFile.test(suffix) &&
  !suffix.split("/").includes("..");

function buildKabiroOriginMeta(kabiroOrigin: string): string {
  const origin = new URL(kabiroOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== kabiroOrigin)
    throw new Error("Kabiro embedding requires its configured HTTP origin");
  return `<meta name="kabiro-origin" content="${origin.origin.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">`;
}

function injectKabiroOriginMeta(response: Response, originMeta: string): Response {
  if (!response.body || !response.headers.get("content-type")?.includes("text/html"))
    return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("etag");
  const transformed = new HTMLRewriter()
    .on('meta[name="kabiro-origin"]', {
      element(el) {
        el.remove();
      },
    })
    .on("head", {
      element(head) {
        head.prepend(originMeta, { html: true });
      },
    })
    .transform(response);
  return new Response(transformed.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function parseEditorRoute(request: Request, kabiroOrigin: string) {
  const url = kabiroRequestURL(request, kabiroOrigin);
  const matched = url.pathname.match(editorRoute);
  return matched?.[1] && matched[2] ? { url, userID: matched[1], suffix: matched[2] } : null;
}

const reconnectingEditorDocument = () =>
  new Response(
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

function formatUpstreamResponse(
  upstream: Response,
  target: URL,
  origin: string,
  userID: string,
  application: boolean,
  method: string,
  suffix: string,
) {
  const outgoing = new Headers(upstream.headers);
  outgoing.delete("set-cookie");
  const okStatus = upstream.status === 200 || upstream.status === 304;
  const isIndex = suffix === "/" || suffix === "/index.html";
  if (application) {
    outgoing.set("vary", "Accept-Encoding");
    outgoing.set("cache-control", okStatus ? "private, max-age=86400, immutable" : "no-store");
  } else {
    outgoing.delete("content-length");
    outgoing.delete("content-encoding");
    outgoing.set(
      "cache-control",
      method === "GET" && isIndex && okStatus ? "private, no-cache" : "no-store",
    );
  }
  const location = upstream.headers.get("location");
  if (location) {
    const redirected = new URL(location, target);
    if (redirected.origin !== origin) throw new Error("Editor attempted an external redirect");
    outgoing.set(
      "location",
      `${developerIDEPath(userID).slice(0, -1)}${redirected.pathname}${redirected.search}`,
    );
  }
  const formatted = new Response(upstream.body, { status: upstream.status, headers: outgoing });
  const scoped = scopeTheiaConnectionCookie(upstream.headers, developerIDEPath(userID));
  if (scoped) formatted.headers.set("set-cookie", scoped);
  return formatted;
}

async function proxyEditorUpstream(input: {
  request: Request;
  url: URL;
  endpoint: string;
  kabiroOrigin: string;
  originMeta: string;
  userID: string;
  suffix: string;
  signal: AbortSignal;
  initialDocument: boolean;
}): Promise<{ kind: "direct" | "track"; response: Response }> {
  const { request, url, userID, suffix, kabiroOrigin, originMeta, endpoint: origin } = input;
  const application =
    (request.method === "GET" || request.method === "HEAD") && isEditorApplicationFile(suffix);
  const headers = new Headers();
  for (const name of [
    "accept",
    "accept-language",
    "content-type",
    "if-modified-since",
    "if-none-match",
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const encoding = application ? request.headers.get("accept-encoding") : null;
  if (encoding) headers.set("accept-encoding", encoding);
  else if (application) headers.set("accept-encoding", "identity");
  const token = theiaConnectionToken(request.headers);
  if (token) headers.set("cookie", `theia-connection-token=${token}`);
  const body =
    request.method !== "GET" && request.method !== "HEAD"
      ? await boundedSourceBody(request, input.signal)
      : undefined;

  const target = new URL(`${suffix}${url.search}`, origin);
  if (target.origin !== origin)
    return { kind: "direct", response: json({ error: "Editor path is invalid" }, 400) };

  const upstream = await fetch(target, {
    method: request.method,
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: application ? request.signal : input.signal,
    redirect: "manual",
    ...(application ? { decompress: false } : {}),
  }).catch(() => {
    throw new CommandError("unavailable", "Editor connection is temporarily unavailable");
  });

  if (input.initialDocument && upstream.status === 503) {
    await upstream.body?.cancel();
    return {
      kind: "direct",
      response: scopeRuntimeEmbedding(reconnectingEditorDocument(), kabiroOrigin),
    };
  }
  const formatted = formatUpstreamResponse(
    upstream,
    target,
    origin,
    userID,
    application,
    request.method,
    suffix,
  );
  if (application)
    return { kind: "direct", response: scopeRuntimeEmbedding(formatted, kabiroOrigin) };
  const isIndex = request.method === "GET" && (suffix === "/" || suffix === "/index.html");
  return {
    kind: "track",
    response:
      isIndex && upstream.status === 200
        ? injectKabiroOriginMeta(formatted, originMeta)
        : formatted,
  };
}

export function createDeveloperIDEEdge(
  database: ReturnType<typeof createDatabase>,
  configuredIDEURL: string | ((userID: string) => Promise<string>) | undefined,
  sources: ReturnType<typeof createWorkspaceSourceController>,
  kabiroOrigin: string,
  runtime: ReturnType<typeof createDeveloperIDERuntime>,
  options?: { now?: () => number; policy?: RuntimeIdentityPolicyReader },
) {
  const originMeta = buildKabiroOriginMeta(kabiroOrigin);
  const resolveEndpoint =
    typeof configuredIDEURL === "function"
      ? configuredIDEURL
      : (userID: string) => resolveDeveloperIDEConnection(database, userID, configuredIDEURL);
  const sockets = new Map<EditorSocket, Connection>();
  const requests = new Map<AbortController, string>();
  const now = options?.now ?? Date.now;
  const grants = createGrantCache<CachedIDEGrant>({
    maxGrants: MAX_IDE_GRANTS,
    now,
    onRevoke: (token) => {
      runtime.revokeEditor(token);
      for (const [socket] of sockets)
        if (socket.data.token === token) socket.close(1008, "Editor access revoked");
      for (const [controller, owner] of requests) if (owner === token) controller.abort();
    },
  });
  const grantMatches = (grant: CachedIDEGrant, url: URL, userID: string) =>
    grant.userID === userID && url.origin === developerIDEOrigin(kabiroOrigin, grant.userID);

  async function hasValidSession(grant: DeveloperIDEGrant): Promise<boolean> {
    if (grant.expires <= now()) return false;
    return hasActivePolicySession(database.db, {
      userId: grant.userID,
      sessionId: grant.sessionID,
      policy: options?.policy?.(),
    });
  }

  async function validEndpoint(grant: CachedIDEGrant): Promise<string | null> {
    if (!(await hasValidSession(grant))) return null;
    try {
      const endpoint = await resolveEndpoint(grant.userID);
      grant.endpoint = endpoint;
      grant.verified = true;
      return endpoint;
    } catch (cause) {
      if (cause instanceof CommandError) return null;
      throw cause;
    }
  }

  async function authorizeAccess(request: Request, userID: string, requireFresh = false) {
    const tokens = readGrantCookies(request, "kabiro_editor_access");
    if (!tokens.length) return undefined;
    const url = kabiroRequestURL(request, kabiroOrigin);
    const currentNow = now();
    for (const token of tokens) {
      const grant = grants.get(token);
      if (grant?.kind !== "access" || !grantMatches(grant, url, userID)) continue;
      if (grant.expires <= currentNow) {
        grants.revoke(token);
        continue;
      }
      if (!requireFresh && grant.endpoint && grant.verified)
        return { token, grant, endpoint: grant.endpoint };
      const endpoint = await validEndpoint(grant);
      if (!endpoint || grants.get(token) !== grant) {
        grants.revoke(token);
        continue;
      }
      return { token, grant, endpoint };
    }
    return undefined;
  }

  async function authorizeSocketRequest(request: Request) {
    const parsed = parseEditorRoute(request, kabiroOrigin);
    if (!parsed || request.headers.get("origin") !== parsed.url.origin)
      return { ok: false as const, response: json({ error: "Editor origin is invalid" }, 403) };
    const authorized = await authorizeAccess(request, parsed.userID, true);
    if (!authorized)
      return { ok: false as const, response: json({ error: "Editor access required" }, 401) };
    return { ok: true as const, parsed, authorized };
  }

  async function redeemExchangeGrant(url: URL, userID: string) {
    const grantParam = url.searchParams.get("kabiro-grant");
    const exchange = grantParam ? grants.get(grantParam) : undefined;
    if (!grantParam || exchange?.kind !== "exchange" || !grantMatches(exchange, url, userID))
      return undefined;
    const endpoint = await validEndpoint(exchange);
    if (!endpoint || grants.get(grantParam) !== exchange) {
      grants.revoke(grantParam);
      return undefined;
    }
    const accessToken = grants.replace(grantParam, {
      ...exchange,
      kind: "access",
      endpoint,
      verified: true,
    });
    if (!accessToken) return undefined;
    url.searchParams.delete("kabiro-grant");
    return buildGrantRedeemResponse({
      url,
      cookieName: "kabiro_editor_access",
      accessToken,
      cookiePath: developerIDEPath(userID),
      embedded: exchange.embedded,
      noStore: true,
    });
  }

  async function dispatchTracked(
    parsed: NonNullable<ReturnType<typeof parseEditorRoute>>,
    request: Request,
    authorized: NonNullable<Awaited<ReturnType<typeof authorizeAccess>>>,
    signal: AbortSignal,
    initialDocument: boolean,
  ) {
    const scopedReq = new Request(request, { signal });
    const execution = await runtime.route(parsed.suffix, scopedReq, authorized);
    if (execution) return { kind: "track" as const, response: execution };
    const sourceMatch = parsed.suffix.match(sourceActionRoute);
    if (sourceMatch?.[1] && sourceMatch[2])
      return {
        kind: "track" as const,
        response: await sources.forward(sourceMatch[1], parsed.userID, sourceMatch[2], scopedReq),
      };
    if (parsed.suffix.startsWith("/__kabiro/"))
      return {
        kind: "track" as const,
        response: json({ error: "Editor operation is unavailable" }, 404),
      };
    return proxyEditorUpstream({
      request,
      url: parsed.url,
      userID: parsed.userID,
      suffix: parsed.suffix,
      endpoint: authorized.endpoint,
      kabiroOrigin,
      originMeta,
      signal,
      initialDocument,
    });
  }

  async function immediateRoute(
    parsed: NonNullable<ReturnType<typeof parseEditorRoute>>,
    request: Request,
  ) {
    if (parsed.suffix === "/__kabiro/context" && request.method === "GET")
      return json({ kabiroOrigin, userID: parsed.userID });
    const sourceCtx = parsed.suffix.match(sourceContextRoute);
    if (!sourceCtx?.[1]) return null;
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const source = await sources.get(sourceCtx[1], parsed.userID);
    return json({ workspaceID: source.workspaceID, label: source.label });
  }

  return {
    matches: (path: string) => editorRoute.test(path),
    async issue(
      userID: string,
      sessionID: string,
      embedded: boolean,
      workspaceID?: string,
      theme?: "light" | "dark",
      issueOpts?: { accent?: string; surface?: string; projectID?: string },
    ) {
      const endpoint = await resolveEndpoint(userID);
      let resolvedWorkspaceID: string | undefined;
      if (workspaceID) {
        await sources.get(workspaceID, userID);
        resolvedWorkspaceID = workspaceID;
      } else if (issueOpts?.projectID) {
        const candidateID = personalWorkspaceIdentity(issueOpts.projectID, userID).workspaceID;
        resolvedWorkspaceID = await sources.get(candidateID, userID).then(
          () => candidateID,
          (cause: unknown) => {
            if (cause instanceof CommandError) return undefined;
            throw cause;
          },
        );
      }
      const grant: CachedIDEGrant = {
        userID,
        sessionID,
        expires: now() + 8 * 60 * 60 * 1000,
        embedded,
        kind: "exchange",
        endpoint,
        verified: false,
      };
      if (!(await hasValidSession(grant)))
        throw new CommandError("forbidden", "Editor access required");
      grant.verified = true;
      const token = grants.issue(grant);
      const url = new URL(developerIDEPath(userID), developerIDEOrigin(kabiroOrigin, userID));
      url.searchParams.set("kabiro-grant", token);
      if (resolvedWorkspaceID) url.searchParams.set("workspace", resolvedWorkspaceID);
      if (theme) url.searchParams.set("theme", theme);
      if (issueOpts?.accent && IDE_ACCENT_PATTERN.test(issueOpts.accent))
        url.searchParams.set("accent", issueOpts.accent);
      if (issueOpts?.surface && IDE_SURFACE_PATTERN.test(issueOpts.surface))
        url.searchParams.set("surface", issueOpts.surface);
      return url.href;
    },
    async socketData(request: Request): Promise<DeveloperEditorSocketData | Response> {
      const auth = await authorizeSocketRequest(request);
      if (!auth.ok) return auth.response;
      const { url, userID, suffix } = auth.parsed;
      if (suffix !== "/socket.io/") return json({ error: "Editor socket is unavailable" }, 404);
      const target = new URL(`${suffix}${url.search}`, auth.authorized.endpoint);
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      const connectionToken = theiaConnectionToken(request.headers);
      return {
        kind: "developer-editor",
        token: auth.authorized.token,
        userID,
        backendURL: target.href,
        ...(connectionToken ? { connectionToken } : {}),
      };
    },
    async executionSocketData(request: Request) {
      const auth = await authorizeSocketRequest(request);
      if (!auth.ok) return auth.response;
      return (
        (await runtime.socketData(auth.parsed.suffix, auth.authorized)) ??
        json({ error: "Interactive path is invalid" }, 404)
      );
    },
    async route(request: Request) {
      const parsed = parseEditorRoute(request, kabiroOrigin);
      if (!parsed) return json({ error: "Editor path is invalid" }, 404);
      const redeemed = await redeemExchangeGrant(parsed.url, parsed.userID);
      if (redeemed) return redeemed;
      const isFastPath =
        ((request.method === "GET" || request.method === "HEAD") &&
          (isEditorApplicationFile(parsed.suffix) ||
            parsed.suffix === "/__kabiro/context" ||
            sourceContextRoute.test(parsed.suffix))) ||
        sourceActionRoute.test(parsed.suffix) ||
        parsed.suffix.startsWith("/__kabiro/workspaces/");
      const authorized = await authorizeAccess(request, parsed.userID, !isFastPath);
      if (!authorized) return json({ error: "Editor access required" }, 401);
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        request.headers.get("origin") !== parsed.url.origin
      )
        return json({ error: "Editor origin is invalid" }, 403);
      const immediate = await immediateRoute(parsed, request);
      if (immediate) return immediate;
      const { controller, unlink } = linkAbortSignal(request.signal);
      requests.set(controller, authorized.token);
      const finish = () => {
        requests.delete(controller);
        unlink();
      };
      const initialDocument =
        request.method === "GET" &&
        parsed.suffix === "/" &&
        request.headers.get("accept")?.includes("text/html") === true;
      try {
        const result = await dispatchTracked(
          parsed,
          request,
          authorized,
          controller.signal,
          initialDocument,
        );
        if (result.kind === "direct") {
          finish();
          return result.response;
        }
        return trackStreamingResponse(
          scopeRuntimeEmbedding(result.response, kabiroOrigin),
          controller,
          finish,
          { errorMessage: "Editor connection closed" },
        );
      } catch (cause) {
        const aborted = controller.signal.aborted;
        finish();
        controller.abort();
        if (
          initialDocument &&
          !aborted &&
          cause instanceof CommandError &&
          cause.code === "unavailable"
        )
          return scopeRuntimeEmbedding(reconnectingEditorDocument(), kabiroOrigin);
        throw cause;
      }
    },
    open(socket: EditorSocket) {
      if (!grants.has(socket.data.token)) return socket.close(1008, "Editor access revoked");
      const backend = new BackendWebSocket(socket.data.backendURL, {
        headers: socket.data.connectionToken
          ? { cookie: `theia-connection-token=${socket.data.connectionToken}` }
          : {},
      });
      backend.binaryType = "arraybuffer";
      const connection: Connection = {
        backend,
        queue: [],
        bytes: 0,
        deadline: setTimeout(() => socket.close(1011, "Editor connection timed out"), 10_000),
      };
      sockets.set(socket, connection);
      backend.addEventListener("open", () => {
        clearTimeout(connection.deadline);
        for (const item of connection.queue)
          backend.send(typeof item === "string" ? item : new Uint8Array(item));
        connection.queue.length = 0;
        connection.bytes = 0;
      });
      backend.addEventListener("message", (event) => {
        if (socket.getBufferedAmount() > 4 << 20)
          return socket.close(1009, "Editor output limit exceeded");
        socket.send(
          typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer),
        );
      });
      backend.addEventListener("close", () => {
        if (sockets.has(socket)) socket.close(1011, "Editor backend disconnected");
      });
      backend.addEventListener("error", () => {
        if (sockets.has(socket)) socket.close(1011, "Editor backend unavailable");
      });
    },
    message(socket: EditorSocket, message: string | Uint8Array) {
      const connection = sockets.get(socket);
      if (!connection) return;
      if (!grants.has(socket.data.token)) return socket.close(1008, "Editor access revoked");
      const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      if (
        connection.backend.bufferedAmount + connection.bytes + bytes > 4 << 20 ||
        connection.queue.length >= 64
      )
        return socket.close(1009, "Editor input limit exceeded");
      if (connection.backend.readyState === WebSocket.OPEN)
        connection.backend.send(typeof message === "string" ? message : new Uint8Array(message));
      else if (connection.backend.readyState === WebSocket.CONNECTING) {
        connection.queue.push(typeof message === "string" ? message : message.slice());
        connection.bytes += bytes;
      }
    },
    close(socket: EditorSocket) {
      const connection = sockets.get(socket);
      if (!connection) return;
      sockets.delete(socket);
      clearTimeout(connection.deadline);
      connection.backend.close();
    },
    async revokeUser(userID: string) {
      grants.revokeWhere((grant) => grant.userID === userID);
    },
    async sweep(userID?: string): Promise<boolean> {
      let swept = false;
      for (const [token, grant] of grants.entries()) {
        if (userID && grant.userID !== userID) continue;
        swept = true;
        if (!(await validEndpoint(grant))) grants.revoke(token);
      }
      runtime.sweep();
      return swept || sockets.size > 0 || requests.size > 0;
    },
  };
}
