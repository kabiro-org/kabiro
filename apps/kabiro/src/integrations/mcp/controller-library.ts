import { createHash } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  isAdministratorIn,
  type LibraryItemRow,
  libraryInvalidationReturning,
  libraryItemWhere,
  lockLibraryItemIn,
  notifyMCPItemInvalidationIn,
} from "#db/library-item";
import { libraryItem, type MCPProjectGrantRecord } from "#db/schema";
import {
  canEditLibraryEntry,
  canonicalJSON,
  type LibraryCapabilities,
  type MCPTool,
  mcpRevision,
} from "#domain/skills-and-mcp";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export const canonicalMCPJSON = canonicalJSON;
export const mcpDigest = (value: unknown) =>
  createHash("sha256").update(canonicalJSON(value)).digest("hex");
export const mcpInvalidationReturning = libraryInvalidationReturning;
export const notifyMCPItemInvalidation = notifyMCPItemInvalidationIn;

export type MCPDatabase = ReturnType<typeof createDatabase>;

export type MCPConnection = {
  id: string;
  revisionId: string;
  state: "authorizing" | "ready" | "reconnect" | "revoked";
  version: number;
  secretKey: string | null;
  credentialEpoch: string;
  tools: MCPTool[];
  allowedTools: Array<{ name: string; digest: string }>;
  authorizedBy: string;
  projectGrants: Record<string, MCPProjectGrantRecord>;
};

export const normalizeMCPTools = (raw: unknown): MCPTool[] =>
  Array.isArray(raw) ? (raw as MCPTool[]) : [];

// Thin Stage-2 compatibility export for unowned test/fixtures/monitoring.ts.
export const decodeMCPTools = async (raw: unknown): Promise<MCPTool[]> => normalizeMCPTools(raw);

export async function lockMCPKeyIn(sql: DatabaseTransaction, key: string) {
  await lockLibraryItemIn(sql, "mcp", key.slice(key.lastIndexOf(":") + 1), "no key update");
}

export async function capabilitiesIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
): Promise<LibraryCapabilities> {
  const { systemManager } = await requireActiveAccountIn(sql, userId, true);
  return {
    canManageSystem: systemManager,
    canManageProject: projectId
      ? await projectAuthorityIn(sql, userId, projectId, false, true, { systemManager })
      : false,
  };
}

async function entryIn(sql: DatabaseTransaction, id: string): Promise<LibraryItemRow> {
  const [entry] = await drizzleTransaction(sql)
    .select()
    .from(libraryItem)
    .where(libraryItemWhere("mcp", id));
  if (!entry) throw new CommandError("not-found", "MCP library entry not found");
  return entry;
}

export async function authorizeIn(sql: DatabaseTransaction, id: string, userId: string) {
  const entry = await entryIn(sql, id);
  const access = await capabilitiesIn(sql, userId, entry.projectId ?? undefined);
  if (!canEditLibraryEntry(entry, userId, access))
    throw new CommandError("forbidden", "You cannot manage this MCP connection");
  return entry;
}

export async function connectionIn(sql: DatabaseTransaction, id: string): Promise<MCPConnection> {
  const [conn] = await drizzleTransaction(sql)
    .select({
      id: libraryItem.id,
      revisionId: libraryItem.connectionRevisionId,
      state: libraryItem.connectionState,
      version: libraryItem.connectionVersion,
      secretKey: libraryItem.secretKey,
      credentialEpoch: libraryItem.credentialEpoch,
      tools: libraryItem.tools,
      allowedTools: libraryItem.allowedTools,
      authorizedBy: libraryItem.authorizedBy,
      projectGrants: libraryItem.projectGrants,
    })
    .from(libraryItem)
    .where(and(libraryItemWhere("mcp", id), isNotNull(libraryItem.connectionState)))
    .for("share");
  if (!conn?.state || !conn.revisionId || !conn.authorizedBy)
    throw new CommandError("not-found", "MCP connection not found");
  return {
    ...conn,
    revisionId: conn.revisionId,
    state: conn.state,
    credentialEpoch: conn.credentialEpoch ?? "",
    authorizedBy: conn.authorizedBy,
    tools: normalizeMCPTools(conn.tools),
    allowedTools: Array.isArray(conn.allowedTools)
      ? (conn.allowedTools as MCPConnection["allowedTools"])
      : [],
    projectGrants: (conn.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>,
  };
}

export const parseCurrentMCPRevision = (
  entry: Pick<
    LibraryItemRow,
    "currentRevisionId" | "latestRevision" | "currentContent" | "currentContentDigest"
  >,
) =>
  entry.currentRevisionId && entry.currentContent && entry.currentContentDigest
    ? mcpRevision.parse({
        id: entry.currentRevisionId,
        revision: entry.latestRevision,
        content: entry.currentContent,
        digest: entry.currentContentDigest,
      })
    : null;

export async function revisionIn(sql: DatabaseTransaction, id: string) {
  const [item] = await drizzleTransaction(sql)
    .select({
      id: libraryItem.id,
      currentRevisionId: libraryItem.currentRevisionId,
      latestRevision: libraryItem.latestRevision,
      currentContent: libraryItem.currentContent,
      currentContentDigest: libraryItem.currentContentDigest,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.currentRevisionId, id)))
    .limit(1);
  const match = item ? parseCurrentMCPRevision(item) : null;
  if (!item || !match) throw new CommandError("not-found", "MCP revision not found");
  return { ...match, libraryId: item.id };
}

export async function usableIn(
  sql: DatabaseTransaction,
  connection: MCPConnection,
  projectId: string,
  userId: string,
) {
  await projectAuthorityIn(sql, userId, projectId);
  await requireActiveAccountIn(sql, connection.authorizedBy);
  const entry = await entryIn(sql, connection.id);
  if (entry.scope === "personal") {
    if (entry.ownerId !== userId)
      throw new CommandError("forbidden", "Personal MCP access is private");
  } else if (entry.scope === "project") {
    if (entry.projectId !== projectId)
      throw new CommandError("forbidden", "MCP connection belongs to another Project");
    await projectAuthorityIn(sql, connection.authorizedBy, projectId, true);
  } else {
    const manager = await isAdministratorIn(sql, connection.authorizedBy);
    if (!manager || !connection.projectGrants[projectId])
      throw new CommandError(
        "forbidden",
        "This MCP connection has not been granted to the Project",
      );
  }
  if (connection.state !== "ready")
    throw new CommandError("conflict", "Reconnect or review the MCP connection before using it");
}
