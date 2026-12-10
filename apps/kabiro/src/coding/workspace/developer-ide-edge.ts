import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { and, desc, eq, sql as expression, gt, inArray, like, lte, ne, or } from "drizzle-orm";
import { z } from "zod";
import { emergencyAdministratorID } from "#auth/policy";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { authSession, authUser, authVerification } from "#db/schema";
import { invalidateDeveloperIDEEndpoint } from "#runtime-kubernetes/developer-ide";
import type { RuntimeIdentityPolicyReader } from "../../platform/access/runtime";
import { logFailure } from "../../platform/server/failure-log";
import { json, kabiroRequestURL } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  scopeRuntimeEmbedding,
  scopeTheiaConnectionCookie,
  theiaConnectionToken,
} from "../runtime/api";
import type { createWorkspaceCollaboration } from "./collaboration";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import { developerIDEOrigin } from "./developer-ide-origin";
import type { createDeveloperIDERuntime } from "./developer-ide-runtime";
import { boundedSourceBody, type createWorkspaceSourceController } from "./source-controller";

export interface DeveloperIDEGrant {
  readonly userID: string;
  readonly sessionID: string;
  readonly epoch: number;
  readonly expires: number;
  readonly embedded: boolean;
}
export const developerIDEPath = (userID: string, epoch: number) => `/editor/${userID}/${epoch}/`;

const DEFAULT_VALIDATION_CACHE_TTL_MS = 10_000;
const STATIC_ASSET_PATH =
  /\.(?:m?js|cjs|css|map|wasm|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|ico|webp|avif)$/i;
const storedGrantSchema = z.object({
  userID: z.string(),
  sessionID: z.string(),
  epoch: z.number().int().positive(),
  expires: z.number().int(),
  embedded: z.boolean(),
  kind: z.enum(["exchange", "access"]),
});
type StoredGrant = z.infer<typeof storedGrantSchema>;

