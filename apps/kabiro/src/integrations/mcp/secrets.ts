import type {
  FetchLike,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { and, eq, sql as expression, gt, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { libraryItem } from "#db/schema";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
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

export type MCPDatabase = ReturnType<typeof createDatabase>;
type MCPQueryDB = MCPDatabase["db"];

export type Material = {
  bearer?: string;
  clients?: Record<string, StoredOAuthClientInformation>;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
};

export type OAuthFlowState = {
  stateDigest: string;
  connectionId: string;
  actorId: string;
  credentialEpoch: string;
  redirectUri: string;
  verifier?: string;
  status: "pending" | "exchanging";
  expiresAt: number;
};

export type MCPConnectionContext = {
  database: MCPDatabase;
  secrets: MCPSecrets;
  library: ReturnType<typeof createMCPLibrary>;
  fingerprint: (value: unknown) => string;
  callback: string;
  fetcher: FetchLike;
  now: () => number;
  oauthFlows: Map<string, OAuthFlowState>;
  serializeConnection: <T>(connectionId: string, fn: () => Promise<T>) => Promise<T>;
};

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
  const [reconnecting] = await db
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
    )
    .returning({
      scope: libraryItem.scope,
      projectId: libraryItem.projectId,
      ownerId: libraryItem.ownerId,
      projectGrants: libraryItem.projectGrants,
    });
  if (reconnecting) {
    await notifyInvalidation(
      db,
      mcpSourceInvalidationEvents({
        scope: reconnecting.scope,
        projectId: reconnecting.projectId,
        ownerId: reconnecting.ownerId,
        grantedProjectIds: Object.keys(reconnecting.projectGrants ?? {}),
      }),
    );
  }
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

export async function persistMaterial(
  ctx: MCPConnectionContext,
  id: string,
  value: Material,
  epoch: string,
  tokenRefresh = false,
) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 131072)
    throw new CommandError("conflict", "MCP authorization metadata exceeds its storage limit");
  const snapshot = JSON.parse(encoded) as Material;
  const digest = ctx.fingerprint(snapshot);
  const connection = await ctx.database.client.begin((sql) => ctx.library.connectionIn(sql, id));
  assertConnectionActive(connection, epoch, "MCP connection was disconnected or replaced");
  const writeId = crypto.randomUUID();
  const secretKey = `mcp/${id}/${writeId}`;
  await ctx.secrets.create(secretKey, {
    commandId: writeId,
    connectionId: id,
    digest,
    material: snapshot,
  });
  const committed = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [actor] = await db
      .select({ id: libraryItem.authorizedBy })
      .from(libraryItem)
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, id),
          isNotNull(libraryItem.connectionState),
        ),
      )
      .for("no key update");
    try {
      if (!actor?.id) throw new CommandError("not-found", "MCP connection not found");
      await ctx.library.authorizeIn(sql, id, actor.id);
    } catch (cause) {
      if (!(cause instanceof CommandError) || !["forbidden", "not-found"].includes(cause.code))
        throw cause;
      return false;
    }
    const updated = await db
      .update(libraryItem)
      .set({ secretKey, connectionUpdatedAt: expression<Date>`now()` })
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, id),
          expression<boolean>`${libraryItem.secretKey} IS NOT DISTINCT FROM ${connection.secretKey}`,
          eq(libraryItem.credentialEpoch, epoch),
          isNotNull(libraryItem.connectionState),
          ne(libraryItem.connectionState, "revoked"),
        ),
      )
      .returning({
        id: libraryItem.id,
        scope: libraryItem.scope,
        projectId: libraryItem.projectId,
        ownerId: libraryItem.ownerId,
        projectGrants: libraryItem.projectGrants,
      });
    if (updated.length && tokenRefresh) {
      await db
        .update(libraryItem)
        .set({ connectionState: "ready" })
        .where(
          and(
            eq(libraryItem.kind, "mcp"),
            eq(libraryItem.id, id),
            eq(libraryItem.credentialEpoch, epoch),
            eq(libraryItem.connectionState, "reconnect"),
            gt(expression<number>`jsonb_array_length(${libraryItem.allowedTools})`, 0),
          ),
        );
    }
    if (updated[0]) {
      await notifyInvalidation(
        sql,
        mcpSourceInvalidationEvents({
          scope: updated[0].scope,
          projectId: updated[0].projectId,
          ownerId: updated[0].ownerId,
          grantedProjectIds: Object.keys(updated[0].projectGrants ?? {}),
        }),
      );
    }
    return updated.length > 0;
  });
  if (!committed)
    throw new CommandError("conflict", "MCP credentials changed or were disconnected");
}
