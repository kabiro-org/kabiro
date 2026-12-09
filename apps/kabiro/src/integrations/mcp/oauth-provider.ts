import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  Client,
  checkResourceAllowed,
  type FetchLike,
  type OAuthClientProvider,
  resourceUrlFromServerUrl,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { and, eq, sql as expression, inArray, ne } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { operation } from "#db/schema";
import { type MCPTool, mcpEndpoint, mcpTool, publicMCPAddress } from "#domain/skills-and-mcp";
import { readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { mcpDigest } from "./controller-library";
import {
  assertConnectionActive,
  completeOperation,
  type MCPConnectionContext,
  markConnectionReconnect,
  persistMaterial,
  readMaterial,
} from "./secrets";

export { publicMCPAddress };

export const secureMCPFetch: FetchLike = async (input, init) => {
  const request = new Request(input instanceof URL ? input.href : input, init);
  const url = new URL(mcpEndpoint.parse(request.url));
  if (url.port && url.port !== "443") throw new Error("MCP endpoints must use HTTPS port 443");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((address) => !publicMCPAddress(address.address)))
    throw new Error("MCP endpoints cannot access private, local or reserved networks");
  const pinned = addresses.find((address) => address.family === 4) ?? addresses[0];
  if (!pinned) throw new Error("MCP endpoint has no public address");
  let body: Buffer | undefined;
  if (request.body) {
    const bounded = await readBoundedRequestBody(request, { maxBytes: 262_144, timeoutMs: 30_000 });
    if (!bounded.ok) {
      if (bounded.reason === "too-large") throw new Error("MCP request is too large");
      if (bounded.reason === "timeout") throw new Error("MCP request body timed out");
    } else {
      body = Buffer.from(bounded.bytes);
    }
  }
  return new Promise<Response>((resolve, reject) => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    const outgoing = httpsRequest(
      url,
      {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        agent: false,
        family: pinned.family,
        signal,
        lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family),
      },
      (incoming) => {
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          incoming.destroy();
          reject(new Error("MCP redirects are not allowed"));
          return;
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
              if (bytes > 2_097_152) {
                incoming.destroy(new Error("MCP response is too large"));
                return;
              }
              controller.enqueue(new Uint8Array(chunk));
            });
            incoming.on("end", () => controller.close());
            incoming.on("error", (error) => controller.error(error));
          },
          cancel() {
            incoming.destroy();
          },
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
    // OAuth discovery and renewal do not always use the transport's request signal.
    fetch: (input, init) => {
      const signal = init?.signal ? AbortSignal.any([init.signal, cancellation]) : cancellation;
      signal.throwIfAborted();
      return fetcher(input, { ...init, signal });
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
      let cursor: string | undefined;
      const seen = new Set<string>();
      const catalogueDeadline = deadline();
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

async function startTokenRefresh(ctx: MCPConnectionContext, id: string, epoch: string) {
  const candidateId = crypto.randomUUID();
  await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const current = await ctx.library.connectionIn(sql, id);
    assertConnectionActive(current, epoch);
    const [pending] = await db
      .select({ id: operation.id })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "mcp.token_refresh"),
          eq(operation.scopeType, "connection"),
          eq(operation.scopeId, id),
          expression<boolean>`${operation.payload}->>'credentialEpoch' = ${epoch}`,
          inArray(operation.state, ["intended", "uncertain"]),
        ),
      );
    if (pending)
      throw new CommandError(
        "conflict",
        "MCP token renewal is pending or uncertain. Reconnect in Settings",
      );
    await db.insert(operation).values({
      id: candidateId,
      kind: "mcp.token_refresh",
      scopeType: "connection",
      scopeId: id,
      activeKey: `mcp.token_refresh:${id}`,
      state: "intended",
      payload: { credentialEpoch: epoch },
      createdBy: current.authorizedBy,
    });
  });
  return candidateId;
}

