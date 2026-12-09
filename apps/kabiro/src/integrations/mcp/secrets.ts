import type {
  FetchLike,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { and, eq, sql as expression, gt, inArray, isNotNull, ne, type SQL } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { libraryItem, operation } from "#db/schema";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { storeJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import type { createMCPLibrary } from "./library-service";

const mcpSecret = z
  .object({
    connectionId: z.uuid(),
    commandId: z.uuid(),
    digest: z.string(),
    material: z.record(z.string(), z.unknown()),
  })
  .strict();

export type MCPSecret = z.infer<typeof mcpSecret>;

export type MCPSecrets = {
  configured: boolean;
  read(key: string): Promise<MCPSecret | undefined>;
  create(key: string, value: MCPSecret): Promise<void>;
};

export function createMCPSecrets(options?: OpenBaoOptions): MCPSecrets {
  return createTypedOpenBaoStore(
    mcpSecret,
    (key) => {
      if (!/^mcp\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
        throw new Error("Invalid MCP credential identity");
      return key;
    },
    options,
  );
}

const secretWritePayload = z.object({
  baseKey: z.string().nullable(),
  credentialEpoch: z.string(),
  secretKey: z.string(),
  digest: z.string(),
  refreshId: z.string().nullable().optional(),
});

export const connectPayload = z.object({
  commandId: z.string(),
  revisionId: z.string(),
  fingerprint: z.string(),
});

export const connectResult = z.object({
  authorizationUrl: z.string().nullable(),
});

export const oauthFlowPayload = z.object({
  credentialEpoch: z.string(),
  stateDigest: z.string(),
});

export type MCPDatabase = ReturnType<typeof createDatabase>;
type MCPQueryDB = MCPDatabase["db"];

export type Material = {
  bearer?: string;
  clients?: Record<string, StoredOAuthClientInformation>;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
};

type SecretWrite = {
  id: string;
  connectionId: string;
  baseKey: string | null;
  credentialEpoch: string;
  secretKey: string;
  digest: string;
  state: string;
  refreshId: string | null;
};

export type MCPConnectionContext = {
  database: MCPDatabase;
  secrets: MCPSecrets;
  library: ReturnType<typeof createMCPLibrary>;
  fingerprint: (value: unknown) => string;
  callback: string;
  fetcher: FetchLike;
};

export async function advisoryLock(db: MCPQueryDB, key: string) {
  await db.execute(expression`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export function assertConnectionActive(
  connection: { credentialEpoch: string | null; state: string },
  expectedEpoch: string,
  message = "MCP authorization was replaced or disconnected",
) {
  if (connection.credentialEpoch !== expectedEpoch || connection.state === "revoked")
    throw new CommandError("forbidden", message);
}

export async function markConnectionReconnect(
  db: MCPQueryDB,
  id: string,
  epoch: string,
  onlyState?: "authorizing",
) {
  await db
    .update(libraryItem)
    .set({ connectionState: "reconnect" })
    .where(
      and(
        eq(libraryItem.kind, "mcp"),
        eq(libraryItem.id, id),
        eq(libraryItem.credentialEpoch, epoch),
        onlyState
          ? eq(libraryItem.connectionState, onlyState)
          : and(isNotNull(libraryItem.connectionState), ne(libraryItem.connectionState, "revoked")),
      ),
    );
}

export async function markConnectionReview(
  db: MCPQueryDB,
  id: string,
  epoch: string,
  tools: typeof libraryItem.$inferInsert.tools,
  currentState: "authorizing" | "ready",
  options?: { clearAllowed?: boolean; touchUpdatedAt?: boolean },
) {
  const storedTools = await storeJsonBlob("mcp-tools", tools);
  await db
    .update(libraryItem)
    .set({
      connectionState: "review",
      tools: storedTools,
      ...(options?.clearAllowed ? { allowedTools: [] } : {}),
      connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
      ...(options?.touchUpdatedAt ? { connectionUpdatedAt: expression<Date>`now()` } : {}),
    })
    .where(
      and(
        eq(libraryItem.kind, "mcp"),
        eq(libraryItem.id, id),
        eq(libraryItem.connectionState, currentState),
        eq(libraryItem.credentialEpoch, epoch),
      ),
    );
}

export async function completeOperation(
  db: MCPQueryDB,
  where: SQL | undefined,
  state: string,
  options?: {
    clearActiveKey?: boolean;
    error?: string;
    result?: Record<string, unknown>;
  },
) {
  return db
    .update(operation)
    .set({
      state,
      ...(options?.clearActiveKey ? { activeKey: null } : {}),
      ...(options?.error !== undefined ? { error: options.error } : {}),
      ...(options?.result !== undefined ? { result: options.result } : {}),
      updatedAt: expression<Date>`now()`,
      completedAt: expression<Date>`now()`,
    })
    .where(where)
    .returning({ id: operation.id });
}

export async function finishConnectionOperations(
  db: MCPQueryDB,
  connectionId: string,
  kind: string,
  fromStates: string[],
  toState: string,
  clearActiveKey: boolean,
) {
  await completeOperation(
    db,
    and(
      eq(operation.kind, kind),
      eq(operation.scopeType, "connection"),
      eq(operation.scopeId, connectionId),
      fromStates.length === 1
        ? eq(operation.state, fromStates[0] as string)
        : inArray(operation.state, fromStates),
    ),
    toState,
    { clearActiveKey },
  );
}

export async function readMaterial(
  ctx: MCPConnectionContext,
  id: string,
  epoch?: string,
): Promise<Material> {
  const connection = await ctx.database.client.begin((sql) => ctx.library.connectionIn(sql, id));
  if (epoch && connection.credentialEpoch !== epoch)
    throw new CommandError("conflict", "MCP authorization was replaced");
  if (connection.state === "revoked")
    throw new CommandError("forbidden", "MCP connection was disconnected");
  if (!connection.secretKey) return {};
  const stored = await ctx.secrets.read(connection.secretKey);
  if (!stored || stored.connectionId !== id || ctx.fingerprint(stored.material) !== stored.digest)
    throw new CommandError("unavailable", "The MCP credential is unavailable");
  return stored.material as Material;
}

async function settleSecretWrite(ctx: MCPConnectionContext, write: SecretWrite) {
  const stored = await ctx.secrets.read(write.secretKey);
  if (!stored) return false;
  if (
    stored.connectionId !== write.connectionId ||
    stored.commandId !== write.id ||
    stored.digest !== write.digest ||
    ctx.fingerprint(stored.material) !== write.digest
  )
    throw new CommandError("unavailable", "MCP secret does not match its durable write intent");
  const committed = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await advisoryLock(db, `mcp-secret:${write.connectionId}`);
    const writeWhere = and(eq(operation.id, write.id), eq(operation.kind, "mcp.secret_write"));
    const [current] = await db
      .select({ state: operation.state })
      .from(operation)
      .where(writeWhere)
      .for("update");
    if (current?.state !== "intended") return current?.state === "committed";
    const [actor] = await db
      .select({ id: libraryItem.authorizedBy })
      .from(libraryItem)
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, write.connectionId),
          isNotNull(libraryItem.connectionState),
        ),
      );
    try {
      if (!actor?.id) throw new CommandError("not-found", "MCP connection not found");
      await ctx.library.authorizeIn(sql, write.connectionId, actor.id);
    } catch (cause) {
      if (!(cause instanceof CommandError) || !["forbidden", "not-found"].includes(cause.code))
        throw cause;
      await completeOperation(db, writeWhere, "superseded", { clearActiveKey: true });
      return false;
    }
    const updated = await db
      .update(libraryItem)
      .set({ secretKey: write.secretKey, connectionUpdatedAt: expression<Date>`now()` })
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, write.connectionId),
          expression<boolean>`${libraryItem.secretKey} IS NOT DISTINCT FROM ${write.baseKey}`,
          eq(libraryItem.credentialEpoch, write.credentialEpoch),
          isNotNull(libraryItem.connectionState),
          ne(libraryItem.connectionState, "revoked"),
        ),
      )
      .returning({ id: libraryItem.id });
    await completeOperation(db, writeWhere, updated.length ? "committed" : "superseded", {
      clearActiveKey: true,
    });
    if (updated.length && write.refreshId) {
      const renewed = await completeOperation(
        db,
        and(
          eq(operation.id, write.refreshId),
          eq(operation.kind, "mcp.token_refresh"),
          eq(operation.scopeType, "connection"),
          eq(operation.scopeId, write.connectionId),
          expression<boolean>`${operation.payload}->>'credentialEpoch' = ${write.credentialEpoch}`,
        ),
        "committed",
        { clearActiveKey: true },
      );
      if (renewed.length)
        await db
          .update(libraryItem)
          .set({ connectionState: "ready" })
          .where(
            and(
              eq(libraryItem.kind, "mcp"),
              eq(libraryItem.id, write.connectionId),
              eq(libraryItem.credentialEpoch, write.credentialEpoch),
              eq(libraryItem.connectionState, "reconnect"),
              gt(expression<number>`jsonb_array_length(${libraryItem.allowedTools})`, 0),
            ),
          );
    }
    return updated.length > 0;
  });
  if (!committed)
    throw new CommandError("conflict", "MCP credentials changed or were disconnected");
  return true;
}

export async function persistMaterial(
  ctx: MCPConnectionContext,
  id: string,
  value: Material,
  epoch: string,
  refreshId?: string,
) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 131072)
    throw new CommandError("conflict", "MCP authorization metadata exceeds its storage limit");
  const snapshot = JSON.parse(encoded) as Material;
  const digest = ctx.fingerprint(snapshot);
  const write = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await advisoryLock(db, `mcp-secret:${id}`);
    const connection = await ctx.library.connectionIn(sql, id);
    assertConnectionActive(connection, epoch, "MCP connection was disconnected or replaced");
    const [pending] = await db
      .select({ id: operation.id })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "mcp.secret_write"),
          eq(operation.scopeType, "connection"),
          eq(operation.scopeId, id),
          eq(operation.state, "intended"),
        ),
      );
    if (pending) throw new CommandError("conflict", "An MCP credential write needs recovery");
    const writeId = crypto.randomUUID();
    const secretKey = `mcp/${id}/${writeId}`;
    await db.insert(operation).values({
      id: writeId,
      kind: "mcp.secret_write",
      scopeType: "connection",
      scopeId: id,
      idempotencyKey: `mcp.secret_write:${secretKey}`,
      activeKey: `mcp.secret_write:${id}`,
      state: "intended",
      payload: {
        baseKey: connection.secretKey,
        credentialEpoch: epoch,
        secretKey,
        digest,
        refreshId: refreshId ?? null,
      },
      createdBy: connection.authorizedBy,
    });
    return {
      id: writeId,
      connectionId: id,
      baseKey: connection.secretKey,
      credentialEpoch: epoch,
      secretKey,
      digest,
      state: "intended",
      refreshId: refreshId ?? null,
    };
  });
  await ctx.secrets.create(write.secretKey, {
    commandId: write.id,
    connectionId: id,
    digest,
    material: snapshot,
  });
  await settleSecretWrite(ctx, write);
}

export async function recoverSecretWrites(ctx: MCPConnectionContext) {
  const rows = await ctx.database.db
    .select({
      id: operation.id,
      connectionId: operation.scopeId,
      payload: operation.payload,
      state: operation.state,
    })
    .from(operation)
    .where(and(eq(operation.kind, "mcp.secret_write"), eq(operation.state, "intended")));
  for (const row of rows) {
    const parsed = secretWritePayload.parse(row.payload);
    const write: SecretWrite = {
      id: row.id,
      connectionId: row.connectionId,
      baseKey: parsed.baseKey,
      credentialEpoch: parsed.credentialEpoch,
      secretKey: parsed.secretKey,
      digest: parsed.digest,
      state: row.state,
      refreshId: parsed.refreshId ?? null,
    };
    try {
      await settleSecretWrite(ctx, write);
    } catch (cause) {
      if (
        !(cause instanceof CommandError) ||
        !["conflict", "forbidden", "not-found"].includes(cause.code)
      )
        throw cause;
    }
  }
  // Never replay an authorization-code exchange or rotating refresh after a
  // crash. A new explicit Connect creates a new authorization intent.
}
