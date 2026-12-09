import { createHmac, randomBytes } from "node:crypto";
import { type FetchLike, UnauthorizedError } from "@modelcontextprotocol/client";
import { and, eq, sql as expression, gt } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { libraryItem, operation } from "#db/schema";
import {
  libraryCoverInput,
  type MCPAssignment,
  mcpChoiceInput,
  mcpConnectInput,
  mcpLibraryView,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { CommandError, parseBoundedCommand } from "../../shared/command-error";
import { mcpGrantInput } from "./commands";
import { canonicalMCPJSON, mcpDigest } from "./controller-library";
import { createMCPLibrary } from "./library-service";
import { createRemoteConnection, secureMCPFetch } from "./oauth-provider";
import {
  advisoryLock,
  completeOperation,
  connectPayload,
  connectResult,
  finishConnectionOperations,
  type MCPConnectionContext,
  type MCPDatabase,
  type MCPSecrets,
  markConnectionReconnect,
  markConnectionReview,
  oauthFlowPayload,
  persistMaterial,
  recoverSecretWrites,
} from "./secrets";

async function failAuthorizingConnection(
  ctx: MCPConnectionContext,
  operationId: string,
  connectionId: string,
  epoch: string,
  operationError: string,
  userMessage: string,
  clearActiveKey = false,
): Promise<never> {
  await completeOperation(ctx.database.db, eq(operation.id, operationId), "failed", {
    ...(clearActiveKey ? { clearActiveKey: true } : {}),
    error: operationError,
  });
  await markConnectionReconnect(ctx.database.db, connectionId, epoch, "authorizing");
  throw new CommandError("unavailable", userMessage);
}

type ConnectInput = typeof mcpConnectInput._output;
type TransactionDB = ReturnType<typeof drizzleTransaction>;

async function findConnectReplayIn(
  sql: DatabaseTransaction,
  db: TransactionDB,
  ctx: MCPConnectionContext,
  id: string,
  userId: string,
  input: ConnectInput,
  commandFingerprint: string,
) {
  const [previous] = await db
    .select({
      id: operation.id,
      connectionId: operation.scopeId,
      createdBy: operation.createdBy,
      state: operation.state,
      payload: operation.payload,
      result: operation.result,
    })
    .from(operation)
    .where(eq(operation.idempotencyKey, `mcp.connect:${input.commandId}`));
  if (!previous) return null;
  const previousPayload = connectPayload.parse(previous.payload);
  if (
    previous.connectionId !== id ||
    previousPayload.revisionId !== input.revisionId ||
    previous.createdBy !== userId ||
    previousPayload.fingerprint !== commandFingerprint
  )
    throw new CommandError("conflict", "MCP command identity was reused");
  if (previous.state !== "completed")
    throw new CommandError(
      "conflict",
      "This connection attempt is incomplete. Start a new explicit connection",
    );
  const current = await ctx.library.connectionIn(sql, id);
  if (
    current.credentialEpoch !== input.commandId ||
    ["reconnect", "revoked"].includes(current.state)
  )
    throw new CommandError(
      "conflict",
      "This authorization was replaced or failed. Start a new explicit connection",
    );
  const previousResult = previous.result ? connectResult.parse(previous.result) : null;
  return {
    replay: true as const,
    operationId: previous.id,
    authorizationUrl:
      current.state === "authorizing" ? (previousResult?.authorizationUrl ?? null) : null,
    authentication: null,
  };
}

async function validateConnectRevisionIn(
  sql: DatabaseTransaction,
  db: TransactionDB,
  ctx: MCPConnectionContext,
  id: string,
  input: ConnectInput,
) {
  const revision = await ctx.library.revisionIn(sql, input.revisionId);
  if (revision.libraryId !== id)
    throw new CommandError("conflict", "MCP revision belongs to another entry");
  const [existing] = await db
    .select({
      state: libraryItem.connectionState,
      version: libraryItem.connectionVersion,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)));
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
  commandFingerprint: string,
) {
  return ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await ctx.library.authorizeIn(sql, id, userId);
    await advisoryLock(db, `mcp-connect:${id}`);
    const replay = await findConnectReplayIn(sql, db, ctx, id, userId, input, commandFingerprint);
    if (replay) return replay;
    const revision = await validateConnectRevisionIn(sql, db, ctx, id, input);
    await db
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
      .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)));
    await finishConnectionOperations(db, id, "mcp.secret_write", ["intended"], "superseded", true);
    await finishConnectionOperations(
      db,
      id,
      "mcp.oauth_flow",
      ["pending", "exchanging"],
      "failed",
      false,
    );
    await finishConnectionOperations(db, id, "mcp.connect", ["running"], "uncertain", true);
    await finishConnectionOperations(db, id, "mcp.token_refresh", ["intended"], "uncertain", true);
    const connectOperationId = crypto.randomUUID();
    await db.insert(operation).values({
      id: connectOperationId,
      kind: "mcp.connect",
      scopeType: "connection",
      scopeId: id,
      idempotencyKey: `mcp.connect:${input.commandId}`,
      activeKey: `mcp.connect:${id}`,
      state: "running",
      payload: {
        commandId: input.commandId,
        revisionId: input.revisionId,
        fingerprint: commandFingerprint,
      },
      createdBy: userId,
    });
    return {
      replay: false as const,
      operationId: connectOperationId,
      authorizationUrl: null,
      authentication: revision.content.authentication,
    };
  });
}

