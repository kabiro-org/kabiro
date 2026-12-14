import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { and, eq, sql as expression, gt, like, lte } from "drizzle-orm";
import { z } from "zod";
import { hasActivePolicySession } from "#auth/session-access";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { authVerification } from "#db/schema";
import {
  buildGrantRedeemResponse,
  createGrantValidationCache,
  type RuntimeIdentityPolicyReader,
  readGrantCookies,
} from "../../platform/access/runtime";
import { logFailure } from "../../platform/server/failure-log";
import { json, kabiroRequestURL } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  scopeRuntimeEmbedding,
  scopeTheiaConnectionCookie,
  theiaConnectionToken,
} from "../runtime/api";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import { developerIDEOrigin } from "./developer-ide-origin";
import type { createDeveloperIDERuntime } from "./developer-ide-runtime";
import { boundedSourceBody, linkAbortSignal, trackStreamingResponse } from "./source-cache";
import type { createWorkspaceSourceController } from "./source-controller";

export interface DeveloperIDEGrant {
  readonly userID: string;
  readonly sessionID: string;
  readonly expires: number;
  readonly embedded: boolean;
}
export const developerIDEPath = (userID: string, epoch = 1) => `/editor/${userID}/${epoch}/`;

const EXPIRED_GRANT_CLEANUP_INTERVAL_MS = 10 * 60_000;
const storedGrantSchema = z.object({
  userID: z.string(),
  sessionID: z.string(),
  expires: z.number().int(),
  embedded: z.boolean(),
  kind: z.enum(["exchange", "access"]),
});
type StoredGrant = z.infer<typeof storedGrantSchema>;