async function createOAuthProvider(
  ctx: MCPConnectionContext,
  id: string,
  epoch: string,
  beforeRequest: () => Promise<void>,
  state?: string,
) {
  let data = await readMaterial(ctx, id, epoch);
  let redirect: string | undefined;
  let refreshId: string | undefined;

  async function abandonRefresh() {
    const pending = refreshId;
    refreshId = undefined;
    if (!pending) return;
    await ctx.database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const changed = await completeOperation(
        db,
        and(
          eq(operation.id, pending),
          eq(operation.kind, "mcp.token_refresh"),
          ne(operation.state, "committed"),
        ),
        "uncertain",
        { clearActiveKey: true },
      );
      if (changed.length) await markConnectionReconnect(db, id, epoch);
    });
  }

  const save = async () => persistMaterial(ctx, id, data, epoch);
  const provider: OAuthClientProvider = {
    redirectUrl: ctx.callback,
    clientMetadata: {
      client_name: "Kabiro",
      redirect_uris: [ctx.callback],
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
      data = { ...data, clients: { ...data.clients, [context.issuer]: info } };
      await save();
    },
    tokens: (context) =>
      !context || data.tokens?.issuer === context.issuer ? data.tokens : undefined,
    saveTokens: async (tokens) => {
      if (refreshId || data.tokens) {
        const granted = new Set((data.tokens?.scope ?? "").split(/\s+/).filter(Boolean));
        const incoming = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
        if (granted.size === 0 || incoming.some((scope) => !granted.has(scope))) {
          if (refreshId)
            await completeOperation(
              ctx.database.db,
              and(eq(operation.id, refreshId), eq(operation.kind, "mcp.token_refresh")),
              "uncertain",
              { clearActiveKey: true, error: "OAuth permissions changed" },
            );
          await markConnectionReconnect(ctx.database.db, id, epoch);
          throw new CommandError(
            "forbidden",
            "OAuth permissions changed. Reconnect and review the connection in Settings",
          );
        }
      }
      const nextTokens =
        tokens.scope === undefined && data.tokens?.scope
          ? { ...tokens, scope: data.tokens.scope }
          : tokens;
      data = { ...data, tokens: nextTokens };
      delete data.verifier;
      await persistMaterial(ctx, id, data, epoch, refreshId);
      refreshId = undefined;
    },
    redirectToAuthorization: (url) => {
      if (!state) throw new CommandError("conflict", "Reconnect this MCP connection in Settings");
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("OAuth authorization requires a secure URL");
      redirect = url.href;
    },
    saveCodeVerifier: async (verifier) => {
      data = { ...data, verifier };
      await save();
    },
    codeVerifier: () => {
      if (!data.verifier) throw new CommandError("conflict", "OAuth authorization has expired");
      return data.verifier;
    },
    saveDiscoveryState: async (discovery) => {
      data = { ...data, discovery };
      await save();
    },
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
      if (scope === "all" || scope === "tokens") delete data.tokens;
      if (scope === "all" || scope === "client") delete data.clients;
      if (scope === "all" || scope === "verifier") delete data.verifier;
      if (scope === "all" || scope === "discovery") delete data.discovery;
      await save();
    },
  };

  const guardedFetch: FetchLike = async (input, options) => {
    await beforeRequest();
    const request = new Request(input instanceof URL ? input.href : input, options);
    const registrationEndpoint = data.discovery?.authorizationServerMetadata?.registration_endpoint;
    if (
      !state &&
      request.method === "POST" &&
      registrationEndpoint &&
      request.url === new URL(registrationEndpoint).href
    ) {
      const registration: unknown = await request
        .clone()
        .json()
        .catch(() => null);
      if (
        registration &&
        typeof registration === "object" &&
        "client_name" in registration &&
        registration.client_name === "Kabiro" &&
        "redirect_uris" in registration
      ) {
        await markConnectionReconnect(ctx.database.db, id, epoch);
        throw new CommandError(
          "conflict",
          "OAuth client registration changed. Reconnect explicitly in Settings",
        );
      }
    }
    if (request.method === "POST") {
      const body = await request.clone().text();
      if (new URLSearchParams(body).get("grant_type") === "refresh_token")
        refreshId = await startTokenRefresh(ctx, id, epoch);
    }
    try {
      const response = await ctx.fetcher(request.url, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        redirect: "error",
        ...(request.body ? { body: await request.text() } : {}),
      });
      if (!response.ok && refreshId) await abandonRefresh();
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
  state: string | undefined,
  expectedEpoch: string,
  beforeRequest?: () => Promise<void>,
  signal?: AbortSignal,
) {
  const connection = await ctx.database.client.begin((sql) => ctx.library.connectionIn(sql, id));
  assertConnectionActive(connection, expectedEpoch);
  const guard =
    beforeRequest ??
    (() =>
      ctx.database.client.begin(async (sql) => {
        await ctx.library.authorizeIn(sql, id, connection.authorizedBy);
        const current = await ctx.library.connectionIn(sql, id);
        assertConnectionActive(current, expectedEpoch);
      }));
  const revision = await ctx.database.client.begin((sql) =>
    ctx.library.revisionIn(sql, connection.revisionId),
  );
  if (revision.content.authentication === "oauth") {
    const oauth = await createOAuthProvider(ctx, id, connection.credentialEpoch, guard, state);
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
  const data = await readMaterial(ctx, id, connection.credentialEpoch);
  return {
    ...createRemoteMCP(
      revision.content.endpoint,
      revision.content.authentication === "bearer" ? { token: async () => data.bearer } : undefined,
      async (url, init) => {
        await guard();
        return ctx.fetcher(url, init);
      },
      signal,
    ),
    redirect: () => undefined,
  };
}
