import { eq, sql as expression, isNotNull } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  getLibraryItemIn,
  isAdministratorIn,
  type LibraryItemRow,
  listVisibleLibraryChoicesIn,
  listVisibleMCPServersIn,
  mcpInvalidationReturning,
  notifyMCPItemInvalidationIn,
  updateMCPItemIn,
} from "#db/library-item";
import { libraryItem, type MCPProjectGrantRecord } from "#db/schema";
import { resolveScopedChoice } from "#domain/schema-primitives";
import {
  type MCPAssignment,
  type MCPDefinition,
  type MCPLibraryView,
  type MCPRole,
  type MCPTool,
  mcpChoiceInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import {
  canEditLibraryEntry,
  chooseLibraryItemIn,
  saveLibraryItemIn,
} from "../../agents/skills/library-core";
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
  state: "authorizing" | "ready" | "reconnect" | "revoked";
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
export const parseCurrentMCPDefinition = (
  e: Pick<LibraryItemRow, "id" | "latestRevision" | "currentContent">,
) =>
  e.currentContent
    ? { id: e.id, revision: e.latestRevision, content: e.currentContent as MCPDefinition }
    : null;

export const toMCPConnection = (c: LibraryItemRow | null | undefined): MCPConnection => {
  if (!c?.connectionState || !c.authorizedBy)
    throw new CommandError("not-found", "MCP connection not found");
  return {
    id: c.id,
    state: c.connectionState,
    secretKey: c.secretKey,
    authorizedBy: c.authorizedBy,
    tools: normalizeMCPTools(c.tools),
    allowedTools: normalizeAllowed(c.allowedTools),
    projectGrants: (c.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>,
  };
};

async function entryIn(db: DbExecutor, id: string): Promise<LibraryItemRow> {
  const entry = await getLibraryItemIn(db, "mcp", id);
  if (!entry) throw new CommandError("not-found", "MCP library entry not found");
  return entry;
}

async function authorizeIn(db: DbExecutor, id: string, userId: string) {
  const entry = await entryIn(db, id);
  const caps = await libraryCapabilitiesIn(db, userId, entry.projectId ?? undefined);
  if (!canEditLibraryEntry(entry, userId, caps))
    throw new CommandError("forbidden", "You cannot manage this MCP connection");
  return entry;
}

const connectionIn = async (db: DbExecutor, id: string) =>
  toMCPConnection(await getLibraryItemIn(db, "mcp", id));

async function definitionIn(db: DbExecutor, id: string) {
  const current = parseCurrentMCPDefinition(await entryIn(db, id));
  if (!current) throw new CommandError("not-found", "MCP definition not found");
  return current;
}

async function usableIn(
  db: DbExecutor,
  conn: MCPConnection,
  projectId: string,
  userId: string,
  knownEntry?: LibraryItemRow,
) {
  await projectAuthorityIn(db, userId, projectId);
  await requireActiveAccountIn(db, conn.authorizedBy);
  const entry = knownEntry ?? (await entryIn(db, conn.id));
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

async function loadVisibleIn(db: DbExecutor, userId: string, projectId?: string) {
  const rows = await listVisibleMCPServersIn(db, userId, projectId);
  const choices = (
    await listVisibleLibraryChoicesIn(
      db,
      rows.map((r) => r.id),
      userId,
      projectId,
    )
  ).map(({ libraryId, choice: { scope, role, state, version } }) => ({
    libraryId,
    scope,
    role,
    state,
    version,
  }));
  return { rows, choices };
}

async function viewIn(db: DbExecutor, userId: string, projectId?: string): Promise<MCPLibraryView> {
  const [access, { rows, choices }] = await Promise.all([
    libraryCapabilitiesIn(db, userId, projectId),
    loadVisibleIn(db, userId, projectId),
  ]);
  const entries = rows.flatMap((entry) => {
    const current = parseCurrentMCPDefinition(entry);
    if (!current) return [];
    const editable = canEditLibraryEntry(entry, userId, access);
    const grants = entry.connectionState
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
        current,
        connection:
          visible && entry.connectionState
            ? {
                id: entry.id,
                state: entry.connectionState,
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
  return { ...access, entries, choices };
}

export function createMCPLibrary(database: MCPDatabase) {
  return {
    authorizeIn,
    connectionIn,
    definitionIn,
    usableIn,
    viewIn,
    view: (userId: string, projectId?: string) =>
      database.db.transaction((tx) => viewIn(tx, userId, projectId)),
    save: (value: unknown, userId: string) => {
      const input = mcpSaveInput.parse(value);
      return database.db.transaction(async (db) => {
        const item = await saveLibraryItemIn(db, "mcp", {
          ...input,
          userId,
          storedContent: input.content,
          reconnectOnChange: true,
        });
        await notifyMCPItemInvalidationIn(db, item);
        return { saved: true };
      });
    },
    choose: (value: unknown, userId: string) => {
      const input = mcpChoiceInput.parse(value);
      return database.db.transaction(async (db) => {
        const entry = (await viewIn(db, userId, input.projectId)).entries.find(
          (i) => i.id === input.libraryId,
        );
        await chooseLibraryItemIn(db, "mcp", {
          ...input,
          userId,
          entry: entry
            ? { id: entry.id, scope: entry.scope, roles: entry.current.content.roles }
            : undefined,
          onEnable: async () => {
            const conn = await connectionIn(db, input.libraryId);
            if (conn.state !== "ready")
              throw new CommandError("conflict", "Connect this MCP server before enabling it");
            if (input.projectId) await usableIn(db, conn, input.projectId, userId);
          },
        });
        await notifyMCPItemInvalidationIn(db, await entryIn(db, input.libraryId));
        return { saved: true };
      });
    },
    review: (id: string, userId: string, selected: string[]) =>
      database.db.transaction(async (db) => {
        const conn = toMCPConnection(await authorizeIn(db, id, userId));
        if (conn.state !== "ready")
          throw new CommandError("conflict", "Reconnect before updating enabled MCP tools");
        const available = new Set(conn.tools.map((t) => t.name));
        const allowedTools = [...new Set(selected.filter((n) => available.has(n)))];
        if (!allowedTools.length)
          throw new CommandError("conflict", "Select at least one available MCP tool");
        const updated = await updateMCPItemIn(
          db,
          id,
          { connectionState: "ready", allowedTools },
          eq(libraryItem.connectionState, "ready"),
        );
        if (!updated)
          throw new CommandError("conflict", "MCP connection changed. Reload before updating.");
        return { saved: true };
      }),
    grant: (id: string, projectId: string, userId: string, enabled: boolean) =>
      database.db.transaction(async (db) => {
        const entry = await authorizeIn(db, id, userId);
        if (entry.scope !== "system")
          throw new CommandError(
            "conflict",
            "Only Kabiro-owned connections may be granted to other Projects",
          );
        await projectAuthorityIn(db, userId, projectId, true);
        if (enabled && toMCPConnection(entry).state !== "ready")
          throw new CommandError(
            "conflict",
            "Connect this MCP server before granting Project access",
          );
        const payload = JSON.stringify({
          grantedBy: userId,
          grantedAt: new Date().toISOString(),
        } satisfies MCPProjectGrantRecord);
        const updated = await updateMCPItemIn(
          db,
          id,
          {
            projectGrants: enabled
              ? expression`jsonb_set(${libraryItem.projectGrants}, ARRAY[${projectId}::text], ${payload}::text::jsonb, true)`
              : expression`${libraryItem.projectGrants} - ${projectId}::text`,
          },
          enabled
            ? eq(libraryItem.connectionState, "ready")
            : isNotNull(libraryItem.connectionState),
          [projectId],
        );
        if (!updated)
          throw new CommandError("conflict", "MCP connection changed. Reload before updating.");
        return { saved: true };
      }),
    disconnect: (id: string, userId: string) =>
      database.db.transaction(async (db) => {
        await authorizeIn(db, id, userId);
        await updateMCPItemIn(
          db,
          id,
          { connectionState: "revoked", secretKey: null, allowedTools: [] },
          isNotNull(libraryItem.connectionState),
        );
        return { saved: true };
      }),
    resolveAssignments: (
      projectId: string,
      userId: string,
      role: MCPRole,
      personal = true,
    ): Promise<MCPAssignment[]> =>
      database.db.transaction(async (db) => {
        await libraryCapabilitiesIn(db, userId, projectId);
        const { rows, choices } = await loadVisibleIn(db, userId, projectId);
        const assignments: MCPAssignment[] = [];
        for (const row of rows) {
          const def = parseCurrentMCPDefinition(row);
          if (!def) continue;
          const choice = resolveScopedChoice(choices, row.id, role, personal);
          if (!choice || choice.state === "disable") continue;
          if (row.connectionState !== "ready" || !row.authorizedBy) {
            if (choice.state === "required")
              throw new CommandError(
                "conflict",
                `Required MCP connection "${def.content.name}" is unavailable`,
              );
            continue;
          }
          const full = toMCPConnection(row);
          await usableIn(db, full, projectId, userId, row);
          assignments.push({
            connectionId: full.id,
            name: def.content.name,
            tools: filterAllowedTools(full.tools, full.allowedTools),
            required: choice.state === "required",
          });
        }
        return assignments.sort((a, b) => a.connectionId.localeCompare(b.connectionId));
      }),
  };
}