function createDeveloperIDEAccess(
  database: ReturnType<typeof createDatabase>,
  editors: ReturnType<typeof createDeveloperIDEController>,
  kabiroOrigin: string,
  onRevoke: (token: string) => void,
  options?: {
    now?: () => number;
    validationCacheTTLMS?: number;
    policy?: RuntimeIdentityPolicyReader;
  },
) {
  const cache = createGrantValidationCache<DeveloperIDEGrant, string>(onRevoke, options);
  const { entries, now } = cache;
  const prefix = (userID: string) => `kabiro-editor:${userID}:`;
  const identifier = (token: string, userID: string) =>
    prefix(userID) + createHash("sha256").update(token).digest("hex");
  let lastExpiredCleanupAt = now();

  function decode(value: string): StoredGrant | undefined {
    try {
      const parsed = storedGrantSchema.safeParse(JSON.parse(value));
      return parsed.success ? parsed.data : undefined;
    } catch (cause) {
      logFailure("Stored developer IDE grant could not be decoded", cause);
      return undefined;
    }
  }
  async function load(token: string, userID: string, kind: StoredGrant["kind"]) {
    const [row] = await database.db
      .select({ value: authVerification.value })
      .from(authVerification)
      .where(
        and(
          eq(authVerification.identifier, identifier(token, userID)),
          gt(authVerification.expiresAt, expression`now()`),
        ),
      );
    const grant = row && decode(row.value);
    return grant?.userID === userID && grant.kind === kind ? grant : undefined;
  }
  async function revoke(token: string, userID: string) {
    cache.forget(token);
    await database.db
      .delete(authVerification)
      .where(eq(authVerification.identifier, identifier(token, userID)));
  }
  async function save(token: string, grant: StoredGrant) {
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await db
        .delete(authVerification)
        .where(
          and(
            like(authVerification.identifier, `${prefix(grant.userID)}%`),
            lte(authVerification.expiresAt, expression`now()`),
          ),
        );
      await db.insert(authVerification).values({
        id: crypto.randomUUID(),
        identifier: identifier(token, grant.userID),
        value: JSON.stringify(grant),
        expiresAt: new Date(grant.expires),
      });
    });
  }
  async function hasValidSession(grant: DeveloperIDEGrant): Promise<boolean> {
    if (grant.expires <= now()) return false;
    return hasActivePolicySession(database.db, {
      userId: grant.userID,
      sessionId: grant.sessionID,
      policy: await options?.policy?.(),
    });
  }
  async function validEndpoint(grant: DeveloperIDEGrant): Promise<string | null> {
    if (!(await hasValidSession(grant))) return null;
    try {
      const view = await editors.get(grant.userID);
      return view.state === "ready" ? (view.endpoint ?? null) : null;
    } catch (cause) {
      if (cause instanceof CommandError) return null;
      throw cause;
    }
  }
  const grantMatches = (grant: DeveloperIDEGrant, url: URL, userID: string) =>
    grant.userID === userID && url.origin === developerIDEOrigin(kabiroOrigin, grant.userID);

  async function authorizeToken(token: string, request: Request, url: URL, userID: string) {
    const cached = cache.readCached(token, request, url);
    if (cached) {
      if (!grantMatches(cached.grant, url, userID)) {
        cache.forget(token);
        return undefined;
      }
      return { token, grant: cached.grant, ...(cached.meta ? { endpoint: cached.meta } : {}) };
    }
    const epochBefore = cache.epoch();
    const grant = await load(token, userID, "access");
    if (!grant || !grantMatches(grant, url, userID)) {
      cache.forget(token);
      return undefined;
    }
    const endpoint = await validEndpoint(grant);
    if (!endpoint) {
      await revoke(token, userID);
      return undefined;
    }
    if (cache.epoch() === epochBefore) cache.markValidated(token, grant, endpoint);
    else cache.set(token, grant);
    return { token, grant, endpoint };
  }

  return {
    async issue(grant: DeveloperIDEGrant, issueOptions?: { editorVerified?: boolean }) {
      const ok = issueOptions?.editorVerified
        ? await hasValidSession(grant)
        : (await validEndpoint(grant)) !== null;
      if (!ok) throw new CommandError("forbidden", "Editor access required");
      const token = crypto.randomUUID();
      await save(token, { ...grant, kind: "exchange" });
      return token;
    },
    async redeem(url: URL, userID: string) {
      const token = url.searchParams.get("kabiro-grant");
      const grant = token ? await load(token, userID, "exchange") : undefined;
      if (!token || !grant || !grantMatches(grant, url, userID)) return undefined;
      const endpoint = await validEndpoint(grant);
      if (!endpoint) {
        await revoke(token, userID);
        return undefined;
      }
      const consumed = await database.db
        .delete(authVerification)
        .where(
          and(
            eq(authVerification.identifier, identifier(token, userID)),
            gt(authVerification.expiresAt, expression`now()`),
          ),
        )
        .returning({ id: authVerification.id });
      if (!consumed.length) return undefined;
      const accessToken = crypto.randomUUID();
      await save(accessToken, { ...grant, kind: "access" });
      cache.markValidated(accessToken, grant, endpoint);
      url.searchParams.delete("kabiro-grant");
      return buildGrantRedeemResponse({
        url,
        cookieName: "kabiro_editor_access",
        accessToken,
        cookiePath: developerIDEPath(userID),
        embedded: grant.embedded,
        noStore: true,
      });
    },
    async authorize(request: Request, userID: string) {
      const tokens = readGrantCookies(request, "kabiro_editor_access");
      if (!tokens.length) return undefined;
      const url = kabiroRequestURL(request, kabiroOrigin);
      for (const token of tokens) {
        const result = await authorizeToken(token, request, url, userID);
        if (result) return result;
      }
      return undefined;
    },
    has: cache.has,
    async revokeUser(userID: string) {
      cache.invalidate((grant) => grant.userID === userID);
      for (const [token, { grant }] of [...entries])
        if (grant.userID === userID) cache.forget(token);
      await database.db
        .delete(authVerification)
        .where(like(authVerification.identifier, `${prefix(userID)}%`));
    },
    async sweep(userID?: string): Promise<boolean> {
      const active = await sweepActive(userID);
      const expired = await sweepExpired(Boolean(userID));
      const user = userID ? await sweepUser(userID) : false;
      return active || expired || user;
    },
  };
  async function sweepActive(userID?: string) {
    if (entries.size === 0) return false;
    cache.invalidate(userID ? (grant) => grant.userID === userID : undefined);
    let worked = false;
    for (const [token, { grant }] of [...entries]) {
      if (userID && grant.userID !== userID) continue;
      worked = true;
      if (!(await load(token, grant.userID, "access")) || (await validEndpoint(grant)) === null)
        await revoke(token, grant.userID);
    }
    return worked;
  }
  async function sweepExpired(force: boolean) {
    const t = now();
    if (!force && t - lastExpiredCleanupAt < EXPIRED_GRANT_CLEANUP_INTERVAL_MS) return false;
    lastExpiredCleanupAt = t;
    const rows = await database.db
      .delete(authVerification)
      .where(
        and(
          like(authVerification.identifier, "kabiro-editor:%"),
          lte(authVerification.expiresAt, expression`now()`),
        ),
      )
      .returning({ id: authVerification.id });
    return rows.length > 0;
  }
  async function sweepUser(userID: string) {
    const rows = await database.db
      .select({ id: authVerification.id, value: authVerification.value })
      .from(authVerification)
      .where(like(authVerification.identifier, `${prefix(userID)}%`));
    for (const row of rows) {
      const grant = decode(row.value);
      if (!grant || (await validEndpoint(grant)) === null)
        await database.db.delete(authVerification).where(eq(authVerification.id, row.id));
    }
    return rows.length > 0;
  }
}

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
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|read|write|mkdir|rename|delete|search|events)$/;
const editorApplicationFile = /^\/[\w.-]+\.(?:js|css|wasm|woff2?|ttf|svg)$/;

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
  if (application) {
    outgoing.set("vary", "Accept-Encoding");
    outgoing.set("cache-control", okStatus ? "private, max-age=86400, immutable" : "no-store");
  } else {
    outgoing.delete("content-length");
    outgoing.delete("content-encoding");
    const isIndex = suffix === "/" || suffix === "/index.html";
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
  const response = new Response(upstream.body, { status: upstream.status, headers: outgoing });
  if (
    upstream.headers
      .get("set-cookie")
      ?.match(/(?:^|,\s*)theia-connection-token=([A-Za-z0-9._~-]{1,256})(?:;|$)/)
  ) {
    const scoped = scopeTheiaConnectionCookie(
      new Response(null, { headers: upstream.headers }),
      developerIDEPath(userID),
    ).headers.get("set-cookie");
    if (scoped) response.headers.set("set-cookie", scoped);
  }
  return response;
}

