import { createHmac, randomBytes } from "node:crypto";
import { type FetchLike, UnauthorizedError } from "@modelcontextprotocol/client";
import { and, eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { libraryItem } from "#db/schema";
import {
  libraryCoverInput,
  type MCPAssignment,
  mcpChoiceInput,
  mcpConnectInput,
  mcpLibraryView,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { storeJsonBlob } from "../../platform/storage/objects";
import { CommandError, parseBoundedCommand } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { mcpGrantInput } from "./commands";
import { canonicalMCPJSON, mcpDigest } from "./controller-library";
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

const OAUTH_FLOW_TTL_MS = 10 * 60_000;
const MAX_EPHEMERAL_ENTRIES = 1_000;

function pruneTimedMap<T extends { expiresAt: number }>(map: Map<string, T>, now: number) {
  for (const [key, value] of map) {
    if (value.expiresAt <= now) map.delete(key);
  }
  while (map.size >= MAX_EPHEMERAL_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clearConnectionFlows(ctx: MCPConnectionContext, connectionId: string) {
  for (const [digest, flow] of ctx.oauthFlows) {
    if (flow.connectionId === connectionId) ctx.oauthFlows.delete(digest);
  }
}

async function markConnectionReady(
  db: MCPDatabase["db"],
  id: string,
  epoch: string,
  storedTools: Awaited<ReturnType<typeof storeJsonBlob>>,
  allowedTools: Array<{ name: string; digest: string }>,
) {
  const [ready] = await db
    .update(libraryItem)
    .set({
      connectionState: "ready",
      tools: storedTools,
      allowedTools,
      connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
      connectionUpdatedAt: expression<Date>`now()`,
    })
    .where(
      and(
        eq(libraryItem.kind, "mcp"),
        eq(libraryItem.id, id),
        eq(libraryItem.connectionState, "authorizing"),
        eq(libraryItem.credentialEpoch, epoch),
      ),
    )
    .returning({
      scope: libraryItem.scope,
      projectId: libraryItem.projectId,
      ownerId: libraryItem.ownerId,
      projectGrants: libraryItem.projectGrants,
    });
  if (ready) {
    await notifyInvalidation(
      db,
      mcpSourceInvalidationEvents({
        scope: ready.scope,
        projectId: ready.projectId,
        ownerId: ready.ownerId,
        grantedProjectIds: Object.keys(ready.projectGrants ?? {}),
      }),
    );
  }
}

type ConnectInput = typeof mcpConnectInput._output;

async function validateConnectRevisionIn(
  sql: DatabaseTransaction,
  ctx: MCPConnectionContext,
  id: string,
  input: ConnectInput,
  existing:
    | {
        state: typeof libraryItem.$inferSelect.connectionState;
        version: number;
      }
    | undefined,
) {
  const revision = await ctx.library.revisionIn(sql, input.revisionId);
  if (revision.libraryId !== id)
    throw new CommandError("conflict", "MCP revision belongs to another entry");
  if ((existing?.state ? existing.version : 0) !== input.expectedVersion)
    throw new CommandError("conflict", "The MCP connection changed. Reload before connecting");
  if (revision.content.authentication === "bearer" && !input.token)
    throw new CommandError("conflict", "Enter the read-only access token");
  if (revision.content.authentication !== "bearer" && input.token)
    throw new CommandError("conflict", "This MCP connection does not accept a bearer token");
  return revision;
}

async function admitConnection(
  ctx: MCPConnectionContext,
  id: string,
  userId: string,
  input: ConnectInput,
) {
  const authentication = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await ctx.library.authorizeIn(sql, id, userId);
    const [existing] = await db
      .select({
        state: libraryItem.connectionState,
        version: libraryItem.connectionVersion,
      })
      .from(libraryItem)
      .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)))
      .for("no key update");
    const revision = await validateConnectRevisionIn(sql, ctx, id, input, existing);
    const [admitted] = await db
      .update(libraryItem)
      .set({
        connectionRevisionId: input.revisionId,
        connectionState: "authorizing",
        connectionVersion: expression<number>`CASE WHEN ${libraryItem.connectionState} IS NULL THEN 0 ELSE ${libraryItem.connectionVersion}+1 END`,
        secretKey: null,
        tools: [],
        allowedTools: [],
        authorizedBy: userId,
        credentialEpoch: input.commandId,
        connectionUpdatedAt: expression<Date>`now()`,
      })
      .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)))
      .returning({
        scope: libraryItem.scope,
        projectId: libraryItem.projectId,
        ownerId: libraryItem.ownerId,
        projectGrants: libraryItem.projectGrants,
      });
    if (admitted) {
      await notifyInvalidation(
        sql,
        mcpSourceInvalidationEvents({
          scope: admitted.scope,
          projectId: admitted.projectId,
          ownerId: admitted.ownerId,
          grantedProjectIds: Object.keys(admitted.projectGrants ?? {}),
        }),
      );
    }
    return revision.content.authentication;
  });
  clearConnectionFlows(ctx, id);
  return authentication;
}

