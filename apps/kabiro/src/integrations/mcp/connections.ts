import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  Client,
  checkResourceAllowed,
  type FetchLike,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  resourceUrlFromServerUrl,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { and, eq, sql as expression, gt, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { updateMCPItemIn } from "#db/library-item";
import { libraryItem } from "#db/schema";
import {
  type MCPAssignment,
  type MCPTool,
  mcpConnectInput,
  mcpEndpoint,
  mcpTool,
  publicMCPAddress,
} from "#domain/skills-and-mcp";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import {
  createMCPLibrary,
  type MCPDatabase,
  mcpInvalidationReturning,
  notifyMCPItemInvalidation,
  parseCurrentMCPRevision,
} from "./library-service";

export { publicMCPAddress };
export type MCPSecret = { connectionId: string; material: Record<string, unknown> };
export type MCPSecrets = {
  configured: boolean;
  read(key: string): Promise<MCPSecret | undefined>;
  put(key: string, value: MCPSecret): Promise<void>;
  delete?(key: string): Promise<void>;
};
export const createMCPSecrets = (options?: OpenBaoOptions): MCPSecrets =>
  createTypedOpenBaoStore<MCPSecret>(undefined, options);
export const mcpSecretKey = (id: string) => `mcp/${id}`;

type Material = {
  bearer?: string;
  clients?: Record<string, StoredOAuthClientInformation>;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
};
type OAuthFlowState = {
  stateDigest: string;
  connectionId: string;
  actorId: string;
  redirectUri: string;
  verifier?: string;
  status: "pending" | "exchanging";
  expiresAt: number;
};
type CachedSecretEntry = {
  connectionId: string;
  material: Material;
  expiresAt: number;
};
type MCPConnectionContext = {
  database: MCPDatabase;
  secrets: MCPSecrets;
  library: ReturnType<typeof createMCPLibrary>;
  callback: string;
  fetcher: FetchLike;
  now: () => number;
  oauthFlows: Map<string, OAuthFlowState>;
  secretCache?: Map<string, CachedSecretEntry>;
  secretCacheEpoch?: Map<string, number>;
  serializeConnection: <T>(connectionId: string, fn: () => Promise<T>) => Promise<T>;
};

const MCP_SECRET_CACHE_TTL_MS = 60_000;

function invalidateCachedSecret(ctx: MCPConnectionContext, secretKey: string) {
  if (ctx.secretCacheEpoch) {
    if (ctx.secretCacheEpoch.size >= 512 && !ctx.secretCacheEpoch.has(secretKey)) {
      const oldest = ctx.secretCacheEpoch.keys().next().value;
      if (oldest !== undefined) ctx.secretCacheEpoch.delete(oldest);
    }
    ctx.secretCacheEpoch.set(secretKey, (ctx.secretCacheEpoch.get(secretKey) ?? 0) + 1);
  }
  if (ctx.secretCache) {
    for (const k of ctx.secretCache.keys())
      if (k.startsWith(`${secretKey}:`)) ctx.secretCache.delete(k);
  }
}

const assertConnectionActive = (
  connection: { state: string },
  message = "MCP authorization was replaced or disconnected",
) => {
  if (connection.state === "revoked") throw new CommandError("forbidden", message);
};
const markConnectionReconnect = (db: MCPDatabase["db"], id: string, onlyState?: "authorizing") =>
  updateMCPItemIn(
    db,
    id,
    { connectionState: "reconnect" },
    onlyState
      ? eq(libraryItem.connectionState, onlyState)
      : and(isNotNull(libraryItem.connectionState), ne(libraryItem.connectionState, "revoked")),
  );

export const secureMCPFetch: FetchLike = async (input, init) => {
  const request = new Request(input instanceof URL ? input.href : input, init);
  const url = new URL(mcpEndpoint.parse(request.url));
  if (url.port && url.port !== "443") throw new Error("MCP endpoints must use HTTPS port 443");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((a) => !publicMCPAddress(a.address)))
    throw new Error("MCP endpoints cannot access private, local or reserved networks");
  const response = await fetch(request, {
    redirect: "manual",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("MCP redirects are not allowed");
  }
  return response;
};

export function createRemoteMCP(
  endpoint: string,
  authentication?: OAuthClientProvider | { token(): Promise<string | undefined> },
  fetcher: FetchLike = secureMCPFetch,
  signal?: AbortSignal,
) {
  const lifetime = new AbortController();
  const cancellation = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const deadline = () => AbortSignal.any([cancellation, AbortSignal.timeout(30_000)]);
  const client = new Client({ name: "Kabiro", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    ...(authentication ? { authProvider: authentication } : {}),
    fetch: (input, init) => {
      const s = init?.signal ? AbortSignal.any([init.signal, cancellation]) : cancellation;
      s.throwIfAborted();
      return fetcher(input, { ...init, signal: s });
    },
    requestInit: { redirect: "error" },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
  return {
    client,
    transport,
    connect: async () => {
      cancellation.throwIfAborted();
      return client.connect(transport, { signal: deadline() });
    },
    close: () => {
      lifetime.abort();
      return client.close();
    },
    async tools(): Promise<MCPTool[]> {
      cancellation.throwIfAborted();
      const tools: MCPTool[] = [];
      const seen = new Set<string>();
      const catalogueDeadline = deadline();
      let cursor: string | undefined;
      let pages = 0;
      do {
        if (++pages > 16) throw new Error("MCP catalogue pagination exceeds its limit");
        const page = await client.listTools(cursor ? { cursor } : undefined, {
          signal: catalogueDeadline,
        });
        for (const tool of page.tools) {
          if (tools.length >= 256 || tools.some((old) => old.name === tool.name))
            throw new Error("MCP tool catalogue exceeds its bound or contains duplicate names");
          tools.push(
            mcpTool.parse({
              name: tool.name,
              description: (tool.description ?? "").slice(0, 8000),
              inputSchema: tool.inputSchema,
              readOnlyHint: tool.annotations?.readOnlyHint === true,
            }),
          );
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("MCP catalogue pagination repeated");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return tools;
    },
  };
}

async function persistMaterial(
  ctx: MCPConnectionContext,
  id: string,
  value: Material,
  tokenRefresh = false,
) {
  if (Buffer.byteLength(JSON.stringify(value)) > 131072)
    throw new CommandError("conflict", "MCP authorization metadata exceeds its storage limit");
  assertConnectionActive(
    await ctx.database.db.transaction((tx) => ctx.library.connectionIn(tx, id)),
    "MCP connection was disconnected or replaced",
  );
  const secretKey = mcpSecretKey(id);
  await ctx.secrets.put(secretKey, { connectionId: id, material: value });
  invalidateCachedSecret(ctx, secretKey);
  const committed = await ctx.database.db.transaction(async (db) => {
    const [updated] = await db
      .update(libraryItem)
      .set({
        secretKey,
        connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
      })
      .where(
        and(
          eq(libraryItem.id, id),
          isNotNull(libraryItem.connectionState),
          ne(libraryItem.connectionState, "revoked"),
        ),
      )
      .returning({ id: libraryItem.id, ...mcpInvalidationReturning });
    if (updated && tokenRefresh)
      await db
        .update(libraryItem)
        .set({ connectionState: "ready" })
        .where(
          and(
            eq(libraryItem.id, id),
            eq(libraryItem.connectionState, "reconnect"),
            gt(expression<number>`jsonb_array_length(${libraryItem.allowedTools})`, 0),
          ),
        );
    await notifyMCPItemInvalidation(db, updated);
    return Boolean(updated);
  });
  if (!committed)
    throw new CommandError("conflict", "MCP credentials changed or were disconnected");
}

function createOAuthProvider(
  ctx: MCPConnectionContext,
  id: string,
  initialData: Material,
  state?: string,
  flow?: OAuthFlowState,
) {
  let data = initialData;
  let redirect: string | undefined;
  const redirectUrl = flow?.redirectUri ?? ctx.callback;
  const patchData = async (patch: Partial<Material>) => {
    data = { ...data, ...patch };
    await persistMaterial(ctx, id, data);
  };
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: {
      client_name: "Kabiro",
      redirect_uris: [redirectUrl],
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    },
    state: () => {
      if (!state) throw new CommandError("conflict", "Reconnect this MCP connection in Settings");
      return state;
    },
    clientInformation: (context) => (context ? data.clients?.[context.issuer] : undefined),
    saveClientInformation: async (info, context) => {
      if (!state) {
        await markConnectionReconnect(ctx.database.db, id);
        throw new CommandError(
          "conflict",
          "OAuth client registration changed. Reconnect explicitly in Settings",
        );
      }
      if (!context) throw new Error("OAuth client registration is missing its issuer");
      await patchData({ clients: { ...data.clients, [context.issuer]: info } });
    },
    tokens: (context) =>
      !context || data.tokens?.issuer === context.issuer ? data.tokens : undefined,
    saveTokens: async (tokens) => {
      const refreshing = Boolean(data.tokens);
      if (refreshing) {
        const granted = new Set((data.tokens?.scope ?? "").split(/\s+/).filter(Boolean));
        const incoming = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
        if (!granted.size || incoming.some((scope) => !granted.has(scope))) {
          await markConnectionReconnect(ctx.database.db, id);
          throw new CommandError(
            "forbidden",
            "OAuth permissions changed. Reconnect and review the connection in Settings",
          );
        }
      }
      data = {
        ...data,
        tokens:
          tokens.scope === undefined && data.tokens?.scope
            ? { ...tokens, scope: data.tokens.scope }
            : tokens,
      };
      delete data.verifier;
      await persistMaterial(ctx, id, data, refreshing && !state);
    },
    redirectToAuthorization: (url) => {
      if (!state) throw new CommandError("conflict", "Reconnect this MCP connection in Settings");
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("OAuth authorization requires a secure URL");
      redirect = url.href;
    },
    saveCodeVerifier: async (verifier) => {
      if (flow) flow.verifier = verifier;
      await patchData({ verifier });
    },
    codeVerifier: () => {
      const verifier = flow?.verifier ?? data.verifier;
      if (!verifier) throw new CommandError("conflict", "OAuth authorization has expired");
      return verifier;
    },
    saveDiscoveryState: (discovery) => patchData({ discovery }),
    discoveryState: () => data.discovery,
    validateResourceURL: async (endpoint, resource) => {
      const expected = resourceUrlFromServerUrl(endpoint);
      if (
        resource &&
        !checkResourceAllowed({ requestedResource: expected, configuredResource: resource })
      )
        throw new Error("OAuth resource does not match the MCP endpoint");
      return expected;
    },
    invalidateCredentials: async (scope) => {
      const keys: Record<string, keyof Material> = {
        tokens: "tokens",
        client: "clients",
        verifier: "verifier",
        discovery: "discovery",
      };
      const next: Material = { ...data };
      for (const [k, field] of Object.entries(keys))
        if (scope === "all" || scope === k) delete next[field];
      await persistMaterial(ctx, id, next);
      data = next;
      if (!state && (scope === "all" || scope === "tokens"))
        await markConnectionReconnect(ctx.database.db, id);
    },
  };
  return { provider, redirect: () => redirect };
}

async function readCachedMaterial(
  ctx: MCPConnectionContext,
  id: string,
  secretKey: string | null,
  connectionVersion: number,
): Promise<Material> {
  if (!secretKey) return {};
  const now = ctx.now();
  const cacheKey = `${secretKey}:${connectionVersion}`;
  const cached = ctx.secretCache?.get(cacheKey);
  if (cached && cached.connectionId === id && now < cached.expiresAt) return { ...cached.material };
  const epochBefore = ctx.secretCacheEpoch?.get(secretKey) ?? 0;
  const stored = await ctx.secrets.read(secretKey);
  if (!stored || stored.connectionId !== id)
    throw new CommandError("unavailable", "The MCP credential is unavailable");
  const material = stored.material as Material;
  if (ctx.secretCache && (ctx.secretCacheEpoch?.get(secretKey) ?? 0) === epochBefore) {
    if (ctx.secretCache.size >= 128) {
      const oldest = ctx.secretCache.keys().next().value;
      if (oldest !== undefined) ctx.secretCache.delete(oldest);
    }
    ctx.secretCache.set(cacheKey, {
      connectionId: id,
      material: { ...material },
      expiresAt: ctx.now() + MCP_SECRET_CACHE_TTL_MS,
    });
  }
  return { ...material };
}

async function createRemoteConnection(
  ctx: MCPConnectionContext,
  id: string,
  state?: string,
  signal?: AbortSignal,
  flow?: OAuthFlowState,
) {
  const [row] = await ctx.database.db
    .select({
      revisionId: libraryItem.connectionRevisionId,
      state: libraryItem.connectionState,
      secretKey: libraryItem.secretKey,
      authorizedBy: libraryItem.authorizedBy,
      currentRevisionId: libraryItem.currentRevisionId,
      latestRevision: libraryItem.latestRevision,
      connectionVersion: libraryItem.connectionVersion,
      currentContent: libraryItem.currentContent,
      currentContentDigest: libraryItem.currentContentDigest,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.id, id), isNotNull(libraryItem.connectionState)))
    .limit(1);
  if (!row?.state || !row.revisionId || !row.authorizedBy)
    throw new CommandError("not-found", "MCP connection not found");
  assertConnectionActive({ state: row.state });
  if (!state && !flow && row.state === "reconnect")
    throw new CommandError(
      "conflict",
      "MCP token renewal is pending or uncertain. Reconnect in Settings",
    );
  const revision = row.currentRevisionId === row.revisionId ? parseCurrentMCPRevision(row) : null;
  if (!revision) throw new CommandError("not-found", "MCP revision not found");
  const data = await readCachedMaterial(ctx, id, row.secretKey, row.connectionVersion);
  if (revision.content.authentication === "oauth") {
    const oauth = createOAuthProvider(ctx, id, data, state, flow);
    return {
      ...createRemoteMCP(revision.content.endpoint, oauth.provider, ctx.fetcher, signal),
      redirect: oauth.redirect,
    };
  }
  return {
    ...createRemoteMCP(
      revision.content.endpoint,
      revision.content.authentication === "bearer" ? { token: async () => data.bearer } : undefined,
      ctx.fetcher,
      signal,
    ),
    redirect: () => undefined,
  };
}

type RemoteMCPClient = Awaited<ReturnType<typeof createRemoteConnection>>;
const hashState = (state: string) => createHash("sha256").update(state).digest("hex");

function pruneTimedMap<T extends { expiresAt: number }>(map: Map<string, T>, now: number) {
  for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
  while (map.size >= 1_000) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

async function discoverAndMarkReady(db: MCPDatabase["db"], id: string, client: RemoteMCPClient) {
  await client.connect();
  const tools = await client.tools();
  await updateMCPItemIn(
    db,
    id,
    {
      connectionState: "ready",
      tools,
      allowedTools: tools.map((t) => t.name),
      connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
    },
    eq(libraryItem.connectionState, "authorizing"),
  );
}

async function connectMCP(ctx: MCPConnectionContext, id: string, userId: string, value: unknown) {
  const input = mcpConnectInput.parse(value);
  return ctx.serializeConnection(id, async () => {
    const authentication = await ctx.database.db.transaction(async (db) => {
      await ctx.library.authorizeIn(db, id, userId);
      const revision = await ctx.library.revisionIn(db, input.revisionId);
      if (revision.libraryId !== id)
        throw new CommandError("conflict", "MCP revision belongs to another entry");
      if (revision.content.authentication === "bearer" && !input.token)
        throw new CommandError("conflict", "Enter the read-only access token");
      if (revision.content.authentication !== "bearer" && input.token)
        throw new CommandError("conflict", "This MCP connection does not accept a bearer token");
      await updateMCPItemIn(db, id, {
        connectionRevisionId: input.revisionId,
        connectionState: "authorizing",
        connectionVersion: expression<number>`CASE WHEN ${libraryItem.connectionState} IS NULL THEN 0 ELSE ${libraryItem.connectionVersion}+1 END`,
        secretKey: null,
        tools: [],
        allowedTools: [],
        authorizedBy: userId,
      });
      return revision.content.authentication;
    });
    for (const [digest, flow] of ctx.oauthFlows)
      if (flow.connectionId === id) ctx.oauthFlows.delete(digest);

    let client: RemoteMCPClient | undefined;
    let flowDigest: string | undefined;
    try {
      if (input.token) await persistMaterial(ctx, id, { bearer: input.token });
      let state: string | undefined;
      let flow: OAuthFlowState | undefined;
      if (authentication === "oauth") {
        state = randomBytes(32).toString("base64url");
        flowDigest = hashState(state);
        const now = ctx.now();
        pruneTimedMap(ctx.oauthFlows, now);
        flow = {
          stateDigest: flowDigest,
          connectionId: id,
          actorId: userId,
          redirectUri: ctx.callback,
          status: "pending",
          expiresAt: now + 10 * 60_000,
        };
        ctx.oauthFlows.set(flowDigest, flow);
      }
      client = await createRemoteConnection(ctx, id, state, undefined, flow);
      try {
        await discoverAndMarkReady(ctx.database.db, id, client);
      } catch (cause) {
        if (!(cause instanceof UnauthorizedError) || !client.redirect()) throw cause;
      }
      return { authorizationUrl: client.redirect() ?? null };
    } catch {
      if (flowDigest) ctx.oauthFlows.delete(flowDigest);
      await markConnectionReconnect(ctx.database.db, id, "authorizing");
      throw new CommandError(
        "unavailable",
        "Could not connect to the MCP server. Check its endpoint, account access and OAuth callback allowlist",
      );
    } finally {
      await client?.close().catch(() => {});
    }
  });
}

async function completeOAuthCallback(
  ctx: MCPConnectionContext,
  userId: string,
  params: URLSearchParams,
) {
  const state = params.get("state");
  if (!state || !params.get("code") || params.has("error"))
    throw new CommandError("conflict", "MCP authorization was cancelled or is invalid");
  const stateDigest = hashState(state);
  const flow = ctx.oauthFlows.get(stateDigest);
  if (
    !flow ||
    flow.actorId !== userId ||
    flow.status !== "pending" ||
    flow.expiresAt <= ctx.now()
  ) {
    if (flow && flow.expiresAt <= ctx.now()) ctx.oauthFlows.delete(stateDigest);
    throw new CommandError(
      "forbidden",
      "MCP authorization has expired or belongs to another session",
    );
  }
  flow.status = "exchanging";
  return ctx.serializeConnection(flow.connectionId, async () => {
    await ctx.database.db.transaction((tx) =>
      ctx.library.authorizeIn(tx, flow.connectionId, userId),
    );
    let client: RemoteMCPClient | undefined;
    try {
      client = await createRemoteConnection(ctx, flow.connectionId, undefined, undefined, flow);
      await client.transport.finishAuth(params);
      const connected = await createRemoteConnection(ctx, flow.connectionId);
      try {
        await discoverAndMarkReady(ctx.database.db, flow.connectionId, connected);
        ctx.oauthFlows.delete(stateDigest);
      } finally {
        await connected.close().catch(() => {});
      }
      return { connected: true };
    } catch {
      ctx.oauthFlows.delete(stateDigest);
      await markConnectionReconnect(ctx.database.db, flow.connectionId, "authorizing");
      throw new CommandError(
        "unavailable",
        "MCP authorization could not be completed. Start a new connection in Settings",
      );
    } finally {
      await client?.close().catch(() => {});
    }
  });
}

export function createMCPConnections(
  database: MCPDatabase,
  secrets: MCPSecrets,
  kabiroOrigin: string,
  fetcher: FetchLike = secureMCPFetch,
  now: () => number = Date.now,
) {
  const secretCache = new Map<string, CachedSecretEntry>();
  const secretCacheEpoch = new Map<string, number>();
  const baseLibrary = createMCPLibrary(database);
  const library: typeof baseLibrary = {
    ...baseLibrary,
    disconnect: async (id, userId) => {
      const result = await baseLibrary.disconnect(id, userId);
      const secretKey = mcpSecretKey(id);
      invalidateCachedSecret(ctx, secretKey);
      if (secrets.configured && secrets.delete) await secrets.delete(secretKey).catch(() => {});
      return result;
    },
  };
  const ctx: MCPConnectionContext = {
    database,
    secrets,
    library,
    callback: new URL("/api/mcp/oauth/callback", kabiroOrigin).href,
    fetcher,
    now,
    oauthFlows: new Map<string, OAuthFlowState>(),
    secretCache,
    secretCacheEpoch,
    serializeConnection: createKeyedQueue().run,
  };

  return {
    library,
    resolveAssignment: async (assignment: MCPAssignment, projectId: string, userId: string) => {
      const connection = await library.connectionIn(database.db, assignment.connectionId);
      await library.usableIn(database.db, connection, projectId, userId);
      return { name: (await library.revisionIn(database.db, connection.revisionId)).content.name };
    },
    connect: (id: string, userId: string, value: unknown) => connectMCP(ctx, id, userId, value),
    callback: (userId: string, params: URLSearchParams) =>
      completeOAuthCallback(ctx, userId, params),
    async call(
      assignment: MCPAssignment,
      name: string,
      args: Record<string, unknown>,
      authorize: () => Promise<void>,
      signal: AbortSignal,
    ) {
      if (!assignment.tools.some((t) => t.name === name))
        throw new CommandError("forbidden", "This MCP tool was not admitted");
      signal.throwIfAborted();
      await authorize();
      signal.throwIfAborted();
      const callSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      let remote: RemoteMCPClient | undefined;
      let result: Awaited<ReturnType<RemoteMCPClient["client"]["callTool"]>>;
      try {
        remote = await createRemoteConnection(ctx, assignment.connectionId, undefined, callSignal);
        await remote.connect();
        result = await remote.client.callTool({ name, arguments: args }, { signal: callSignal });
      } catch (cause) {
        if (cause instanceof CommandError) throw cause;
        throw new CommandError(
          "unavailable",
          "MCP lookup failed. Check connection status in Settings",
        );
      } finally {
        if (remote) void remote.close().catch(() => {});
      }
      const text = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (Buffer.byteLength(text) > 64000)
        throw new CommandError("conflict", "MCP result exceeds the context limit");
      return { content: text, isError: result.isError === true };
    },
  };
}

export function createMCPOAuthCallback(
  connections: Pick<ReturnType<typeof createMCPConnections>, "callback">,
) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/mcp/oauth/callback") return undefined;
    if (request.method !== "GET") return new Response(null, { status: 405 });
    try {
      await connections.callback(userID, url.searchParams);
      return new Response(
        "MCP connected. Return to the MCP library in Settings to review and approve read-only access.",
        {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        },
      );
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError)
        return json({ error: "Invalid MCP callback" }, 400);
      throw cause;
    }
  };
}
