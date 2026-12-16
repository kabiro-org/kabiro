import { and, eq, sql as expression, isNotNull, isNull } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type LibraryItemFailure,
  libraryItemWhere,
  listVisibleLibraryItemsIn,
  notifyMCPItemInvalidationIn,
  saveLibraryChoiceIn,
  updateMCPItemIn,
  upsertLibraryCurrentRevisionIn,
  visibleLibraryChoices,
} from "#db/library-item";
import {
  agentTurn,
  type LibraryChoiceRecord,
  libraryItem,
  type MCPProjectGrantRecord,
} from "#db/schema";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  defaultLibraryCover,
  libraryCoverInput,
  type MCPAssignment,
  type MCPLibraryView,
  type MCPRole,
  type MCPTool,
  mcpChoiceInput,
  mcpDefinition,
  mcpSaveInput,
  NIL_UUID,
  resolveMCPChoice,
} from "#domain/skills-and-mcp";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  initializeLibraryCoverIn,
  libraryCoversIn,
  saveLibraryCoverIn,
} from "../library-covers/api";
import {
  authorizeIn,
  capabilitiesIn,
  connectionIn,
  type MCPConnection,
  type MCPDatabase,
  mcpDigest,
  normalizeMCPTools,
  parseCurrentMCPRevision,
  revisionIn,
  usableIn,
} from "./controller-library";

const fail: LibraryItemFailure = (code, message) => {
  throw new CommandError(code, message);
};

const filterAllowedTools = (tools: readonly MCPTool[], allowed: readonly { name: string }[]) => {
  const names = new Set(allowed.map((a) => a.name));
  return tools.filter((t) => names.has(t.name));
};

async function viewMCPLibraryIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
): Promise<MCPLibraryView> {
  const access = await capabilitiesIn(sql, userId, projectId);
  const entries = await listVisibleLibraryItemsIn(sql, "mcp", userId, projectId);
  const covers = await libraryCoversIn(
    sql,
    "mcp",
    entries.map((e) => e.id),
  );
  const mappedEntries = entries.flatMap((entry) => {
    const current = parseCurrentMCPRevision(entry);
    if (!current) return [];
    const editable = canEditLibraryEntry(entry, userId, access);
    const hasConn = Boolean(entry.connectionState && entry.connectionRevisionId);
    const grants = hasConn
      ? Object.keys((entry.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>)
          .filter((pid) => editable || (projectId !== undefined && pid === projectId))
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
        cover: covers.get(entry.id) ?? null,
        editable,
        current,
        connection:
          hasConn && visible && entry.connectionState && entry.connectionRevisionId
            ? {
                id: entry.id,
                revisionId: entry.connectionRevisionId,
                state: entry.connectionState,
                version: entry.connectionVersion,
                tools: normalizeMCPTools(entry.tools),
                allowedTools: (
                  (entry.allowedTools as MCPConnection["allowedTools"] | null) ?? []
                ).map((t) => t.name),
                projectGrants: grants,
                editable,
              }
            : null,
      },
    ];
  });
  const choices = visibleLibraryChoices(entries, userId, projectId)
    .filter(
      (i): i is { libraryId: string; choice: LibraryChoiceRecord & { revisionId: string } } =>
        i.choice.revisionId !== null,
    )
    .map(({ libraryId, choice: { revisionId, scope, role, state, version } }) => ({
      libraryId,
      revisionId,
      scope,
      role,
      state,
      version,
    }));
  return { ...access, entries: mappedEntries, choices };
}

async function validateMCPChoiceIn(
  sql: DatabaseTransaction,
  userId: string,
  input: typeof mcpChoiceInput._output,
) {
  const access = await capabilitiesIn(sql, userId, input.projectId);
  if (!input.projectId && input.scope !== "system")
    throw new CommandError("conflict", "Select a Project before choosing MCP connections");
  if (
    !canManageLibraryScope(access, input.scope, input.projectId) ||
    (input.scope === "personal" && input.state === "required")
  )
    throw new CommandError("forbidden", "You cannot change these MCP defaults");
  const view = await viewMCPLibraryIn(sql, userId, input.projectId);
  const entry = view.entries.find((item) => item.id === input.libraryId);
  const revision = entry?.current.id === input.revisionId ? entry.current : undefined;
  if (!entry || !revision) throw new CommandError("not-found", "MCP revision not found");
  if (input.scope !== "personal" && entry.scope === "personal")
    throw new CommandError("conflict", "Create a shared definition before setting shared defaults");
  if (input.scope === "system" && entry.scope !== "system")
    throw new CommandError("conflict", "Kabiro defaults require a Kabiro-owned entry");
  if (!revision.content.roles.includes(input.role))
    throw new CommandError("conflict", "MCP entry is unavailable for this work type");
  if (input.state === "enable" || input.state === "required") {
    const connection = await connectionIn(sql, input.libraryId);
    if (connection.state !== "ready")
      throw new CommandError("conflict", "Connect this MCP server before enabling it");
    if (input.projectId) await usableIn(sql, connection, input.projectId, userId);
  }
}