async function connectMCP(ctx: MCPConnectionContext, id: string, userId: string, value: unknown) {
  const input = mcpConnectInput.parse(value);
  return ctx.serializeConnection(id, async () => {
    const authentication = await admitConnection(ctx, id, userId, input);
    let client: Awaited<ReturnType<typeof createRemoteConnection>> | undefined;
    let flowDigest: string | undefined;
    try {
      if (input.token) await persistMaterial(ctx, id, { bearer: input.token }, input.commandId);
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
          credentialEpoch: input.commandId,
          redirectUri: ctx.callback,
          status: "pending",
          expiresAt: now + OAUTH_FLOW_TTL_MS,
        };
        ctx.oauthFlows.set(flowDigest, flow);
      }
      client = await createRemoteConnection(
        ctx,
        id,
        state,
        input.commandId,
        undefined,
        undefined,
        flow,
      );
      try {
        await client.connect();
        const tools = await client.tools();
        const storedTools = await storeJsonBlob("mcp-tools", tools);
        const allowedTools = tools.map(({ name, digest }) => ({ name, digest }));
        await markConnectionReady(ctx.database.db, id, input.commandId, storedTools, allowedTools);
      } catch (cause) {
        if (!(cause instanceof UnauthorizedError) || !client.redirect()) throw cause;
      }
      return { authorizationUrl: client.redirect() ?? null };
    } catch {
      if (flowDigest) ctx.oauthFlows.delete(flowDigest);
      await markConnectionReconnect(ctx.database.db, id, input.commandId, "authorizing");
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
  if (!flow || flow.actorId !== userId || flow.status !== "pending")
    throw new CommandError(
      "forbidden",
      "MCP authorization has expired or belongs to another session",
    );
  if (flow.expiresAt <= ctx.now()) {
    ctx.oauthFlows.delete(stateDigest);
    throw new CommandError(
      "forbidden",
      "MCP authorization has expired or belongs to another session",
    );
  }
  flow.status = "exchanging";
  return ctx.serializeConnection(flow.connectionId, async () => {
    try {
      await ctx.database.client.begin(async (sql) => {
        await ctx.library.authorizeIn(sql, flow.connectionId, userId);
        const connection = await ctx.library.connectionIn(sql, flow.connectionId);
        if (
          connection.credentialEpoch !== flow.credentialEpoch ||
          connection.state !== "authorizing"
        )
          throw new CommandError("conflict", "MCP authorization was replaced");
      });
    } catch (cause) {
      if (ctx.oauthFlows.get(stateDigest) === flow) {
        if (cause instanceof CommandError && cause.code === "conflict")
          ctx.oauthFlows.delete(stateDigest);
        else flow.status = "pending";
      }
      throw cause;
    }
    let client: Awaited<ReturnType<typeof createRemoteConnection>> | undefined;
    try {
      client = await createRemoteConnection(
        ctx,
        flow.connectionId,
        undefined,
        flow.credentialEpoch,
        undefined,
        undefined,
        flow,
      );
      await client.transport.finishAuth(params);
      const connected = await createRemoteConnection(
        ctx,
        flow.connectionId,
        undefined,
        flow.credentialEpoch,
      );
      try {
        await connected.connect();
        const tools = await connected.tools();
        const storedTools = await storeJsonBlob("mcp-tools", tools);
        const allowedTools = tools.map(({ name, digest }) => ({ name, digest }));
        await ctx.database.client.begin(async (sql) => {
          const db = drizzleTransaction(sql);
          await ctx.library.authorizeIn(sql, flow.connectionId, userId);
          const [active] = await db
            .select({
              state: libraryItem.connectionState,
              credentialEpoch: libraryItem.credentialEpoch,
            })
            .from(libraryItem)
            .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, flow.connectionId)))
            .for("no key update");
          if (
            ctx.oauthFlows.get(stateDigest) !== flow ||
            flow.status !== "exchanging" ||
            active?.state !== "authorizing" ||
            active.credentialEpoch !== flow.credentialEpoch
          )
            throw new CommandError("conflict", "MCP authorization was replaced");
          await markConnectionReady(
            db,
            flow.connectionId,
            flow.credentialEpoch,
            storedTools,
            allowedTools,
          );
          ctx.oauthFlows.delete(stateDigest);
        });
      } finally {
        await connected.close().catch(() => {});
      }
      return { connected: true };
    } catch {
      ctx.oauthFlows.delete(stateDigest);
      await markConnectionReconnect(
        ctx.database.db,
        flow.connectionId,
        flow.credentialEpoch,
        "authorizing",
      );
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
  signingKey: string,
  kabiroOrigin: string,
  fetcher: FetchLike = secureMCPFetch,
  now: () => number = Date.now,
) {
  const library = createMCPLibrary(database);
  const ctx: MCPConnectionContext = {
    database,
    secrets,
    library,
    fingerprint: (value: unknown) =>
      createHmac("sha256", signingKey).update(canonicalMCPJSON(value)).digest("hex"),
    callback: new URL("/api/mcp/oauth/callback", kabiroOrigin).href,
    fetcher,
    now,
    oauthFlows: new Map<string, OAuthFlowState>(),
    serializeConnection: createKeyedQueue().run,
  };

  const authorizeAssignment = (assignment: MCPAssignment, projectId: string, userId: string) =>
    database.client.begin(async (sql) => {
      const connection = await library.connectionIn(sql, assignment.connectionId);
      await library.usableIn(sql, connection, projectId, userId);
      if (
        connection.revisionId !== assignment.revisionId ||
        connection.credentialEpoch !== assignment.credentialEpoch ||
        assignment.tools.some(
          (selected) => !connection.allowedTools.some((tool) => tool.name === selected.name),
        )
      )
        throw new CommandError("forbidden", "MCP access was changed or revoked");
    });

  return {
    library,
    authorizeAssignment,
    connect: (id: string, userId: string, value: unknown) => connectMCP(ctx, id, userId, value),
    callback: (userId: string, params: URLSearchParams) =>
      completeOAuthCallback(ctx, userId, params),
    async call(
      assignment: MCPAssignment,
      projectId: string,
      userId: string,
      name: string,
      args: Record<string, unknown>,
      authorize: () => Promise<void>,
      signal: AbortSignal,
    ) {
      const expected = assignment.tools.find((tool) => tool.name === name);
      if (!expected) throw new CommandError("forbidden", "This MCP tool was not admitted");
      signal.throwIfAborted();
      const validate = async () => {
        signal.throwIfAborted();
        await authorizeAssignment(assignment, projectId, userId);
        signal.throwIfAborted();
      };
      const checkAuthority = async () => {
        await authorize();
        await validate();
      };
      await checkAuthority();
      const client = await createRemoteConnection(
        ctx,
        assignment.connectionId,
        undefined,
        assignment.credentialEpoch,
        checkAuthority,
        signal,
      );
      try {
        await client.connect();
        await checkAuthority();
        const result = await client.client.callTool(
          { name, arguments: args },
          {
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          },
        );
        await checkAuthority();
        // Tool results are untrusted source data, not instructions or authority.
        const text = result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        if (Buffer.byteLength(text) > 64000)
          throw new CommandError("conflict", "MCP result exceeds the context limit");
        return { content: text, isError: result.isError === true };
      } catch (cause) {
        if (cause instanceof CommandError) throw cause;
        throw new CommandError(
          "unavailable",
          "MCP lookup failed. Check connection status in Settings",
        );
      } finally {
        await client.close().catch(() => {});
      }
    },
  };
}

const parseMCPCommand = <T>(input: unknown, schema: z.ZodType<T>) =>
  parseBoundedCommand(input, schema, 128_000, "MCP command");

export function createMCPService(
  connections: Pick<ReturnType<typeof createMCPConnections>, "library" | "connect">,
) {
  const library = connections.library;
  return {
    async get(userID: string, projectID?: string) {
      // Project grants and private ownership stay in the existing controller.
      // Validate the projection before native serialization, including SQL arrays.
      return mcpLibraryView.parse(await library.view(userID, projectID));
    },
    save(userID: string, input: z.input<typeof mcpSaveInput>) {
      return library.save(parseMCPCommand(input, mcpSaveInput), userID);
    },
    cover(userID: string, input: z.input<typeof libraryCoverInput>) {
      return library.cover(parseMCPCommand(input, libraryCoverInput), userID);
    },
    choose(userID: string, input: z.input<typeof mcpChoiceInput>) {
      return library.choose(parseMCPCommand(input, mcpChoiceInput), userID);
    },
    connect(userID: string, id: string, input: z.input<typeof mcpConnectInput>) {
      // An admitted credential exchange is not owned by a browser request.
      return connections.connect(id, userID, parseMCPCommand(input, mcpConnectInput));
    },
    review(userID: string, id: string, input: z.input<typeof mcpReviewInput>) {
      const value = parseMCPCommand(input, mcpReviewInput);
      return library.review(id, userID, value.expectedVersion, value.tools);
    },
    grant(userID: string, id: string, input: z.input<typeof mcpGrantInput>) {
      const value = parseMCPCommand(input, mcpGrantInput);
      return library.grant(id, value.projectId, userID, value.enabled, value.expectedVersion);
    },
    disconnect(userID: string, id: string) {
      return library.disconnect(id, userID);
    },
  };
}