const isCacheableAssetRequest = (request: Request, url: URL) =>
  (request.method === "GET" || request.method === "HEAD") &&
  !request.headers.has("upgrade") &&
  request.headers.get("sec-fetch-mode") !== "navigate" &&
  !url.pathname.includes("/__kabiro/") &&
  STATIC_ASSET_PATH.test(url.pathname);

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
  const now = options?.now ?? Date.now;
  const validationCacheTTLMS = options?.validationCacheTTLMS ?? DEFAULT_VALIDATION_CACHE_TTL_MS;
  const prefix = (userID: string) => `kabiro-editor:${userID}:`;
  const identifier = (token: string, userID: string) =>
    prefix(userID) + createHash("sha256").update(token).digest("hex");
  const grants = new Map<string, DeveloperIDEGrant>();
  const validatedUntil = new Map<string, number>();
  let validationEpoch = 0;

  function markValidated(token: string, grant: DeveloperIDEGrant) {
    const currentTime = now();
    const until = Math.min(currentTime + validationCacheTTLMS, grant.expires);
    if (validationCacheTTLMS > 0 && until > currentTime) validatedUntil.set(token, until);
    else validatedUntil.delete(token);
  }
  function forget(token: string) {
    validationEpoch++;
    grants.delete(token);
    validatedUntil.delete(token);
    onRevoke(token);
  }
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
    forget(token);
    await database.db
      .delete(authVerification)
      .where(eq(authVerification.identifier, identifier(token, userID)));
  }
  async function save(token: string, grant: StoredGrant) {
    const evicted = await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await db
        .select({ id: authUser.id })
        .from(authUser)
        .where(eq(authUser.id, grant.userID))
        .for("update");
      const owned = like(authVerification.identifier, `${prefix(grant.userID)}%`);
      await db
        .delete(authVerification)
        .where(and(owned, lte(authVerification.expiresAt, expression`now()`)));
      const evicted = await db
        .delete(authVerification)
        .where(
          inArray(
            authVerification.id,
            db
              .select({ id: authVerification.id })
              .from(authVerification)
              .where(owned)
              .orderBy(desc(authVerification.createdAt), desc(authVerification.id))
              .offset(31),
          ),
        )
        .returning({ identifier: authVerification.identifier });
      await db.insert(authVerification).values({
        id: crypto.randomUUID(),
        identifier: identifier(token, grant.userID),
        value: JSON.stringify(grant),
        expiresAt: new Date(grant.expires),
      });
      return evicted;
    });
    for (const [current, cached] of grants)
      if (evicted.some((row) => row.identifier === identifier(current, cached.userID)))
        forget(current);
  }
  async function valid(grant: DeveloperIDEGrant) {
    if (grant.expires <= now()) return false;
    const currentPolicy = await options?.policy?.();
    if (currentPolicy?.emergencyOnly && grant.userID !== emergencyAdministratorID) return false;
    const sessions = await database.db
      .select({ id: authSession.id })
      .from(authSession)
      .where(
        and(
          eq(authSession.id, grant.sessionID),
          eq(authSession.userId, grant.userID),
          gt(authSession.expiresAt, expression`now()`),
          ne(authSession.loginMethod, "identity-test"),
          ...(currentPolicy?.companySignIn && grant.userID !== emergencyAdministratorID
            ? [ne(authSession.loginMethod, "password")]
            : []),
          or(
            ne(authSession.loginMethod, "sso"),
            gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
          ),
        ),
      );
    if (!sessions.length) return false;
    try {
      const current = await editors.get(grant.userID);
      return (
        current.epoch === grant.epoch &&
        (current.state === "ready" || current.state === "preparing")
      );
    } catch (cause) {
      if (cause instanceof CommandError) return false;
      throw cause;
    }
  }
  const grantMatches = (grant: DeveloperIDEGrant, url: URL, userID: string, epoch: number) =>
    grant.userID === userID &&
    grant.epoch === epoch &&
    url.origin === developerIDEOrigin(kabiroOrigin, grant.userID, grant.epoch);

  return {
    async issue(grant: DeveloperIDEGrant) {
      if (!(await valid(grant))) throw new CommandError("forbidden", "Editor access required");
      const token = crypto.randomUUID();
      await save(token, { ...grant, kind: "exchange" });
      return token;
    },
    async redeem(url: URL, userID: string, epoch: number) {
      const token = url.searchParams.get("kabiro-grant");
      const grant = token ? await load(token, userID, "exchange") : undefined;
      if (!token || !grant || !grantMatches(grant, url, userID, epoch)) return undefined;
      if (!(await valid(grant))) {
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
      grants.set(accessToken, grant);
      markValidated(accessToken, grant);
      url.searchParams.delete("kabiro-grant");
      return new Response(null, {
        status: 302,
        headers: {
          location: url.href,
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          "set-cookie": `kabiro_editor_access=${accessToken}; Path=${developerIDEPath(userID, epoch)}; HttpOnly; ${grant.embedded ? "SameSite=None; Secure; Partitioned" : `SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`}; Max-Age=28800`,
        },
      });
    },
    async authorize(request: Request, userID: string, epoch: number) {
      const token = request.headers
        .get("cookie")
        ?.split(";")
        .map((value) => value.trim().split("="))
        .find(([name]) => name === "kabiro_editor_access")?.[1];
      const url = kabiroRequestURL(request, kabiroOrigin);
      if (token && isCacheableAssetRequest(request, url)) {
        const cached = grants.get(token);
        const validUntil = validatedUntil.get(token);
        const currentTime = now();
        if (
          cached &&
          validUntil !== undefined &&
          validUntil > currentTime &&
          cached.expires > currentTime
        ) {
          if (!grantMatches(cached, url, userID, epoch)) {
            forget(token);
            return undefined;
          }
          return { token, grant: cached };
        }
      }
      const epochBefore = validationEpoch;
      const grant = token ? await load(token, userID, "access") : undefined;
      if (!token || !grant || !grantMatches(grant, url, userID, epoch)) {
        if (token) forget(token);
        return undefined;
      }
      if (!(await valid(grant))) {
        await revoke(token, userID);
        return undefined;
      }
      grants.set(token, grant);
      if (validationEpoch === epochBefore) markValidated(token, grant);
      return { token, grant };
    },
    has(token: string) {
      const grant = grants.get(token);
      return Boolean(grant && grant.expires > now());
    },
    async revokeUser(userID: string) {
      validationEpoch++;
      for (const [token, grant] of grants) if (grant.userID === userID) forget(token);
      await database.db
        .delete(authVerification)
        .where(like(authVerification.identifier, `${prefix(userID)}%`));
    },
    async sweep(userID?: string) {
      validationEpoch++;
      for (const [token, grant] of grants)
        if (!userID || grant.userID === userID) validatedUntil.delete(token);
      for (const [token, grant] of grants)
        if (
          (!userID || grant.userID === userID) &&
          (!(await load(token, grant.userID, "access")) || !(await valid(grant)))
        )
          await revoke(token, grant.userID);
      await database.db
        .delete(authVerification)
        .where(
          and(
            like(authVerification.identifier, "kabiro-editor:%"),
            lte(authVerification.expiresAt, expression`now()`),
          ),
        );
      if (!userID) return;
      const rows = await database.db
        .select({ id: authVerification.id, value: authVerification.value })
        .from(authVerification)
        .where(like(authVerification.identifier, `${prefix(userID)}%`));
      for (const row of rows) {
        const grant = decode(row.value);
        if (!grant || !(await valid(grant)))
          await database.db.delete(authVerification).where(eq(authVerification.id, row.id));
      }
    },
  };
}

