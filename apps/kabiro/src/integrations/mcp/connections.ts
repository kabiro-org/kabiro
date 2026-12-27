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
import { getLibraryItemIn, updateMCPItemIn } from "#db/library-item";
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
  parseCurrentMCPDefinition,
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
  discovery?: OAuthDiscoveryState;
};
type OAuthFlow = {
  connectionId: string;
  actorId: string;
  redirectUri: string;
  verifier?: string;
  status: "pending" | "exchanging";
  expiresAt: number;
};

const hashState = (state: string) => createHash("sha256").update(state).digest("hex");
const markReconnect = (db: MCPDatabase["db"], id: string, only?: "authorizing") =>
  updateMCPItemIn(
    db,
    id,
    { connectionState: "reconnect" },
    only
      ? eq(libraryItem.connectionState, only)
      : and(isNotNull(libraryItem.connectionState), ne(libraryItem.connectionState, "revoked")),
  );

export const secureMCPFetch: FetchLike = async (input, init) => {
  const request = new Request(input instanceof URL ? input.href : input, init);
  const url = new URL(mcpEndpoint.parse(request.url));
  if (url.port && url.port !== "443") throw new Error("MCP endpoints must use HTTPS port 443");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => !publicMCPAddress(a.address)))
    throw new Error("MCP endpoints cannot access private, local or reserved networks");
  const res = await fetch(request, {
    redirect: "manual",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new Error("MCP redirects are not allowed");
  }
  return res;
};