async function connectMCP(ctx: MCPConnectionContext, id: string, userId: string, value: unknown) {
  const input = mcpConnectInput.parse(value);
  const commandFingerprint = ctx.fingerprint({ id, userId, input });
  const admission = await admitConnection(ctx, id, userId, input, commandFingerprint);
  if (admission.replay) return { authorizationUrl: admission.authorizationUrl };
  let client: Awaited<ReturnType<typeof createRemoteConnection>> | undefined;
  try {
    if (input.token) await persistMaterial(ctx, id, { bearer: input.token }, input.commandId);
    const state =
      admission.authentication === "oauth" ? randomBytes(32).toString("base64url") : undefined;
    if (state) {
      const stateDigest = mcpDigest(state);
      await ctx.database.db.insert(operation).values({
        id: crypto.randomUUID(),
        kind: "mcp.oauth_flow",
        scopeType: "connection",
        scopeId: id,
        idempotencyKey: `mcp.oauth_flow:${stateDigest}`,
        state: "pending",
        payload: { credentialEpoch: input.commandId, stateDigest },
        createdBy: userId,
        leaseExpiresAt: expression<Date>`now()+interval '10 minutes'`,
      });
    }
    client = await createRemoteConnection(ctx, id, state, input.commandId);
    try {
      await client.connect();
      const tools = await client.tools();
      await markConnectionReview(ctx.database.db, id, input.commandId, tools, "authorizing");
    } catch (cause) {
      if (!(cause instanceof UnauthorizedError) || !client.redirect()) throw cause;
    }
    const authorizationUrl = client.redirect() ?? null;
    await completeOperation(ctx.database.db, eq(operation.id, admission.operationId), "completed", {
      clearActiveKey: true,
      result: { authorizationUrl },
    });
    return { authorizationUrl };
  } catch {
    return await failAuthorizingConnection(
      ctx,
      admission.operationId,
      id,
      input.commandId,
      "Could not connect to the MCP server",
      "Could not connect to the MCP server. Check its endpoint, account access and OAuth callback allowlist",
      true,
    );
  } finally {
    await client?.close().catch(() => {});
  }
}

