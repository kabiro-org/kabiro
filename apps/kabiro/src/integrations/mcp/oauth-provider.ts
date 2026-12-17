import { lookup } from "node:dns/promises";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  Client,
  checkResourceAllowed,
  type FetchLike,
  type OAuthClientProvider,
  resourceUrlFromServerUrl,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { mcpServer } from "#db/schema";
import { type MCPTool, mcpEndpoint, mcpTool, publicMCPAddress } from "#domain/skills-and-mcp";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createMCPConnections } from "./connections";
import { mcpDigest, parseCurrentMCPRevision } from "./controller-library";
import {
  assertConnectionActive,
  type Material,
  type MCPConnectionContext,
  markConnectionReconnect,
  type OAuthFlowState,
  persistMaterial,
  readMaterial,
} from "./secrets";

export { publicMCPAddress };

const DNS_CACHE_TTL_MS = 30_000;
const MAX_DNS_CACHE_ENTRIES = 256;
type PinnedAddress = { address: string; family: number };
const dnsCache = new Map<string, { pinned: PinnedAddress; expiresAt: number }>();
const mcpHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30_000 });

async function resolvePinnedPublicAddress(hostname: string): Promise<PinnedAddress> {
  const ipFamily = isIP(hostname);
  if (ipFamily) {
    if (!publicMCPAddress(hostname))
      throw new Error("MCP endpoints cannot access private, local or reserved networks");
    return { address: hostname, family: ipFamily };
  }
  const now = Date.now();
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > now) {
    dnsCache.delete(hostname);
    dnsCache.set(hostname, cached);
    return cached.pinned;
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((a) => !publicMCPAddress(a.address)))
    throw new Error("MCP endpoints cannot access private, local or reserved networks");
  const pinned = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!pinned) throw new Error("MCP endpoint has no public address");
  if (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
    for (const [k, e] of dnsCache) if (e.expiresAt <= now) dnsCache.delete(k);
    while (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
      const oldest = dnsCache.keys().next().value;
      if (oldest === undefined) break;
      dnsCache.delete(oldest);
    }
  }
  dnsCache.set(hostname, { pinned, expiresAt: now + DNS_CACHE_TTL_MS });
  return pinned;
}