function createRemoteMCP(
  endpoint: string,
  authentication?: OAuthClientProvider | { token(): Promise<string | undefined> },
  fetcher: FetchLike = secureMCPFetch,
  signal?: AbortSignal,
) {
  const lifetime = new AbortController();
  const cancel = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const deadline = () => AbortSignal.any([cancel, AbortSignal.timeout(30_000)]);
  const client = new Client({ name: "Kabiro", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    ...(authentication && { authProvider: authentication }),
    fetch: (input, init) => {
      const s = init?.signal ? AbortSignal.any([init.signal, cancel]) : cancel;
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
    connect: () => {
      cancel.throwIfAborted();
      return client.connect(transport, { signal: deadline() });
    },
    close: () => {
      lifetime.abort();
      return client.close();
    },
    async tools(): Promise<MCPTool[]> {
      cancel.throwIfAborted();
      const [tools, seen, catDeadline] = [[] as MCPTool[], new Set<string>(), deadline()];
      for (let cursor: string | undefined, pages = 1; ; pages++) {
        if (pages > 16) throw new Error("MCP catalogue pagination exceeds its limit");
        const page = await client.listTools(cursor ? { cursor } : undefined, {
          signal: catDeadline,
        });
        for (const t of page.tools) {
          if (tools.length >= 256 || tools.some((old) => old.name === t.name))
            throw new Error("MCP tool catalogue exceeds its bound or contains duplicate names");
          tools.push(
            mcpTool.parse({
              name: t.name,
              description: (t.description ?? "").slice(0, 8000),
              inputSchema: t.inputSchema,
              readOnlyHint: t.annotations?.readOnlyHint === true,
            }),
          );
        }
        cursor = page.nextCursor;
        if (!cursor) return tools;
        if (seen.has(cursor)) throw new Error("MCP catalogue pagination repeated");
        seen.add(cursor);
      }
    },
  };
}

type RemoteMCP = ReturnType<typeof createRemoteMCP>;

export function createMCPConnections(
  database: MCPDatabase,
  secrets: MCPSecrets,
  kabiroOrigin: string,
  fetcher: FetchLike = secureMCPFetch,
  now: () => number = Date.now,
) {
  const baseLibrary = createMCPLibrary(database);
  const pool = new WeakMap<AbortSignal, Map<string, Promise<RemoteMCP>>>();
  const activeByConn = new Map<string, Set<() => void>>();

  const evictConnection = (id: string) => {
    const cleaners = activeByConn.get(id);
    if (!cleaners) return;
    activeByConn.delete(id);
    for (const close of cleaners) close();
  };

  const library: typeof baseLibrary = {
    ...baseLibrary,
    disconnect: async (id, userId) => {
      evictConnection(id);
      const res = await baseLibrary.disconnect(id, userId);
      if (secrets.configured) await secrets.delete?.(mcpSecretKey(id)).catch(() => {});
      return res;
    },
  };
  const callbackUrl = new URL("/api/mcp/oauth/callback", kabiroOrigin).href;
  const flows = new Map<string, OAuthFlow>();
  const serialize = createKeyedQueue().run;

  async function persistMaterial(id: string, value: Material, tokenRefresh = false) {
    if (Buffer.byteLength(JSON.stringify(value)) > 131072)
      throw new CommandError("conflict", "MCP authorization metadata exceeds its storage limit");
    const conn = await database.db.transaction((tx) => library.connectionIn(tx, id));
    if (conn.state === "revoked")
      throw new CommandError("forbidden", "MCP connection was disconnected or replaced");
    const secretKey = mcpSecretKey(id);
    await secrets.put(secretKey, { connectionId: id, material: value });
    const committed = await database.db.transaction(async (db) => {
      const [updated] = await db
        .update(libraryItem)
        .set({ secretKey })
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

  function makeOAuthProvider(id: string, initial: Material, state?: string, flow?: OAuthFlow) {
    let data = initial;
    let redirect: string | undefined;
    const redirectUrl = flow?.redirectUri ?? callbackUrl;
    const patch = async (p: Partial<Material>) => {
      data = { ...data, ...p };
      await persistMaterial(id, data);
    };
    const needReconnect = (): never => {
      throw new CommandError("conflict", "Reconnect this MCP connection in Settings");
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
      state: () => state ?? needReconnect(),
      clientInformation: (c) => (c ? data.clients?.[c.issuer] : undefined),
      saveClientInformation: async (info, c) => {
        if (!state) {
          await markReconnect(database.db, id);
          throw new CommandError(
            "conflict",
            "OAuth client registration changed. Reconnect explicitly in Settings",
          );
        }
        if (!c) throw new Error("OAuth client registration is missing its issuer");
        await patch({ clients: { ...data.clients, [c.issuer]: info } });
      },
      tokens: (c) => (!c || data.tokens?.issuer === c.issuer ? data.tokens : undefined),
      saveTokens: async (tokens) => {
        const refreshing = Boolean(data.tokens);
        if (refreshing) {
          const granted = new Set((data.tokens?.scope ?? "").split(/\s+/).filter(Boolean));
          if (
            !granted.size ||
            (tokens.scope ?? "")
              .split(/\s+/)
              .filter(Boolean)
              .some((s) => !granted.has(s))
          ) {
            await markReconnect(database.db, id);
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
        await persistMaterial(id, data, refreshing && !state);
      },
      redirectToAuthorization: (url) => {
        if (!state) needReconnect();
        if (url.protocol !== "https:" || url.username || url.password)
          throw new Error("OAuth authorization requires a secure URL");
        redirect = url.href;
      },
      saveCodeVerifier: (verifier) => {
        if (flow) flow.verifier = verifier;
      },
      codeVerifier: () => {
        if (!flow?.verifier) throw new CommandError("conflict", "OAuth authorization has expired");
        return flow.verifier;
      },
      saveDiscoveryState: (discovery) => patch({ discovery }),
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
        const fields = { tokens: "tokens", client: "clients", discovery: "discovery" } as const;
        const next: Material = { ...data };
        for (const [k, f] of Object.entries(fields))
          if (scope === "all" || scope === k) delete next[f];
        if (scope === "all" || scope === "verifier") if (flow) delete flow.verifier;
        await persistMaterial(id, next);
        data = next;
        if (!state && (scope === "all" || scope === "tokens")) await markReconnect(database.db, id);
      },
    };
    return { provider, redirect: () => redirect };
  }

  async function openRemote(id: string, state?: string, signal?: AbortSignal, flow?: OAuthFlow) {
    const row = await getLibraryItemIn(database.db, "mcp", id);
    if (!row?.connectionState || !row.authorizedBy)
      throw new CommandError("not-found", "MCP connection not found");
    if (row.connectionState === "revoked")
      throw new CommandError("forbidden", "MCP authorization was replaced or disconnected");
    if (!state && !flow && row.connectionState === "reconnect")
      throw new CommandError(
        "conflict",
        "MCP token renewal is pending or uncertain. Reconnect in Settings",
      );
    const rev = parseCurrentMCPDefinition(row);
    if (!rev) throw new CommandError("not-found", "MCP definition not found");
    let data: Material = {};
    if (row.secretKey) {
      const stored = await secrets.read(row.secretKey);
      if (!stored || stored.connectionId !== id)
        throw new CommandError("unavailable", "The MCP credential is unavailable");
      data = { ...(stored.material as Material) };
    }
    if (rev.content.authentication === "oauth") {
      const oauth = makeOAuthProvider(id, data, state, flow);
      return {
        ...createRemoteMCP(rev.content.endpoint, oauth.provider, fetcher, signal),
        redirect: oauth.redirect,
      };
    }
    const auth =
      rev.content.authentication === "bearer" ? { token: async () => data.bearer } : undefined;
    return {
      ...createRemoteMCP(rev.content.endpoint, auth, fetcher, signal),
      redirect: () => undefined,
    };
  }

  function acquirePooledClient(connectionId: string, signal: AbortSignal): Promise<RemoteMCP> {
    let map = pool.get(signal);
    if (!map) {
      map = new Map();
      pool.set(signal, map);
      const owned = map;
      signal.addEventListener(
        "abort",
        () => {
          for (const pending of owned.values()) void pending.then((r) => r.close()).catch(() => {});
          owned.clear();
        },
        { once: true },
      );
    }
    const existing = map.get(connectionId);
    if (existing) return existing;
    const owned = map;
    const cleanup = () => {
      const p = owned.get(connectionId);
      if (!p) return;
      owned.delete(connectionId);
      activeByConn.get(connectionId)?.delete(cleanup);
      void p.then((r) => r.close()).catch(() => {});
    };
    const timer = setTimeout(cleanup, 30_000);
    timer.unref?.();
    const pending = openRemote(connectionId, undefined, signal).then(async (remote) => {
      try {
        await remote.connect();
        return remote;
      } catch (cause) {
        clearTimeout(timer);
        owned.delete(connectionId);
        activeByConn.get(connectionId)?.delete(cleanup);
        await remote.close().catch(() => {});
        throw cause;
      }
    });
    owned.set(connectionId, pending);
    (
      activeByConn.get(connectionId) ?? activeByConn.set(connectionId, new Set()).get(connectionId)
    )?.add(cleanup);
    return pending;
  }

  async function discoverAndMarkReady(id: string, client: Awaited<ReturnType<typeof openRemote>>) {
    await client.connect();
    const tools = await client.tools();
    await updateMCPItemIn(
      database.db,
      id,
      { connectionState: "ready", tools, allowedTools: tools.map((t) => t.name) },
      eq(libraryItem.connectionState, "authorizing"),
    );
  }

  function startOAuthFlow(id: string, userId: string) {
    const state = randomBytes(32).toString("base64url");
    const digest = hashState(state);
    const t = now();
    for (const [k, f] of flows) if (f.expiresAt <= t) flows.delete(k);
    if (flows.size >= 1_000) flows.delete(flows.keys().next().value as string);
    const flow: OAuthFlow = {
      connectionId: id,
      actorId: userId,
      redirectUri: callbackUrl,
      status: "pending",
      expiresAt: t + 10 * 60_000,
    };
    flows.set(digest, flow);
    return { state, digest, flow };
  }

  async function runConnect(id: string, userId: string, input: z.output<typeof mcpConnectInput>) {
    evictConnection(id);
    const auth = await database.db.transaction(async (db) => {
      const rev = parseCurrentMCPDefinition(await library.authorizeIn(db, id, userId));
      if (!rev) throw new CommandError("not-found", "MCP definition not found");
      if (rev.content.authentication === "bearer" && !input.token)
        throw new CommandError("conflict", "Enter the read-only access token");
      if (rev.content.authentication !== "bearer" && input.token)
        throw new CommandError("conflict", "This MCP connection does not accept a bearer token");
      await updateMCPItemIn(db, id, {
        connectionState: "authorizing",
        secretKey: null,
        tools: [],
        allowedTools: [],
        authorizedBy: userId,
      });
      return rev.content.authentication;
    });
    for (const [k, f] of flows) if (f.connectionId === id) flows.delete(k);

    let client: Awaited<ReturnType<typeof openRemote>> | undefined;
    let flowDigest: string | undefined;
    try {
      if (input.token) await persistMaterial(id, { bearer: input.token });
      const started = auth === "oauth" ? startOAuthFlow(id, userId) : undefined;
      flowDigest = started?.digest;
      client = await openRemote(id, started?.state, undefined, started?.flow);
      try {
        await discoverAndMarkReady(id, client);
      } catch (cause) {
        if (!(cause instanceof UnauthorizedError) || !client.redirect()) throw cause;
      }
      return { authorizationUrl: client.redirect() ?? null };
    } catch {
      if (flowDigest) flows.delete(flowDigest);
      await markReconnect(database.db, id, "authorizing");
      throw new CommandError(
        "unavailable",
        "Could not connect to the MCP server. Check its endpoint, account access and OAuth callback allowlist",
      );
    } finally {
      await client?.close().catch(() => {});
    }
  }

  return {
    library,
    connect: (id: string, userId: string, value: unknown) => {
      const input = mcpConnectInput.parse(value);
      return serialize(id, () => runConnect(id, userId, input));
    },
    callback: async (userId: string, params: URLSearchParams) => {
      const state = params.get("state");
      if (!state || !params.get("code") || params.has("error"))
        throw new CommandError("conflict", "MCP authorization was cancelled or is invalid");
      const digest = hashState(state);
      const flow = flows.get(digest);
      if (
        !flow ||
        flow.actorId !== userId ||
        flow.status !== "pending" ||
        flow.expiresAt <= now()
      ) {
        if (flow && flow.expiresAt <= now()) flows.delete(digest);
        throw new CommandError(
          "forbidden",
          "MCP authorization has expired or belongs to another session",
        );
      }
      flow.status = "exchanging";
      return serialize(flow.connectionId, async () => {
        await database.db.transaction((tx) => library.authorizeIn(tx, flow.connectionId, userId));
        let client: Awaited<ReturnType<typeof openRemote>> | undefined;
        try {
          client = await openRemote(flow.connectionId, undefined, undefined, flow);
          await client.transport.finishAuth(params);
          const connected = await openRemote(flow.connectionId);
          try {
            await discoverAndMarkReady(flow.connectionId, connected);
            flows.delete(digest);
          } finally {
            await connected.close().catch(() => {});
          }
          return { connected: true };
        } catch {
          flows.delete(digest);
          await markReconnect(database.db, flow.connectionId, "authorizing");
          throw new CommandError(
            "unavailable",
            "MCP authorization could not be completed. Start a new connection in Settings",
          );
        } finally {
          await client?.close().catch(() => {});
        }
      });
    },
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
      try {
        const remote = await acquirePooledClient(assignment.connectionId, signal);
        const result = await remote.client.callTool(
          { name, arguments: args },
          { signal: callSignal },
        );
        const text = result.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        if (Buffer.byteLength(text) > 64000)
          throw new CommandError("conflict", "MCP result exceeds the context limit");
        return { content: text, isError: result.isError === true };
      } catch (cause) {
        evictConnection(assignment.connectionId);
        if (cause instanceof CommandError) throw cause;
        throw new CommandError(
          "unavailable",
          "MCP lookup failed. Check connection status in Settings",
        );
      }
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