export interface DeveloperEditorSocketData {
  readonly kind: "developer-editor";
  readonly token: string;
  readonly userID: string;
  readonly epoch: number;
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

const editorRoute =
  /^\/editor\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/([1-9][0-9]*)(\/.*)$/;
const collaborationRoute =
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/collaboration\/(sync|save|participants|read|resolve)$/;
const sourceContextRoute = /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/context$/;
const sourceActionRoute =
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|read|write|mkdir|rename|delete|search|events)$/;
const editorApplicationFile = /^\/[\w.-]+\.(?:js|css|wasm|woff2?|ttf|svg)$/;
const hashedEditorApplicationFile =
  /^\/(?:[\w.-]+\.[0-9a-f]{8,}|[0-9a-f]{16,})\.(?:js|css|woff2?|ttf|svg|wasm)$/i;

function parseEditorRoute(request: Request, kabiroOrigin: string) {
  const url = kabiroRequestURL(request, kabiroOrigin);
  const matched = url.pathname.match(editorRoute);
  const userID = matched?.[1];
  const epoch = Number(matched?.[2]);
  const suffix = matched?.[3];
  return userID && suffix && Number.isSafeInteger(epoch) ? { url, userID, epoch, suffix } : null;
}

function reconnectingEditorDocument() {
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

function trackStreamingResponse(
  response: Response,
  controller: AbortController,
  finish: () => void,
) {
  if (!response.body) {
    finish();
    return response;
  }
  const reader = response.body.getReader();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            target.close();
            finish();
          } else target.enqueue(chunk.value);
        } catch {
          target.error(new Error("Editor connection closed"));
          finish();
        }
      },
      async cancel() {
        controller.abort();
        await reader.cancel().catch(() => {});
        finish();
      },
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
}

async function handleCollaborationRequest(
  suffix: string,
  request: Request,
  collaboration: ReturnType<typeof createWorkspaceCollaboration> | undefined,
  userID: string,
  sessionID: string,
): Promise<Response | null> {
  const shared = suffix.match(collaborationRoute);
  if (!shared?.[1] || !shared[2]) return null;
  if (!collaboration) throw new CommandError("unavailable", "Shared editing is unavailable");
  const [, workspaceID, action] = shared;
  if (action === "participants" && request.method === "GET")
    return json(await collaboration.participants(workspaceID, userID));
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const bytes = await boundedSourceBody(request, request.signal);
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new CommandError("invalid", "Invalid JSON request body");
  }
  if (action === "read")
    return json(
      await collaboration.read(
        userID,
        workspaceID,
        String((input as { path?: string }).path ?? ""),
      ),
    );
  if (action === "resolve") return json(await collaboration.resolve(userID, workspaceID, input));
  if (action === "save") return json(await collaboration.save(userID, workspaceID, input));
  return json(await collaboration.sync({ userID, sessionID, kind: "person" }, workspaceID, input));
}

