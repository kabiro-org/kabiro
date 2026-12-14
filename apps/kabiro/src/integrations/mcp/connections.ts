import { randomBytes } from "node:crypto";
import {
  type FetchLike,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { updateMCPItemIn } from "#db/library-item";
import { libraryItem } from "#db/schema";
import {
  libraryCoverInput,
  type MCPAssignment,
  type MCPTool,
  mcpChoiceInput,
  mcpConnectInput,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { CommandError, parseBoundedCommand } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { mcpGrantInput } from "./commands";
import { mcpDigest } from "./controller-library";
import { createMCPLibrary } from "./library-service";
import { createRemoteConnection, secureMCPFetch } from "./oauth-provider";
import {
  type MCPConnectionContext,
  type MCPDatabase,
  type MCPSecrets,
  markConnectionReconnect,
  type OAuthFlowState,
  persistMaterial,
} from "./secrets";
import { evictCompiledMCPSchemas } from "./sources";

const OAUTH_FLOW_TTL_MS = 10 * 60_000;
const MAX_EPHEMERAL_ENTRIES = 1_000;
const POOL_IDLE_TTL_MS = 60_000;
const MAX_POOLED_CONNECTIONS = 64;

type RemoteMCPClient = Awaited<ReturnType<typeof createRemoteConnection>>;
type PooledMCP = { connectionId: string; client: RemoteMCPClient; lastUsed: number; inUse: number };

const NON_RETRYABLE_SDK_CODES = new Set<SdkErrorCode>([
  SdkErrorCode.RequestTimeout,
  SdkErrorCode.InvalidResult,
  SdkErrorCode.CapabilityNotSupported,
  SdkErrorCode.UnsupportedResultType,
  SdkErrorCode.ClientHttpAuthentication,
  SdkErrorCode.ClientHttpForbidden,
]);

const isRetryableTransportError = (
  cause: unknown,
  callerSignal: AbortSignal,
  timeoutSignal: AbortSignal,
) =>
  !callerSignal.aborted &&
  !timeoutSignal.aborted &&
  !(
    cause instanceof CommandError ||
    cause instanceof ProtocolError ||
    cause instanceof UnauthorizedError
  ) &&
  !(cause instanceof SdkError && NON_RETRYABLE_SDK_CODES.has(cause.code));

function pruneTimedMap<T extends { expiresAt: number }>(map: Map<string, T>, now: number) {
  for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
  while (map.size >= MAX_EPHEMERAL_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const markConnectionReady = (
  db: MCPDatabase["db"] | ReturnType<typeof drizzleTransaction>,
  id: string,
  tools: MCPTool[],
) =>
  updateMCPItemIn(
    db,
    id,
    {
      connectionState: "ready",
      tools,
      allowedTools: tools.map(({ name, digest }) => ({ name, digest })),
      connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
      connectionUpdatedAt: expression<Date>`now()`,
    },
    eq(libraryItem.connectionState, "authorizing"),
  );

async function discoverTools(client: RemoteMCPClient): Promise<MCPTool[]> {
  await client.connect();
  return client.tools();
}

async function admitConnection(
  ctx: MCPConnectionContext,
  id: string,
  userId: string,
  input: typeof mcpConnectInput._output,
) {
  const authentication = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await ctx.library.authorizeIn(sql, id, userId);
    const revision = await ctx.library.revisionIn(sql, input.revisionId);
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
      credentialEpoch: input.commandId,
      connectionUpdatedAt: expression<Date>`now()`,
    });
    return revision.content.authentication;
  });
  for (const [digest, flow] of ctx.oauthFlows)
    if (flow.connectionId === id) ctx.oauthFlows.delete(digest);
  return authentication;
}