export function createMCPLibrary(database: MCPDatabase) {
  return {
    authorizeIn,
    connectionIn,
    revisionIn,
    usableIn,
    viewIn: viewMCPLibraryIn,
    view: (userId: string, projectId?: string) =>
      database.client.begin((sql) => viewMCPLibraryIn(sql, userId, projectId)),
    save: async (value: unknown, userId: string) => {
      const input = mcpSaveInput.parse(value);
      return database.client.begin(async (sql) => {
        const access = await capabilitiesIn(sql, userId, input.projectId);
        if (!canManageLibraryScope(access, input.scope, input.projectId))
          throw new CommandError("forbidden", "Manager access is required for shared MCP entries");
        const content = mcpDefinition.parse(input.content);
        await upsertLibraryCurrentRevisionIn(sql, {
          kind: "mcp",
          ...input,
          userId,
          storedContent: content,
          digest: mcpDigest(content),
          fail,
          async verifyExisting(existing) {
            await authorizeIn(sql, existing.id, userId);
            if (
              existing.scope !== input.scope ||
              existing.projectId !== (input.scope === "project" ? input.projectId : null)
            )
              throw new CommandError(
                "conflict",
                "MCP ownership cannot change; create a separate shared definition",
              );
          },
          async onInserted(inserted) {
            if (content.provider === "custom")
              await initializeLibraryCoverIn(
                sql,
                "mcp",
                inserted.id,
                defaultLibraryCover(inserted.id),
                userId,
              );
            await notifyMCPItemInvalidationIn(sql, inserted);
          },
          onUpdated: (updated) => notifyMCPItemInvalidationIn(sql, updated),
        });
        return { saved: true };
      });
    },
    cover: async (value: unknown, userId: string) => {
      const input = libraryCoverInput.parse(value);
      return database.client.begin(async (sql) => {
        await authorizeIn(sql, input.libraryId, userId);
        return saveLibraryCoverIn(sql, "mcp", input, userId);
      });
    },
    choose: async (value: unknown, userId: string) => {
      const input = mcpChoiceInput.parse(value);
      return database.client.begin(async (sql) => {
        const result = await saveLibraryChoiceIn(sql, {
          kind: "mcp",
          ...input,
          userId,
          notFoundMessage: "MCP revision not found",
          fail,
          beforeWrite: () => validateMCPChoiceIn(sql, userId, input),
        });
        await notifyMCPItemInvalidationIn(sql, result.updated);
        return { saved: true };
      });
    },
    async review(
      id: string,
      userId: string,
      _version: number,
      selected: Array<{ name: string; digest: string }>,
    ) {
      await database.client.begin(async (sql) => {
        await authorizeIn(sql, id, userId);
        const connection = await connectionIn(sql, id);
        if (connection.state !== "ready")
          throw new CommandError("conflict", "Reconnect before updating enabled MCP tools");
        const available = new Map(connection.tools.map((t) => [t.name, t.digest]));
        const allowedTools = selected
          .filter((item) => available.has(item.name))
          .map((item) => ({ name: item.name, digest: available.get(item.name) ?? item.digest }));
        if (!allowedTools.length)
          throw new CommandError("conflict", "Select at least one available MCP tool");
        const updated = await updateMCPItemIn(
          drizzleTransaction(sql),
          id,
          {
            connectionState: "ready",
            allowedTools,
            connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
            connectionUpdatedAt: expression<Date>`now()`,
          },
          and(
            eq(libraryItem.connectionState, "ready"),
            eq(libraryItem.connectionVersion, connection.version),
          ),
        );
        if (!updated)
          throw new CommandError("conflict", "MCP connection changed. Reload before updating.");
      });
      return { saved: true };
    },
    async grant(
      id: string,
      projectId: string,
      userId: string,
      enabled: boolean,
      _expectedVersion: number,
    ) {
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const entry = await authorizeIn(sql, id, userId);
        if (entry.scope !== "system")
          throw new CommandError(
            "conflict",
            "Only Kabiro-owned connections may be granted to other Projects",
          );
        await projectAuthorityIn(sql, userId, projectId, true);
        const [conn] = await db
          .select({
            state: libraryItem.connectionState,
            credentialEpoch: libraryItem.credentialEpoch,
          })
          .from(libraryItem)
          .where(and(libraryItemWhere("mcp", id), isNotNull(libraryItem.connectionState)));
        if (!conn?.state) throw new CommandError("not-found", "MCP connection not found");
        if (enabled && conn.state !== "ready")
          throw new CommandError(
            "conflict",
            "Connect this MCP server before granting Project access",
          );
        const payload: MCPProjectGrantRecord = {
          credentialEpoch: conn.credentialEpoch ?? NIL_UUID,
          grantedBy: userId,
          grantedAt: new Date().toISOString(),
        };
        const grantGuard = enabled
          ? and(
              eq(libraryItem.connectionState, "ready"),
              conn.credentialEpoch !== null
                ? eq(libraryItem.credentialEpoch, conn.credentialEpoch)
                : isNull(libraryItem.credentialEpoch),
            )
          : isNotNull(libraryItem.connectionState);
        const updated = await updateMCPItemIn(
          db,
          id,
          {
            projectGrants: enabled
              ? expression`jsonb_set(${libraryItem.projectGrants}, ARRAY[${projectId}::text], ${JSON.stringify(payload)}::text::jsonb, true)`
              : expression`${libraryItem.projectGrants} - ${projectId}::text`,
          },
          grantGuard,
          [projectId],
        );
        if (!updated)
          throw new CommandError("conflict", "MCP connection changed. Reload before updating.");
      });
      return { saved: true };
    },
    async disconnect(id: string, userId: string) {
      await database.client.begin(async (sql) => {
        await authorizeIn(sql, id, userId);
        await updateMCPItemIn(
          drizzleTransaction(sql),
          id,
          {
            connectionState: "revoked",
            secretKey: null,
            allowedTools: [],
            connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
            connectionUpdatedAt: expression<Date>`now()`,
          },
          isNotNull(libraryItem.connectionState),
        );
      });
      return { saved: true };
    },
    async admitIn(
      sql: DatabaseTransaction,
      turnId: string,
      projectId: string,
      userId: string,
      role: MCPRole,
      personal = true,
    ) {
      const view = await viewMCPLibraryIn(sql, userId, projectId);
      for (const entry of view.entries) {
        const choice = resolveMCPChoice(view.choices, entry.id, role, personal);
        if (!choice || choice.state === "disable") continue;
        const conn = entry.connection;
        if (conn?.state !== "ready") {
          if (choice.state === "required")
            throw new CommandError(
              "conflict",
              `Required MCP connection "${entry.current.content.name}" is unavailable`,
            );
          continue;
        }
        const full = await connectionIn(sql, conn.id);
        await usableIn(sql, full, projectId, userId);
        const payload = {
          turnId,
          connectionId: full.id,
          credentialEpoch: full.credentialEpoch,
          revisionId: full.revisionId,
          policyVersion: full.version,
          required: choice.state === "required",
          tools: filterAllowedTools(full.tools, full.allowedTools),
        };
        await drizzleTransaction(sql)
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
        .map(([connectionId, payload]) => {
          const decodedTools = normalizeMCPTools(payload["tools"]);
          const rawAllowed = payload["allowedTools"];
          return {
            connectionId,
            credentialEpoch: String(payload["credentialEpoch"] ?? ""),
            revisionId: String(payload["revisionId"] ?? ""),
            policyVersion: Number(payload["policyVersion"] ?? 0),
            tools: Array.isArray(rawAllowed)
              ? filterAllowedTools(decodedTools, rawAllowed as Array<{ name: string }>)
              : decodedTools,
            required: Boolean(payload["required"]),
          };
        });
    },
  };
}
