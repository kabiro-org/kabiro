import { createHash } from "node:crypto";
import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  isAdministratorIn,
  type LibraryItemRow,
  libraryItemColumns,
  listVisibleLibraryChoicesIn,
  listVisibleMCPServersIn,
  mcpInvalidationReturning,
  notifyMCPItemInvalidationIn,
  saveLibraryChoiceIn,
  updateMCPItemIn,
  upsertMCPCurrentRevisionIn,
} from "#db/library-item";
import { agentTurn, libraryItem, type MCPProjectGrantRecord } from "#db/schema";
import { canonicalJSON, resolveScopedChoice } from "#domain/schema-primitives";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  type MCPAssignment,
  type MCPDefinition,
  type MCPLibraryView,
  type MCPRole,
  type MCPTool,
  mcpChoiceInput,
  mcpSaveInput,
  parseLibraryCoverKey,
} from "#domain/skills-and-mcp";
import { libraryFail, saveAuthorizedLibraryCover } from "../../agents/skills/library-shared";
import {
  libraryCapabilitiesIn,
  projectAuthorityIn,
  requireActiveAccountIn,
} from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export { mcpInvalidationReturning, notifyMCPItemInvalidationIn as notifyMCPItemInvalidation };
export type MCPDatabase = ReturnType<typeof createDatabase>;
export type MCPConnection = {
  id: string;
  revisionId: string;
  state: "authorizing" | "ready" | "reconnect" | "revoked";
  version: number;
  secretKey: string | null;
  tools: MCPTool[];
  allowedTools: string[];
  authorizedBy: string;
  projectGrants: Record<string, MCPProjectGrantRecord>;
};

export const normalizeMCPTools = (raw: unknown): MCPTool[] =>
  Array.isArray(raw) ? (raw as MCPTool[]) : [];
const normalizeAllowed = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
export const filterAllowedTools = (tools: readonly MCPTool[], allowed: readonly string[]) => {
  const names = new Set(allowed);
  return tools.filter((t) => names.has(t.name));
};
export const parseCurrentMCPRevision = (
  e: Pick<
    LibraryItemRow,
    "currentRevisionId" | "latestRevision" | "currentContent" | "currentContentDigest"
  >,
) =>
  e.currentRevisionId && e.currentContent && e.currentContentDigest
    ? {
        id: e.currentRevisionId,
        revision: e.latestRevision,
        content: e.currentContent as MCPDefinition,
        digest: e.currentContentDigest,
      }
    : null;

const bumpVersion = () => ({
  connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
});

async function entryIn(db: DbExecutor, id: string): Promise<LibraryItemRow> {
  const [entry] = await db
    .select(libraryItemColumns)
    .from(libraryItem)
    .where(and(eq(libraryItem.id, id), eq(libraryItem.kind, "mcp")));
  if (!entry) throw new CommandError("not-found", "MCP library entry not found");
  return entry;
}

async function authorizeIn(db: DbExecutor, id: string, userId: string) {
  const entry = await entryIn(db, id);
  if (
    !canEditLibraryEntry(
      entry,
      userId,
      await libraryCapabilitiesIn(db, userId, entry.projectId ?? undefined),
    )
  )
    throw new CommandError("forbidden", "You cannot manage this MCP connection");
  return entry;
}

async function connectionIn(db: DbExecutor, id: string): Promise<MCPConnection> {
  const [c] = await db
    .select({
      id: libraryItem.id,
      revisionId: libraryItem.connectionRevisionId,
      state: libraryItem.connectionState,
      version: libraryItem.connectionVersion,
      secretKey: libraryItem.secretKey,
      tools: libraryItem.tools,
      allowedTools: libraryItem.allowedTools,
      authorizedBy: libraryItem.authorizedBy,
      projectGrants: libraryItem.projectGrants,
    })
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.id, id),
        eq(libraryItem.kind, "mcp"),
        isNotNull(libraryItem.connectionState),
      ),
    );
  if (!c?.state || !c.revisionId || !c.authorizedBy)
    throw new CommandError("not-found", "MCP connection not found");
  return {
    ...c,
    revisionId: c.revisionId,
    state: c.state,
    authorizedBy: c.authorizedBy,
    tools: normalizeMCPTools(c.tools),
    allowedTools: normalizeAllowed(c.allowedTools),
    projectGrants: (c.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>,
  };
}