async function completeOAuthCallback(
  ctx: MCPConnectionContext,
  userId: string,
  params: URLSearchParams,
) {
  const state = params.get("state");
  if (!state || !params.get("code") || params.has("error"))
    throw new CommandError("conflict", "MCP authorization was cancelled or is invalid");
  const flow = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [row] = await db
      .select({
        id: operation.id,
        connectionId: operation.scopeId,
        payload: operation.payload,
      })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "mcp.oauth_flow"),
          eq(operation.idempotencyKey, `mcp.oauth_flow:${mcpDigest(state)}`),
          eq(operation.createdBy, userId),
          eq(operation.state, "pending"),
          gt(operation.leaseExpiresAt, expression<Date>`now()`),
        ),
      )
      .for("update");
    if (!row)
      throw new CommandError(
        "forbidden",
        "MCP authorization has expired or belongs to another session",
      );
    const { credentialEpoch } = oauthFlowPayload.parse(row.payload);
    const flow = { id: row.id, connectionId: row.connectionId, credentialEpoch };
    await ctx.library.authorizeIn(sql, flow.connectionId, userId);
    const connection = await ctx.library.connectionIn(sql, flow.connectionId);
    if (connection.credentialEpoch !== flow.credentialEpoch || connection.state !== "authorizing")
      throw new CommandError("conflict", "MCP authorization was replaced");
    await db
      .update(operation)
      .set({ state: "exchanging", updatedAt: expression<Date>`now()` })
      .where(eq(operation.id, flow.id));
    return flow;
  });
  let client: Awaited<ReturnType<typeof createRemoteConnection>> | undefined;
  try {
    client = await createRemoteConnection(ctx, flow.connectionId, undefined, flow.credentialEpoch);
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
      await ctx.database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await ctx.library.authorizeIn(sql, flow.connectionId, userId);
        const [active] = await db
          .select({ id: operation.id })
          .from(operation)
          .where(
            and(
              eq(operation.id, flow.id),
              eq(operation.kind, "mcp.oauth_flow"),
              eq(operation.state, "exchanging"),
            ),
          )
          .for("update");
        if (!active) throw new CommandError("conflict", "MCP authorization was replaced");
        await markConnectionReview(
          db,
          flow.connectionId,
          flow.credentialEpoch,
          tools,
          "authorizing",
        );
        await completeOperation(db, eq(operation.id, flow.id), "completed");
      });
    } finally {
      await connected.close().catch(() => {});
    }
    return { connected: true };
  } catch {
    return await failAuthorizingConnection(
      ctx,
      flow.id,
      flow.connectionId,
      flow.credentialEpoch,
      "MCP authorization could not be completed",
      "MCP authorization could not be completed. Start a new connection in Settings",
    );
  } finally {
    await client?.close().catch(() => {});
  }
}

export function createMCPConnections(
  database: MCPDatabase,
  secrets: MCPSecrets,
  signingKey: string,
  kabiroOrigin: string,
  fetcher: FetchLike = secureMCPFetch,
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
  };

  const authorizeAssignment = (assignment: MCPAssignment, projectId: string, userId: string) =>
    database.client.begin(async (sql) => {
      const connection = await library.connectionIn(sql, assignment.connectionId);
      await library.usableIn(sql, connection, projectId, userId);
      if (
        connection.revisionId !== assignment.revisionId ||
        connection.credentialEpoch !== assignment.credentialEpoch ||
        assignment.tools.some(
          (selected) =>
            !connection.allowedTools.some(
              (tool) => tool.name === selected.name && tool.digest === selected.digest,
            ),
        )
      )
        throw new CommandError("forbidden", "MCP access was changed or revoked");
    });

  return {
    library,
    authorizeAssignment,
    recover: () => recoverSecretWrites(ctx),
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
        const tools = await client.tools();
        if (!tools.some((tool) => tool.name === name && tool.digest === expected.digest)) {
          await checkAuthority();
          await markConnectionReview(
            database.db,
            assignment.connectionId,
            assignment.credentialEpoch,
            tools,
            "ready",
            { clearAllowed: true, touchUpdatedAt: true },
          );
          throw new CommandError(
            "conflict",
            "The MCP tool changed. Review the connection in Settings",
          );
        }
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