function buildUpstreamProxyResponse(
  upstream: Response,
  target: URL,
  origin: string,
  userID: string,
  epoch: number,
  application: boolean,
  method: string,
  suffix: string,
) {
  const outgoing = new Headers(upstream.headers);
  outgoing.delete("set-cookie");
  if (application) {
    outgoing.set("vary", "Accept-Encoding");
    outgoing.set(
      "cache-control",
      ![200, 304].includes(upstream.status)
        ? "no-store"
        : hashedEditorApplicationFile.test(suffix)
          ? "private, max-age=3600, immutable"
          : upstream.headers.has("etag")
            ? "private, no-cache"
            : "no-store",
    );
  } else {
    outgoing.delete("content-length");
    outgoing.delete("content-encoding");
    const isIndex = suffix === "/" || suffix === "/index.html";
    outgoing.set(
      "cache-control",
      method === "GET" && isIndex && [200, 304].includes(upstream.status)
        ? "private, no-cache"
        : "no-store",
    );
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
  const response = new Response(upstream.body, { status: upstream.status, headers: outgoing });
  if (
    upstream.headers
      .get("set-cookie")
      ?.match(/(?:^|,\s*)theia-connection-token=([A-Za-z0-9._~-]{1,256})(?:;|$)/)
  ) {
    const scoped = scopeTheiaConnectionCookie(
      new Response(null, { headers: upstream.headers }),
      developerIDEPath(userID, epoch),
    ).headers.get("set-cookie");
    if (scoped) response.headers.set("set-cookie", scoped);
  }
  return response;
}

async function proxyEditorUpstream(input: {
  request: Request;
  url: URL;
  editors: ReturnType<typeof createDeveloperIDEController>;
  kabiroOrigin: string;
  userID: string;
  epoch: number;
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
  const encoding = input.request.headers.get("accept-encoding");
  if (application && encoding) headers.set("accept-encoding", encoding);
  const token = theiaConnectionToken(input.request.headers);
  if (token) headers.set("cookie", `theia-connection-token=${token}`);
  const body =
    input.request.method !== "GET" && input.request.method !== "HEAD"
      ? await boundedSourceBody(input.request, input.signal)
      : undefined;
  const unavailable = () =>
    new CommandError("unavailable", "Editor connection is temporarily unavailable");
  const fetchTarget = (target: URL) =>
    fetch(target, {
      method: input.request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: input.signal,
      redirect: "manual",
      ...(application ? { decompress: false } : {}),
    });

  let origin = await input.editors.connection(input.userID, input.epoch);
  let target = new URL(`${input.suffix}${input.url.search}`, origin);
  if (target.origin !== origin)
    return { kind: "direct", response: json({ error: "Editor path is invalid" }, 400) };

  let upstream: Response;
  try {
    upstream = await fetchTarget(target);
  } catch {
    if (input.signal.aborted) throw unavailable();
    invalidateDeveloperIDEEndpoint(input.userID, input.epoch);
    const refreshedOrigin = await input.editors.connection(input.userID, input.epoch);
    if (refreshedOrigin === origin) throw unavailable();
    origin = refreshedOrigin;
    target = new URL(`${input.suffix}${input.url.search}`, origin);
    if (target.origin !== origin)
      return { kind: "direct", response: json({ error: "Editor path is invalid" }, 400) };
    upstream = await fetchTarget(target).catch(() => {
      throw unavailable();
    });
  }

  if (input.initialDocument && upstream.status === 503) {
    await upstream.body?.cancel();
    return {
      kind: "direct",
      response: scopeRuntimeEmbedding(reconnectingEditorDocument(), input.kabiroOrigin),
    };
  }
  return {
    kind: "track",
    response: buildUpstreamProxyResponse(
      upstream,
      target,
      origin,
      input.userID,
      input.epoch,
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
  collaboration?: ReturnType<typeof createWorkspaceCollaboration>,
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

  async function dispatchTrackedRoute(input: {
    request: Request;
    url: URL;
    userID: string;
    epoch: number;
    suffix: string;
    authorized: NonNullable<Awaited<ReturnType<typeof access.authorize>>>;
    signal: AbortSignal;
    initialDocument: boolean;
  }) {
    const execution = await runtime.route(
      input.suffix,
      new Request(input.request, { signal: input.signal }),
      input.authorized,
    );
    if (execution) return { kind: "track" as const, response: execution };
    const source = input.suffix.match(sourceActionRoute);
    if (source?.[1] && source[2]) {
      return {
        kind: "track" as const,
        response: await sources.forward(
          source[1],
          input.userID,
          source[2],
          new Request(input.request, { signal: input.signal }),
        ),
      };
    }
    if (input.suffix.startsWith("/__kabiro/"))
      return {
        kind: "track" as const,
        response: json({ error: "Editor operation is unavailable" }, 404),
      };
    return proxyEditorUpstream({ ...input, editors, kabiroOrigin });
  }

  async function handleImmediateRoute(
    parsed: NonNullable<ReturnType<typeof parseEditorRoute>>,
    request: Request,
    sessionID: string,
  ): Promise<Response | null> {
    if (parsed.suffix === "/__kabiro/context" && request.method === "GET")
      return json({ kabiroOrigin, userID: parsed.userID, epoch: parsed.epoch });
    const collabResponse = await handleCollaborationRequest(
      parsed.suffix,
      request,
      collaboration,
      parsed.userID,
      sessionID,
    );
    if (collabResponse) return collabResponse;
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
      const current = await editors.get(userID);
      if (workspaceID) await sources.get(workspaceID, userID);
      const token = await access.issue({
        userID,
        sessionID,
        epoch: current.epoch,
        expires: Date.now() + 8 * 60 * 60 * 1000,
        embedded,
      });
      const url = new URL(
        developerIDEPath(userID, current.epoch),
        developerIDEOrigin(kabiroOrigin, userID, current.epoch),
      );
      url.searchParams.set("kabiro-grant", token);
      if (workspaceID) url.searchParams.set("workspace", workspaceID);
      if (theme) url.searchParams.set("theme", theme);
      return url.href;
    },
    async socketData(request: Request): Promise<DeveloperEditorSocketData | Response> {
      const parsed = parseEditorRoute(request, kabiroOrigin);
      if (!parsed || request.headers.get("origin") !== parsed.url.origin)
        return json({ error: "Editor origin is invalid" }, 403);
      const { url, userID, epoch, suffix } = parsed;
      const authorized = await access.authorize(request, userID, epoch);
      if (!authorized) return json({ error: "Editor access required" }, 401);
      if (suffix !== "/socket.io/") return json({ error: "Editor socket is unavailable" }, 404);
      const target = new URL(`${suffix}${url.search}`, await editors.connection(userID, epoch));
      target.protocol = "ws:";
      const connectionToken = theiaConnectionToken(request.headers);
      return {
        kind: "developer-editor",
        token: authorized.token,
        userID,
        epoch,
        backendURL: target.href,
        ...(connectionToken ? { connectionToken } : {}),
      };
    },
    async executionSocketData(request: Request) {
      const url = kabiroRequestURL(request, kabiroOrigin);
      const match = url.pathname.match(editorRoute);
      if (!match?.[1] || !match[3] || request.headers.get("origin") !== url.origin)
        return json({ error: "Editor origin is invalid" }, 403);
      const authorized = await access.authorize(request, match[1], Number(match[2]));
      if (!authorized) return json({ error: "Editor access required" }, 401);
      return (
        (await runtime.socketData(match[3], authorized)) ??
        json({ error: "Interactive path is invalid" }, 404)
      );
    },
    async route(request: Request) {
      const parsed = parseEditorRoute(request, kabiroOrigin);
      if (!parsed) return json({ error: "Editor path is invalid" }, 404);
      const redeemed = await access.redeem(parsed.url, parsed.userID, parsed.epoch);
      if (redeemed) return redeemed;
      const authorized = await access.authorize(request, parsed.userID, parsed.epoch);
      if (!authorized) return json({ error: "Editor access required" }, 401);
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        request.headers.get("origin") !== parsed.url.origin
      )
        return json({ error: "Editor origin is invalid" }, 403);
      const immediate = await handleImmediateRoute(parsed, request, authorized.grant.sessionID);
      if (immediate) return immediate;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) controller.abort();
      requests.set(controller, authorized.token);
      const finish = () => {
        requests.delete(controller);
        request.signal.removeEventListener("abort", onAbort);
      };
      const initialDocument =
        request.method === "GET" &&
        parsed.suffix === "/" &&
        request.headers.get("accept")?.includes("text/html") === true;
      try {
        const result = await dispatchTrackedRoute({
          request,
          url: parsed.url,
          userID: parsed.userID,
          epoch: parsed.epoch,
          suffix: parsed.suffix,
          authorized,
          signal: controller.signal,
          initialDocument,
        });
        if (result.kind === "direct") {
          finish();
          return result.response;
        }
        return trackStreamingResponse(
          scopeRuntimeEmbedding(result.response, kabiroOrigin),
          controller,
          finish,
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
      if (!access.has(socket.data.token)) {
        socket.close(1008, "Editor access revoked");
        return;
      }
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
        if (socket.getBufferedAmount() > 12 << 20) {
          socket.close(1009, "Editor output limit exceeded");
          return;
        }
        socket.send(
          typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer),
        );
      });
      backend.addEventListener("close", () => {
        if (sockets.has(socket)) socket.close(1011, "Editor backend disconnected");
      });
      backend.addEventListener("error", () => {
        invalidateDeveloperIDEEndpoint(socket.data.userID, socket.data.epoch);
        if (sockets.has(socket)) socket.close(1011, "Editor backend unavailable");
      });
    },
    message(socket: EditorSocket, message: string | Uint8Array) {
      const connection = sockets.get(socket);
      if (!connection) return;
      if (!access.has(socket.data.token)) {
        socket.close(1008, "Editor access revoked");
        return;
      }
      const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      if (
        connection.backend.bufferedAmount + connection.bytes + bytes > 12 << 20 ||
        connection.queue.length >= 64
      ) {
        socket.close(1009, "Editor input limit exceeded");
        return;
      }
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
    async sweep(userID?: string) {
      await access.sweep(userID);
      runtime.sweep();
    },
  };
}