async function connectMCP(ctx: MCPConnectionContext, id: string, userId: string, value: unknown) {
  const input = mcpConnectInput.parse(value);
  return ctx.serializeConnection(id, async () => {
    const authentication = await admitConnection(ctx, id, userId, input);
    let client: RemoteMCPClient | undefined;
    let flowDigest: string | undefined;
    try {
      if (input.token) await persistMaterial(ctx, id, { bearer: input.token });
      let state: string | undefined;
      let flow: OAuthFlowState | undefined;
      if (authentication === "oauth") {
        state = randomBytes(32).toString("base64url");
        flowDigest = mcpDigest(state);
        const now = ctx.now();
        pruneTimedMap(ctx.oauthFlows, now);
        flow = {
          stateDigest: flowDigest,
          connectionId: id,
          actorId: userId,
          redirectUri: ctx.callback,
          status: "pending",
          expiresAt: now + OAUTH_FLOW_TTL_MS,
        };
        ctx.oauthFlows.set(flowDigest, flow);
      }
      client = await createRemoteConnection(ctx, id, state, undefined, flow);
      try {
        const tools = await discoverTools(client);
        await markConnectionReady(ctx.database.db, id, tools);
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
  const stateDigest = mcpDigest(state);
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
    await ctx.database.client.begin((sql) =>
      ctx.library.authorizeIn(sql, flow.connectionId, userId),
    );
    let client: RemoteMCPClient | undefined;
    try {
      client = await createRemoteConnection(ctx, flow.connectionId, undefined, undefined, flow);
      await client.transport.finishAuth(params);
      const connected = await createRemoteConnection(ctx, flow.connectionId);
      try {
        const tools = await discoverTools(connected);
        await markConnectionReady(ctx.database.db, flow.connectionId, tools);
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
  _signingKey: string,
  kabiroOrigin: string,
  fetcher: FetchLike = secureMCPFetch,
  now: () => number = Date.now,
) {
  const baseLibrary = createMCPLibrary(database);
  const pool = new Map<string, PooledMCP>();
  const evictions = new Map<string, number>();
  const closeClient = (client: RemoteMCPClient) => void client.close().catch(() => {});

  function evictKey(key: string, expected?: RemoteMCPClient) {
    const entry = pool.get(key);
    if (!entry || (expected && entry.client !== expected)) return;
    pool.delete(key);
    closeClient(entry.client);
  }

  function evictConnection(connectionId: string) {
    evictCompiledMCPSchemas(connectionId);
    if (!evictions.has(connectionId) && evictions.size >= MAX_EPHEMERAL_ENTRIES) {
      const oldest = evictions.keys().next().value;
      if (oldest !== undefined) evictions.delete(oldest);
    }
    evictions.set(connectionId, (evictions.get(connectionId) ?? 0) + 1);
    for (const [key, entry] of [...pool]) if (entry.connectionId === connectionId) evictKey(key);
  }

  const insertIntoPool = (key: string, connectionId: string, remote: RemoteMCPClient) => {
    if (pool.has(key)) return { key, client: remote, reused: false, pooled: false };
    if (pool.size >= MAX_POOLED_CONNECTIONS) {
      const oldest = [...pool].find(([, e]) => e.inUse === 0)?.[0];
      if (oldest !== undefined) evictKey(oldest);
    }
    pool.set(key, { connectionId, client: remote, lastUsed: now(), inUse: 1 });
    return { key, client: remote, reused: false, pooled: true };
  };

  const releaseAcquired = (
    acquired: { key: string; client: RemoteMCPClient; pooled: boolean },
    evictOnIdle: boolean,
  ) => {
    if (!acquired.pooled) return closeClient(acquired.client);
    const entry = pool.get(acquired.key);
    if (entry?.client !== acquired.client) return;
    entry.inUse = Math.max(0, entry.inUse - 1);
    if (evictOnIdle && entry.inUse === 0) evictKey(acquired.key, acquired.client);
    else entry.lastUsed = now();
  };

  async function acquireClient(
    connectionId: string,
    signal: AbortSignal,
  ): Promise<{ key: string; client: RemoteMCPClient; reused: boolean; pooled: boolean }> {
    signal.throwIfAborted();
    const ts = now();
    for (const [k, e] of [...pool])
      if (e.inUse === 0 && ts - e.lastUsed > POOL_IDLE_TTL_MS) evictKey(k);
    const existing = pool.get(connectionId);
    if (existing) {
      pool.delete(connectionId);
      pool.set(connectionId, existing);
      existing.lastUsed = ts;
      existing.inUse += 1;
      return { key: connectionId, client: existing.client, reused: true, pooled: true };
    }
    const gen = evictions.get(connectionId) ?? 0;
    const connectAbort = new AbortController();
    const onAbort = () => connectAbort.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let remote: RemoteMCPClient | undefined;
    try {
      remote = await createRemoteConnection(ctx, connectionId, undefined, connectAbort.signal);
      await remote.connect();
    } catch (cause) {
      if (remote) closeClient(remote);
      throw cause;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    if (connectAbort.signal.aborted || signal.aborted) {
      closeClient(remote);
      signal.throwIfAborted();
      throw new CommandError("unavailable", "MCP connection aborted during startup");
    }
    if ((evictions.get(connectionId) ?? 0) !== gen) {
      closeClient(remote);
      throw new CommandError("unavailable", "MCP connection was closed");
    }
    return insertIntoPool(connectionId, connectionId, remote);
  }

  const library: typeof baseLibrary = {
    ...baseLibrary,
    disconnect: async (id, userId) => {
      const result = await baseLibrary.disconnect(id, userId);
      evictConnection(id);
      return result;
    },
    review: async (id, userId, version, selected) => {
      const result = await baseLibrary.review(id, userId, version, selected);
      evictConnection(id);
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
    serializeConnection: createKeyedQueue().run,
  };

  async function invokeTool(
    assignment: MCPAssignment,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    allowRetry: boolean,
  ): Promise<Awaited<ReturnType<RemoteMCPClient["client"]["callTool"]>>> {
    signal.throwIfAborted();
    let acquired: Awaited<ReturnType<typeof acquireClient>> | undefined;
    const timeoutSignal = AbortSignal.timeout(30_000);
    const callSignal = AbortSignal.any([signal, timeoutSignal]);
    let onCallAbort: (() => void) | undefined;
    try {
      acquired = await acquireClient(assignment.connectionId, signal);
      const current = acquired;
      onCallAbort = () => {
        if (!current.pooled) return closeClient(current.client);
        const entry = pool.get(current.key);
        if (entry?.client === current.client && entry.inUse <= 1)
          evictKey(current.key, current.client);
      };
      callSignal.addEventListener("abort", onCallAbort, { once: true });
      if (callSignal.aborted) onCallAbort();
      const result = await current.client.client.callTool(
        { name, arguments: args },
        { signal: callSignal },
      );
      releaseAcquired(current, false);
      return result;
    } catch (cause) {
      if (acquired) releaseAcquired(acquired, true);
      if (allowRetry && acquired?.reused && isRetryableTransportError(cause, signal, timeoutSignal))
        return invokeTool(assignment, name, args, signal, false);
      if (cause instanceof CommandError) throw cause;
      throw new CommandError(
        "unavailable",
        "MCP lookup failed. Check connection status in Settings",
      );
    } finally {
      if (onCallAbort) callSignal.removeEventListener("abort", onCallAbort);
    }
  }

  return {
    library,
    resolveAssignment: (assignment: MCPAssignment, projectId: string, userId: string) =>
      database.client.begin(async (sql) => {
        const connection = await library.connectionIn(sql, assignment.connectionId);
        await library.usableIn(sql, connection, projectId, userId);
        const revision = await library.revisionIn(sql, connection.revisionId);
        return { name: revision.content.name };
      }),
    connect: async (id: string, userId: string, value: unknown) => {
      evictConnection(id);
      return connectMCP(ctx, id, userId, value);
    },
    callback: async (userId: string, params: URLSearchParams) => {
      const state = params.get("state");
      const flow = state ? ctx.oauthFlows.get(mcpDigest(state)) : undefined;
      if (flow) evictConnection(flow.connectionId);
      return completeOAuthCallback(ctx, userId, params);
    },
    async call(
      assignment: MCPAssignment,
      _projectId: string,
      _userId: string,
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
      const result = await invokeTool(assignment, name, args, signal, true);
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

const parseMCPCommand = <T>(input: unknown, schema: z.ZodType<T>) =>
  parseBoundedCommand(input, schema, 128_000, "MCP command");

export function createMCPService(
  connections: Pick<ReturnType<typeof createMCPConnections>, "library" | "connect">,
) {
  const { library } = connections;
  return {
    get: (userID: string, projectID?: string) => library.view(userID, projectID),
    save: (userID: string, input: z.input<typeof mcpSaveInput>) =>
      library.save(parseMCPCommand(input, mcpSaveInput), userID),
    cover: (userID: string, input: z.input<typeof libraryCoverInput>) =>
      library.cover(parseMCPCommand(input, libraryCoverInput), userID),
    choose: (userID: string, input: z.input<typeof mcpChoiceInput>) =>
      library.choose(parseMCPCommand(input, mcpChoiceInput), userID),
    connect: (userID: string, id: string, input: z.input<typeof mcpConnectInput>) =>
      connections.connect(id, userID, parseMCPCommand(input, mcpConnectInput)),
    review: (userID: string, id: string, input: z.input<typeof mcpReviewInput>) => {
      const value = parseMCPCommand(input, mcpReviewInput);
      return library.review(id, userID, value.expectedVersion, value.tools);
    },
    grant: (userID: string, id: string, input: z.input<typeof mcpGrantInput>) => {
      const value = parseMCPCommand(input, mcpGrantInput);
      return library.grant(id, value.projectId, userID, value.enabled, value.expectedVersion);
    },
    disconnect: (userID: string, id: string) => library.disconnect(id, userID),
  };
}