async function proxyEditorUpstream(input: {
  request: Request;
  url: URL;
  editors: ReturnType<typeof createDeveloperIDEController>;
  endpoint?: string | undefined;
  kabiroOrigin: string;
  userID: string;
  suffix: string;
  signal: AbortSignal;
  initialDocument: boolean;
}): Promise<{ kind: "direct" | "track"; response: Response }> {
  const application = input.request.method === "GET" && editorApplicationFile.test(input.suffix);
  const headers = new Headers();
  for (const name of ["accept", "accept-language", "content-type", "if-none-match"]) {
    const value = input.request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const encoding = application ? input.request.headers.get("accept-encoding") : null;
  if (encoding) headers.set("accept-encoding", encoding);
  const token = theiaConnectionToken(input.request.headers);
  if (token) headers.set("cookie", `theia-connection-token=${token}`);
  const body =
    input.request.method !== "GET" && input.request.method !== "HEAD"
      ? await boundedSourceBody(input.request, input.signal)
      : undefined;

  const origin = input.endpoint ?? (await input.editors.connection(input.userID));
  const target = new URL(`${input.suffix}${input.url.search}`, origin);
  if (target.origin !== origin)
    return { kind: "direct", response: json({ error: "Editor path is invalid" }, 400) };

  const upstream = await fetch(target, {
    method: input.request.method,
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: input.signal,
    redirect: "manual",
    ...(application ? { decompress: false } : {}),
  }).catch(() => {
    throw new CommandError("unavailable", "Editor connection is temporarily unavailable");
  });

  if (input.initialDocument && upstream.status === 503) {
    await upstream.body?.cancel();
    return {
      kind: "direct",
      response: scopeRuntimeEmbedding(reconnectingEditorDocument(), input.kabiroOrigin),
    };
  }
  return {
    kind: "track",
    response: formatUpstreamResponse(
      upstream,
      target,
      origin,
      input.userID,
      application,
      input.request.method,
      input.suffix,
    ),
  };
}

export function createDeveloperIDEEdge(
  database: ReturnType<typeof createDatabase>,
  editors: ReturnType<typeof createDeveloperIDEController>,
  sources: ReturnType<typeof createWorkspaceSourceController>,
  kabiroOrigin: string,
  runtime: ReturnType<typeof createDeveloperIDERuntime>,
  options?: {
    now?: () => number;
    validationCacheTTLMS?: number;
    policy?: RuntimeIdentityPolicyReader;
  },
) {
  const sockets = new Map<EditorSocket, Connection>();
  const requests = new Map<AbortController, string>();
  const access = createDeveloperIDEAccess(
    database,
    editors,
    kabiroOrigin,
    (token) => {
      runtime.revokeEditor(token);
      for (const [socket] of sockets)
        if (socket.data.token === token) socket.close(1008, "Editor access revoked");
      for (const [controller, owner] of requests) if (owner === token) controller.abort();
    },
    options,
  );

  async function authorizeSocketRequest(request: Request) {
    const parsed = parseEditorRoute(request, kabiroOrigin);
    if (!parsed || request.headers.get("origin") !== parsed.url.origin)
      return { ok: false as const, response: json({ error: "Editor origin is invalid" }, 403) };
    const authorized = await access.authorize(request, parsed.userID);
    if (!authorized)
      return { ok: false as const, response: json({ error: "Editor access required" }, 401) };
    return { ok: true as const, parsed, authorized };
  }

  async function dispatchTracked(
    parsed: NonNullable<ReturnType<typeof parseEditorRoute>>,
    request: Request,
    authorized: NonNullable<Awaited<ReturnType<typeof access.authorize>>>,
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
      editors,
      kabiroOrigin,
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
    ) {
      const editor = await editors.get(userID);
      if (editor.state !== "ready") throw new CommandError("forbidden", "Editor access required");
      if (workspaceID) await sources.get(workspaceID, userID);
      const token = await access.issue(
        { userID, sessionID, expires: Date.now() + 8 * 60 * 60 * 1000, embedded },
        { editorVerified: true },
      );
      const url = new URL(developerIDEPath(userID), developerIDEOrigin(kabiroOrigin, userID));
      url.searchParams.set("kabiro-grant", token);
      if (workspaceID) url.searchParams.set("workspace", workspaceID);
      if (theme) url.searchParams.set("theme", theme);
      return url.href;
    },
    async socketData(request: Request): Promise<DeveloperEditorSocketData | Response> {
      const auth = await authorizeSocketRequest(request);
      if (!auth.ok) return auth.response;
      const { url, userID, suffix } = auth.parsed;
      if (suffix !== "/socket.io/") return json({ error: "Editor socket is unavailable" }, 404);
      const origin = auth.authorized.endpoint ?? (await editors.connection(userID));
      const target = new URL(`${suffix}${url.search}`, origin);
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
      const redeemed = await access.redeem(parsed.url, parsed.userID);
      if (redeemed) return redeemed;
      const authorized = await access.authorize(request, parsed.userID);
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
      if (!access.has(socket.data.token)) return socket.close(1008, "Editor access revoked");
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
        if (socket.getBufferedAmount() > 12 << 20)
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
      if (!access.has(socket.data.token)) return socket.close(1008, "Editor access revoked");
      const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      if (
        connection.backend.bufferedAmount + connection.bytes + bytes > 12 << 20 ||
        connection.queue.length >= 64
      )
        return socket.close(1009, "Editor input limit exceeded");
      if (connection.backend.readyState === WebSocket.OPEN) {
        connection.backend.send(typeof message === "string" ? message : new Uint8Array(message));
      } else if (connection.backend.readyState === WebSocket.CONNECTING) {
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
    revokeUser: access.revokeUser,
    async sweep(userID?: string): Promise<boolean> {
      const accessWorked = await access.sweep(userID);
      runtime.sweep();
      return accessWorked || sockets.size > 0 || requests.size > 0;
    },
  };
}
