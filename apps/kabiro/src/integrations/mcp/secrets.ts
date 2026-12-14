import type {
  FetchLike,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { and, eq, sql as expression, gt, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { libraryItemWhere, updateMCPItemIn } from "#db/library-item";
import { libraryItem } from "#db/schema";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { CommandError } from "../../shared/command-error";
import { mcpInvalidationReturning, notifyMCPItemInvalidation } from "./controller-library";
import type { createMCPLibrary } from "./library-service";

const mcpSecret = z.strictObject({
  connectionId: z.uuid(),
  commandId: z.uuid(),
  digest: z.string().optional(),
  material: z.record(z.string(), z.unknown()),
});

export type MCPSecret = z.infer<typeof mcpSecret>;
export type MCPSecrets = {
  configured: boolean;
  read(key: string): Promise<MCPSecret | undefined>;
  create(key: string, value: MCPSecret): Promise<void>;
};
export const createMCPSecrets = (options?: OpenBaoOptions): MCPSecrets =>
  createTypedOpenBaoStore(mcpSecret, undefined, options);

export type MCPDatabase = ReturnType<typeof createDatabase>;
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
  redirectUri: string;
  verifier?: string;
  status: "pending" | "exchanging";
  expiresAt: number;
};
export type MCPConnectionContext = {
  database: MCPDatabase;
  secrets: MCPSecrets;
  library: ReturnType<typeof createMCPLibrary>;
  callback: string;
  fetcher: FetchLike;
  now: () => number;
  oauthFlows: Map<string, OAuthFlowState>;
  serializeConnection: <T>(connectionId: string, fn: () => Promise<T>) => Promise<T>;
};

export function assertConnectionActive(
  connection: { state: string },
  message = "MCP authorization was replaced or disconnected",
) {
  if (connection.state === "revoked") throw new CommandError("forbidden", message);
}

export const markConnectionReconnect = (
  db: MCPDatabase["db"],
  id: string,
  onlyState?: "authorizing",
) =>
  updateMCPItemIn(
    db,
    id,
    { connectionState: "reconnect" },
    onlyState
      ? eq(libraryItem.connectionState, onlyState)
      : and(isNotNull(libraryItem.connectionState), ne(libraryItem.connectionState, "revoked")),
  );

export async function readMaterial(
  ctx: MCPConnectionContext,
  id: string,
  secretKey: string | null,
): Promise<Material> {
  if (!secretKey) return {};
  const stored = await ctx.secrets.read(secretKey);
  if (!stored || stored.connectionId !== id)
    throw new CommandError("unavailable", "The MCP credential is unavailable");
  return stored.material as Material;
}

export async function persistMaterial(
  ctx: MCPConnectionContext,
  id: string,
  value: Material,
  tokenRefresh = false,
) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 131072)
    throw new CommandError("conflict", "MCP authorization metadata exceeds its storage limit");
  const connection = await ctx.database.client.begin((sql) => ctx.library.connectionIn(sql, id));
  assertConnectionActive(connection, "MCP connection was disconnected or replaced");
  const writeId = crypto.randomUUID();
  const secretKey = `mcp/${id}/${writeId}`;
  await ctx.secrets.create(secretKey, {
    commandId: writeId,
    connectionId: id,
    material: JSON.parse(encoded) as Material,
  });
  const committed = await ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [updated] = await db
      .update(libraryItem)
      .set({ secretKey, connectionUpdatedAt: expression<Date>`now()` })
      .where(
        and(
          libraryItemWhere("mcp", id),
          isNotNull(libraryItem.connectionState),
          ne(libraryItem.connectionState, "revoked"),
        ),
      )
      .returning({ id: libraryItem.id, ...mcpInvalidationReturning });
    if (updated && tokenRefresh) {
      await db
        .update(libraryItem)
        .set({ connectionState: "ready" })
        .where(
          and(
            libraryItemWhere("mcp", id),
            eq(libraryItem.connectionState, "reconnect"),
            gt(expression<number>`jsonb_array_length(${libraryItem.allowedTools})`, 0),
          ),
        );
    }
    await notifyMCPItemInvalidation(sql, updated);
    return Boolean(updated);
  });
  if (!committed)
    throw new CommandError("conflict", "MCP credentials changed or were disconnected");
}
