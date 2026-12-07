import { and, asc, desc, eq, max, or } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  libraryChoice,
  libraryShareProposal,
  type MCPProjectGrantRecord,
  mcpLibrary,
  mcpRevision as mcpRevisionTable,
} from "#db/schema";
import { defaultLibraryCover, libraryCoverInput } from "#domain/conversation/library-covers";
import {
  mcpDefinition,
  mcpLibraryView,
  mcpRevision,
  mcpSaveInput,
} from "#domain/conversation/mcp-library";
import { CommandError } from "../command-error";
import {
  initializeLibraryCoverIn,
  libraryCoversIn,
  saveLibraryCoverIn,
} from "../library-covers/api";
import {
  authorizeIn,
  canEditIn,
  capabilitiesIn,
  hasScopeManagerAccess,
  lockMCPKeyIn,
  type MCPConnection,
  type MCPDatabase,
  mcpDigest,
  mcpRevisionFields,
  NIL_UUID,
} from "./controller-types";

export async function viewMCPLibraryIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
) {
  const access = await capabilitiesIn(sql, userId, projectId);
  const db = drizzleTransaction(sql);
  const entries = await db
    .select()
    .from(mcpLibrary)
    .where(
      or(
        eq(mcpLibrary.scope, "system"),
        eq(mcpLibrary.ownerId, userId),
        projectId ? eq(mcpLibrary.projectId, projectId) : undefined,
      ),
    )
    .orderBy(asc(mcpLibrary.scope), asc(mcpLibrary.id));
  const result = [];
  const covers = await libraryCoversIn(
    sql,
    "mcp",
    entries.map((entry) => entry.id),
  );
  for (const entry of entries) {
    const editable = await canEditIn(sql, entry, userId);
    const revisions = await db
      .select(mcpRevisionFields)
      .from(mcpRevisionTable)
      .where(eq(mcpRevisionTable.libraryId, entry.id))
      .orderBy(desc(mcpRevisionTable.revision));
    const connection =
      entry.connectionState && entry.connectionRevisionId && entry.credentialEpoch
        ? {
            id: entry.id,
            revisionId: entry.connectionRevisionId,
            state: entry.connectionState,
            version: entry.connectionVersion,
            credentialEpoch: entry.credentialEpoch,
            tools: entry.tools,
            allowedTools: entry.allowedTools,
            projectGrants: entry.projectGrants,
          }
        : null;
    const rawGrants = (connection?.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>;
    const grants = Object.entries(rawGrants)
      .filter(
        ([grantProjectId, grant]) =>
          grant.credentialEpoch === (connection?.credentialEpoch ?? NIL_UUID) &&
          (editable || (projectId !== undefined && grantProjectId === projectId)),
      )
      .map(([grantProjectId]) => grantProjectId)
      .sort();
    const visible =
      editable ||
      entry.projectId === projectId ||
      (projectId !== undefined && grants.includes(projectId));
    result.push({
      id: entry.id,
      scope: entry.scope,
      ownerId: entry.ownerId,
      projectId: entry.projectId,
      cover: covers.get(entry.id) ?? null,
      editable,
      revisions: revisions.map((revision) => mcpRevision.parse(revision)),
      connection:
        connection && visible
          ? {
              ...connection,
              allowedTools: (connection.allowedTools as MCPConnection["allowedTools"]).map(
                (tool) => tool.name,
              ),
              projectGrants: grants,
              editable,
            }
          : null,
    });
  }
  const choices = await db
    .select({
      libraryId: libraryChoice.libraryId,
      revisionId: libraryChoice.revisionId,
      scope: libraryChoice.scope,
      role: libraryChoice.role,
      state: libraryChoice.state,
      version: libraryChoice.version,
    })
    .from(libraryChoice)
    .where(
      and(
        eq(libraryChoice.kind, "mcp"),
        or(
          eq(libraryChoice.scope, "system"),
          and(
            eq(libraryChoice.contextId, projectId ?? NIL_UUID),
            or(
              eq(libraryChoice.scope, "project"),
              and(eq(libraryChoice.scope, "personal"), eq(libraryChoice.userId, userId)),
            ),
          ),
        ),
      ),
    );
  const proposals = await db
    .select({
      id: libraryShareProposal.id,
      target: libraryShareProposal.target,
      projectId: libraryShareProposal.projectId,
      revision: mcpRevisionFields,
    })
    .from(libraryShareProposal)
    .innerJoin(mcpRevisionTable, eq(mcpRevisionTable.id, libraryShareProposal.revisionId))
    .where(
      and(
        eq(libraryShareProposal.kind, "mcp"),
        eq(libraryShareProposal.state, "proposed"),
        or(
          eq(libraryShareProposal.proposedBy, userId),
          access.canManageSystem ? eq(libraryShareProposal.target, "system") : undefined,
          projectId && access.canManageProject
            ? eq(libraryShareProposal.projectId, projectId)
            : undefined,
        ),
      ),
    )
    .orderBy(asc(libraryShareProposal.id));
  return mcpLibraryView.parse({
    ...access,
    entries: result,
    choices: choices.filter((choice) => entries.some((entry) => entry.id === choice.libraryId)),
    proposals,
  });
}

type MCPSaveInput = typeof mcpSaveInput._output;

async function ensureMCPLibraryEntryIn(
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  userId: string,
  input: MCPSaveInput,
) {
  const [old] = await db.select().from(mcpLibrary).where(eq(mcpLibrary.id, input.libraryId));
  if (old) {
    await authorizeIn(sql, old.id, userId);
    const expectedProjectId = input.scope === "project" ? input.projectId : null;
    if (old.scope !== input.scope || old.projectId !== expectedProjectId)
      throw new CommandError(
        "conflict",
        "MCP ownership cannot change; create a separate shared definition",
      );
    return;
  }
  await db.insert(mcpLibrary).values({
    id: input.libraryId,
    scope: input.scope,
    ownerId: input.scope === "personal" ? userId : null,
    projectId: input.scope === "project" ? (input.projectId ?? null) : null,
  });
  if (input.content.provider === "custom")
    await initializeLibraryCoverIn(
      sql,
      "mcp",
      input.libraryId,
      defaultLibraryCover(input.libraryId),
      userId,
    );
}

export async function saveMCPLibraryEntry(database: MCPDatabase, value: unknown, userId: string) {
  const input = mcpSaveInput.parse(value);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const access = await capabilitiesIn(sql, userId, input.projectId);
    if (!hasScopeManagerAccess(access, input.scope, input.projectId))
      throw new CommandError("forbidden", "Manager access is required for shared MCP entries");
    await lockMCPKeyIn(sql, `mcp-entry:${input.libraryId}`);
    await ensureMCPLibraryEntryIn(sql, db, userId, input);
    const content = mcpDefinition.parse(input.content);
    const digest = mcpDigest(content);
    const [replay] = await db
      .select({ digest: mcpRevisionTable.digest, libraryId: mcpRevisionTable.libraryId })
      .from(mcpRevisionTable)
      .where(eq(mcpRevisionTable.id, input.revisionId));
    if (replay) {
      if (replay.digest !== digest || replay.libraryId !== input.libraryId)
        throw new CommandError("conflict", "MCP save identity was reused with different content");
      return { saved: true };
    }
    const [latest] = await db
      .select({ revision: max(mcpRevisionTable.revision) })
      .from(mcpRevisionTable)
      .where(eq(mcpRevisionTable.libraryId, input.libraryId));
    if ((latest?.revision ?? 0) !== input.expectedRevision)
      throw new CommandError("conflict", "The MCP entry changed. Reload before saving");
    await db.insert(mcpRevisionTable).values({
      id: input.revisionId,
      libraryId: input.libraryId,
      revision: input.expectedRevision + 1,
      content,
      digest,
      createdBy: userId,
    });
    return { saved: true };
  });
}

export async function saveMCPLibraryCover(database: MCPDatabase, value: unknown, userId: string) {
  const input = libraryCoverInput.parse(value);
  return database.client.begin(async (sql) => {
    await lockMCPKeyIn(sql, `mcp-entry:${input.libraryId}`);
    await authorizeIn(sql, input.libraryId, userId);
    return saveLibraryCoverIn(sql, "mcp", input, userId);
  });
}