export const secureMCPFetch: FetchLike = async (input, init) => {
  const request = new Request(input instanceof URL ? input.href : input, init);
  const url = new URL(mcpEndpoint.parse(request.url));
  if (url.port && url.port !== "443") throw new Error("MCP endpoints must use HTTPS port 443");
  const pinned = await resolvePinnedPublicAddress(url.hostname.replace(/^\[|\]$/g, ""));
  let body: Buffer | undefined;
  if (request.body) {
    const bounded = await readBoundedRequestBody(request, { maxBytes: 262_144, timeoutMs: 30_000 });
    if (!bounded.ok)
      throw new Error(
        bounded.reason === "too-large" ? "MCP request is too large" : "MCP request body timed out",
      );
    body = Buffer.from(bounded.bytes);
  }
  return new Promise<Response>((resolve, reject) => {
    const outgoing = httpsRequest(
      url,
      {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        agent: mcpHttpsAgent,
        family: pinned.family,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
        lookup: (_host, options, cb) => {
          if (typeof options === "object" && options !== null && options.all) {
            (
              cb as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          cb(null, pinned.address, pinned.family);
        },
      },
      (incoming) => {
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          incoming.destroy();
          return reject(new Error("MCP redirects are not allowed"));
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers))
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        let bytes = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            incoming.on("data", (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > 2_097_152)
                return void incoming.destroy(new Error("MCP response is too large"));
              controller.enqueue(new Uint8Array(chunk));
            });
            incoming.on("end", () => controller.close());
            incoming.on("error", (error) => controller.error(error));
          },
          cancel: () => void incoming.destroy(),
        });
        resolve(
          new Response([204, 205, 304].includes(status) ? null : stream, { status, headers }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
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
              digest: mcpDigest({
                name: tool.name,
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
                outputSchema: tool.outputSchema,
                annotations: tool.annotations,
              }),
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

function createOAuthProvider(
  ctx: MCPConnectionContext,
  id: string,
  initialData: Material,
  state?: string,
  flow?: OAuthFlowState,
) {
  let data = initialData;
  let redirect: string | undefined;
  let refreshing = false;
  const redirectUrl = flow?.redirectUri ?? ctx.callback;
  const patchData = async (patch: Partial<Material>) => {
    data = { ...data, ...patch };
    await persistMaterial(ctx, id, data);
  };
  const abandonRefresh = async () => {
    if (!refreshing) return;
    refreshing = false;
    await markConnectionReconnect(ctx.database.db, id);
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
      if (!context) throw new Error("OAuth client registration is missing its issuer");
      await patchData({ clients: { ...data.clients, [context.issuer]: info } });
    },
    tokens: (context) =>
      !context || data.tokens?.issuer === context.issuer ? data.tokens : undefined,
    saveTokens: async (tokens) => {
      if (refreshing || data.tokens) {
        const granted = new Set((data.tokens?.scope ?? "").split(/\s+/).filter(Boolean));
        const incoming = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
        if (granted.size === 0 || incoming.some((scope) => !granted.has(scope))) {
          refreshing = false;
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
      const wasRefreshing = refreshing;
      await persistMaterial(ctx, id, data, wasRefreshing);
      refreshing = false;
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
      for (const [k, field] of Object.entries(keys))
        if (scope === "all" || scope === k) delete data[field];
      await persistMaterial(ctx, id, data);
    },
  };

  const guardedFetch: FetchLike = async (input, options) => {
    const request = new Request(input instanceof URL ? input.href : input, options);
    const regEndpoint = data.discovery?.authorizationServerMetadata?.registration_endpoint;
    if (
      !state &&
      request.method === "POST" &&
      regEndpoint &&
      request.url === new URL(regEndpoint).href
    ) {
      const reg: unknown = await request
        .clone()
        .json()
        .catch(() => null);
      if (
        reg &&
        typeof reg === "object" &&
        "client_name" in reg &&
        reg.client_name === "Kabiro" &&
        "redirect_uris" in reg
      ) {
        await markConnectionReconnect(ctx.database.db, id);
        throw new CommandError(
          "conflict",
          "OAuth client registration changed. Reconnect explicitly in Settings",
        );
      }
    }
    if (
      request.method === "POST" &&
      new URLSearchParams(await request.clone().text()).get("grant_type") === "refresh_token"
    ) {
      const current = await ctx.database.db.transaction((tx) => ctx.library.connectionIn(tx, id));
      assertConnectionActive(current);
      if (current.state === "reconnect")
        throw new CommandError(
          "conflict",
          "MCP token renewal is pending or uncertain. Reconnect in Settings",
        );
      refreshing = true;
    }
    try {
      const response = await ctx.fetcher(request.url, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        redirect: "error",
        ...(request.body ? { body: await request.text() } : {}),
      });
      if (!response.ok && refreshing) await abandonRefresh();
      return response;
    } catch (cause) {
      await abandonRefresh();
      throw cause;
    }
  };
  return { provider, fetch: guardedFetch, redirect: () => redirect, abandonRefresh };
}

export async function createRemoteConnection(
  ctx: MCPConnectionContext,
  id: string,
  state?: string,
  signal?: AbortSignal,
  flow?: OAuthFlowState,
) {
  const [row] = await ctx.database.db
    .select({
      revisionId: mcpServer.connectionRevisionId,
      state: mcpServer.connectionState,
      secretKey: mcpServer.secretKey,
      authorizedBy: mcpServer.authorizedBy,
      currentRevisionId: mcpServer.currentRevisionId,
      latestRevision: mcpServer.latestRevision,
      currentContent: mcpServer.currentContent,
      currentContentDigest: mcpServer.currentContentDigest,
    })
    .from(mcpServer)
    .where(and(eq(mcpServer.id, id), isNotNull(mcpServer.connectionState)))
    .limit(1);
  if (!row?.state || !row.revisionId || !row.authorizedBy)
    throw new CommandError("not-found", "MCP connection not found");
  assertConnectionActive({ state: row.state });
  const revision = row.currentRevisionId === row.revisionId ? parseCurrentMCPRevision(row) : null;
  if (!revision) throw new CommandError("not-found", "MCP revision not found");
  const data = await readMaterial(ctx, id, row.secretKey);
  if (revision.content.authentication === "oauth") {
    const oauth = createOAuthProvider(ctx, id, data, state, flow);
    const client = createRemoteMCP(revision.content.endpoint, oauth.provider, oauth.fetch, signal);
    return {
      ...client,
      close: async () => {
        try {
          await client.close();
        } finally {
          await oauth.abandonRefresh();
        }
      },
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

// The authorization server redirects a browser here. This is an external
// protocol, not a parallel UI command endpoint.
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