async function revisionIn(db: DbExecutor, id: string) {
  const [item] = await db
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

async function usableIn(db: DbExecutor, conn: MCPConnection, projectId: string, userId: string) {
  await projectAuthorityIn(db, userId, projectId);
  await requireActiveAccountIn(db, conn.authorizedBy);
  const entry = await entryIn(db, conn.id);
  if (entry.scope === "personal") {
    if (entry.ownerId !== userId)
      throw new CommandError("forbidden", "Personal MCP access is private");
  } else if (entry.scope === "project") {
    if (entry.projectId !== projectId)
      throw new CommandError("forbidden", "MCP connection belongs to another Project");
    await projectAuthorityIn(db, conn.authorizedBy, projectId, true);
  } else if (!(await isAdministratorIn(db, conn.authorizedBy)) || !conn.projectGrants[projectId])
    throw new CommandError("forbidden", "This MCP connection has not been granted to the Project");
  if (conn.state !== "ready")
    throw new CommandError("conflict", "Reconnect or review the MCP connection before using it");
}

async function viewIn(db: DbExecutor, userId: string, projectId?: string): Promise<MCPLibraryView> {
  const access = await libraryCapabilitiesIn(db, userId, projectId);
  const rows = await listVisibleMCPServersIn(db, userId, projectId);
  const entries = rows.flatMap((entry) => {
    const current = parseCurrentMCPRevision(entry);
    if (!current) return [];
    const editable = canEditLibraryEntry(entry, userId, access);
    const hasConn = Boolean(entry.connectionState && entry.connectionRevisionId);
    const grants = hasConn
      ? Object.keys((entry.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>)
          .filter((pid) => editable || pid === projectId)
          .sort()
      : [];
    const visible =
      editable ||
      entry.projectId === projectId ||
      (projectId !== undefined && grants.includes(projectId));
    return [
      {
        id: entry.id,
        scope: entry.scope,
        ownerId: entry.ownerId,
        projectId: entry.projectId,
        editable,
        coverKey: parseLibraryCoverKey(entry.coverKey),
        current,
        connection:
          hasConn && visible && entry.connectionState && entry.connectionRevisionId
            ? {
                id: entry.id,
                revisionId: entry.connectionRevisionId,
                state: entry.connectionState,
                version: entry.connectionVersion,
                tools: normalizeMCPTools(entry.tools).map(
                  ({ name, description, readOnlyHint }) => ({
                    name,
                    description,
                    readOnlyHint,
                    inputSchema: { type: "object" as const },
                  }),
                ),
                allowedTools: normalizeAllowed(entry.allowedTools),
                projectGrants: grants,
                editable,
              }
            : null,
      },
    ];
  });
  const choices = (
    await listVisibleLibraryChoicesIn(
      db,
      "mcp",
      rows.map((e) => e.id),
      userId,
      projectId,
    )
  )
    .filter((i): i is typeof i & { choice: { revisionId: string } } => i.choice.revisionId !== null)
    .map(({ libraryId, choice: { revisionId, scope, role, state, version } }) => ({
      libraryId,
      revisionId,
      scope,
      role,
      state,
      version,
    }));
  return { ...access, entries, choices };
}

async function validateChoiceIn(
  db: DbExecutor,
  userId: string,
  input: typeof mcpChoiceInput._output,
) {
  const access = await libraryCapabilitiesIn(db, userId, input.projectId);
  if (!input.projectId && input.scope !== "system")
    throw new CommandError("conflict", "Select a Project before choosing MCP connections");
  if (
    !canManageLibraryScope(access, input.scope, input.projectId) ||
    (input.scope === "personal" && input.state === "required")
  )
    throw new CommandError("forbidden", "You cannot change these MCP defaults");
  const entry = (await viewIn(db, userId, input.projectId)).entries.find(
    (i) => i.id === input.libraryId,
  );
  if (!entry || entry.current.id !== input.revisionId)
    throw new CommandError("not-found", "MCP revision not found");
  if (input.scope !== "personal" && entry.scope === "personal")
    throw new CommandError("conflict", "Create a shared definition before setting shared defaults");
  if (input.scope === "system" && entry.scope !== "system")
    throw new CommandError("conflict", "Kabiro defaults require a Kabiro-owned entry");
  if (!entry.current.content.roles.includes(input.role))
    throw new CommandError("conflict", "MCP entry is unavailable for this work type");
  if (input.state === "enable" || input.state === "required") {
    const conn = await connectionIn(db, input.libraryId);
    if (conn.state !== "ready")
      throw new CommandError("conflict", "Connect this MCP server before enabling it");
    if (input.projectId) await usableIn(db, conn, input.projectId, userId);
  }
}

export function createMCPLibrary(database: MCPDatabase) {
  return {
    authorizeIn,
    connectionIn,
    revisionIn,
    usableIn,
    viewIn,
    view: (userId: string, projectId?: string) =>
      database.db.transaction((tx) => viewIn(tx, userId, projectId)),
    save: async (value: unknown, userId: string) => {
      const input = mcpSaveInput.parse(value);
      return database.db.transaction(async (db) => {
        const access = await libraryCapabilitiesIn(db, userId, input.projectId);
        if (!canManageLibraryScope(access, input.scope, input.projectId))
          throw new CommandError("forbidden", "Manager access is required for shared MCP entries");
        await upsertMCPCurrentRevisionIn(db, {
          ...input,
          userId,
          storedContent: input.content,
          digest: createHash("sha256").update(canonicalJSON(input.content)).digest("hex"),
          fail: libraryFail,
          async verifyExisting(existing) {
            await authorizeIn(db, existing.id, userId);
            if (
              existing.scope !== input.scope ||
              existing.projectId !== (input.scope === "project" ? input.projectId : null)
            )
              throw new CommandError(
                "conflict",
                "MCP ownership cannot change; create a separate shared definition",
              );
          },
          onInserted: (r) => notifyMCPItemInvalidationIn(db, r),
          onUpdated: (r) => notifyMCPItemInvalidationIn(db, r),
        });
        return { saved: true };
      });
    },
    choose: async (value: unknown, userId: string) => {
      const input = mcpChoiceInput.parse(value);
      return database.db.transaction(async (db) => {
        const result = await saveLibraryChoiceIn(db, {
          kind: "mcp",
          ...input,
          userId,
          notFoundMessage: "MCP revision not found",
          fail: libraryFail,
          beforeWrite: () => validateChoiceIn(db, userId, input),
        });
        await notifyMCPItemInvalidationIn(db, result.updated);
        return { saved: true };
      });
    },
    saveCover: (value: unknown, userId: string) =>
      saveAuthorizedLibraryCover(database, "mcp", value, userId),
    async review(id: string, userId: string, selected: string[]) {
      await database.db.transaction(async (db) => {
        await authorizeIn(db, id, userId);
        const conn = await connectionIn(db, id);
        if (conn.state !== "ready")
          throw new CommandError("conflict", "Reconnect before updating enabled MCP tools");
        const available = new Set(conn.tools.map((t) => t.name));
        const allowedTools = [...new Set(selected.filter((n) => available.has(n)))];
        if (!allowedTools.length)
          throw new CommandError("conflict", "Select at least one available MCP tool");
        const updated = await updateMCPItemIn(
          db,
          id,
          { connectionState: "ready", allowedTools, ...bumpVersion() },
          and(
            eq(libraryItem.connectionState, "ready"),
            eq(libraryItem.connectionVersion, conn.version),
          ),
        );
        if (!updated)
          throw new CommandError("conflict", "MCP connection changed. Reload before updating.");
      });
      return { saved: true };
    },
    async grant(id: string, projectId: string, userId: string, enabled: boolean) {
      await database.db.transaction(async (db) => {
        const entry = await authorizeIn(db, id, userId);
        if (entry.scope !== "system")
          throw new CommandError(
            "conflict",
            "Only Kabiro-owned connections may be granted to other Projects",
          );
        await projectAuthorityIn(db, userId, projectId, true);
        const [conn] = await db
          .select({ state: libraryItem.connectionState })
          .from(libraryItem)
          .where(and(eq(libraryItem.id, id), isNotNull(libraryItem.connectionState)));
        if (!conn?.state) throw new CommandError("not-found", "MCP connection not found");
        if (enabled && conn.state !== "ready")
          throw new CommandError(
            "conflict",
            "Connect this MCP server before granting Project access",
          );
        const payload: MCPProjectGrantRecord = {
          grantedBy: userId,
          grantedAt: new Date().toISOString(),
        };
        const updated = await updateMCPItemIn(
          db,
          id,
          {
            projectGrants: enabled
              ? expression`jsonb_set(${libraryItem.projectGrants}, ARRAY[${projectId}::text], ${JSON.stringify(payload)}::text::jsonb, true)`
              : expression`${libraryItem.projectGrants} - ${projectId}::text`,
          },
          enabled
            ? eq(libraryItem.connectionState, "ready")
            : isNotNull(libraryItem.connectionState),
          [projectId],
        );
        if (!updated)
          throw new CommandError("conflict", "MCP connection changed. Reload before updating.");
      });
      return { saved: true };
    },
    async disconnect(id: string, userId: string) {
      await database.db.transaction(async (db) => {
        await authorizeIn(db, id, userId);
        await updateMCPItemIn(
          db,
          id,
          { connectionState: "revoked", secretKey: null, allowedTools: [], ...bumpVersion() },
          isNotNull(libraryItem.connectionState),
        );
      });
      return { saved: true };
    },
    async admitIn(
      db: DbExecutor,
      turnId: string,
      projectId: string,
      userId: string,
      role: MCPRole,
      personal = true,
    ) {
      const view = await viewIn(db, userId, projectId);
      for (const entry of view.entries) {
        const choice = resolveScopedChoice(view.choices, entry.id, role, personal);
        if (!choice || choice.state === "disable") continue;
        if (entry.connection?.state !== "ready") {
          if (choice.state === "required")
            throw new CommandError(
              "conflict",
              `Required MCP connection "${entry.current.content.name}" is unavailable`,
            );
          continue;
        }
        const full = await connectionIn(db, entry.connection.id);
        await usableIn(db, full, projectId, userId);
        const payload = {
          turnId,
          connectionId: full.id,
          revisionId: full.revisionId,
          required: choice.state === "required",
          tools: filterAllowedTools(full.tools, full.allowedTools),
        };
        await db
          .update(agentTurn)
          .set({
            meta: expression`CASE WHEN COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) ? ${full.id} THEN ${agentTurn.meta} ELSE jsonb_set(${agentTurn.meta}, '{admittedMcp}', jsonb_set(COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb), ARRAY[${full.id}::text], ${JSON.stringify(payload)}::text::jsonb, true), true) END`,
          })
          .where(eq(agentTurn.id, turnId));
      }
    },
    async assignments(turnId: string): Promise<MCPAssignment[]> {
      const [row] = await database.db
        .select({
          admittedMcp: expression<
            Record<string, Record<string, unknown>>
          >`COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb)`,
        })
        .from(agentTurn)
        .where(eq(agentTurn.id, turnId));
      return Object.entries(row?.admittedMcp ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([connectionId, p]) => {
          const decoded = normalizeMCPTools(p["tools"]);
          return {
            connectionId,
            revisionId: String(p["revisionId"] ?? ""),
            tools: Array.isArray(p["allowedTools"])
              ? filterAllowedTools(decoded, normalizeAllowed(p["allowedTools"]))
              : decoded,
            required: Boolean(p["required"]),
          };
        });
    },
  };
}
