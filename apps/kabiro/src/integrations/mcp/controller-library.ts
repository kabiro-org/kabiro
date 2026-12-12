import { createHash } from "node:crypto";
import { and, asc, desc, eq, sql as expression, inArray, isNotNull, max, or } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  auditEvent,
  libraryChoice,
  libraryItem,
  libraryRevision,
  type MCPProjectGrantRecord,
} from "#db/schema";
import {
  defaultLibraryCover,
  libraryCoverInput,
  type MCPTool,
  mcpChoiceInput,
  mcpDefinition,
  mcpLibraryView,
  mcpRevision,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { type BlobRef, readJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import {
  initializeLibraryCoverIn,
  libraryCoversIn,
  saveLibraryCoverIn,
} from "../library-covers/api";

export function canonicalMCPJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalMCPJSON).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalMCPJSON(item)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export const mcpDigest = (value: unknown) =>
  createHash("sha256").update(canonicalMCPJSON(value)).digest("hex");

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export type MCPDatabase = ReturnType<typeof createDatabase>;
type MCPEntry = typeof libraryItem.$inferSelect;
type MCPCapabilities = {
  canManageSystem: boolean;
  canManageProject: boolean;
};

export type MCPConnection = {
  id: string;
  revisionId: string;
  state: "disconnected" | "authorizing" | "review" | "ready" | "reconnect" | "revoked";
  version: number;
  secretKey: string | null;
  credentialEpoch: string;
  tools: MCPTool[];
  allowedTools: Array<{ name: string; digest: string }>;
  authorizedBy: string;
  projectGrants: Record<string, MCPProjectGrantRecord>;
};

const mcpRevisionFields = {
  id: libraryRevision.id,
  revision: libraryRevision.revision,
  content: libraryRevision.content,
  digest: libraryRevision.contentDigest,
};

export function selectApprovedTools(
  tools: MCPTool[],
  allowed: Array<{ name: string; digest: string }>,
) {
  return tools.filter((tool) =>
    allowed.some((approved) => approved.name === tool.name && approved.digest === tool.digest),
  );
}

function hasScopeManagerAccess(
  access: MCPCapabilities,
  scope: "personal" | "project" | "system",
  projectId?: string,
) {
  if (scope === "system") return access.canManageSystem;
  if (scope === "project") return Boolean(projectId) && access.canManageProject;
  return true;
}

export async function lockMCPKeyIn(sql: DatabaseTransaction, key: string) {
  const id = key.slice(key.lastIndexOf(":") + 1);
  await drizzleTransaction(sql)
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)))
    .for("no key update");
}

async function isAdministratorIn(sql: DatabaseTransaction, userId: string) {
  const [admin] = await drizzleTransaction(sql)
    .select({ userId: accountAccess.userId })
    .from(accountAccess)
    .where(and(eq(accountAccess.userId, userId), isNotNull(accountAccess.administratorSince)))
    .for("share");
  return Boolean(admin);
}

async function capabilitiesIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
): Promise<MCPCapabilities> {
  await requireActiveAccountIn(sql, userId);
  return {
    canManageSystem: await isAdministratorIn(sql, userId),
    canManageProject: projectId ? await projectAuthorityIn(sql, userId, projectId) : false,
  };
}

async function entryIn(sql: DatabaseTransaction, id: string): Promise<MCPEntry> {
  const [entry] = await drizzleTransaction(sql)
    .select()
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)));
  if (!entry) throw new CommandError("not-found", "MCP library entry not found");
  return entry;
}

function canEditEntry(entry: MCPEntry, userId: string, access: MCPCapabilities) {
  return entry.scope === "personal"
    ? entry.ownerId === userId
    : entry.scope === "system"
      ? access.canManageSystem
      : access.canManageProject;
}

export async function authorizeIn(sql: DatabaseTransaction, id: string, userId: string) {
  const entry = await entryIn(sql, id);
  const access = await capabilitiesIn(sql, userId, entry.projectId ?? undefined);
  if (!canEditEntry(entry, userId, access))
    throw new CommandError("forbidden", "You cannot manage this MCP connection");
  return entry;
}

export async function connectionIn(sql: DatabaseTransaction, id: string): Promise<MCPConnection> {
  const [connection] = await drizzleTransaction(sql)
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
    .where(
      and(
        eq(libraryItem.kind, "mcp"),
        eq(libraryItem.id, id),
        isNotNull(libraryItem.connectionState),
      ),
    )
    .for("share");
  if (
    !connection?.state ||
    !connection.revisionId ||
    !connection.credentialEpoch ||
    !connection.authorizedBy
  )
    throw new CommandError("not-found", "MCP connection not found");
  return {
    id: connection.id,
    revisionId: connection.revisionId,
    state: connection.state,
    version: connection.version,
    secretKey: connection.secretKey,
    credentialEpoch: connection.credentialEpoch,
    tools: await readJsonBlob<MCPTool[]>(connection.tools as BlobRef | MCPTool[]),
    allowedTools: connection.allowedTools as MCPConnection["allowedTools"],
    authorizedBy: connection.authorizedBy,
    projectGrants: (connection.projectGrants ?? {}) as Record<string, MCPProjectGrantRecord>,
  };
}

export async function revisionIn(sql: DatabaseTransaction, id: string) {
  const [revision] = await drizzleTransaction(sql)
    .select({
      ...mcpRevisionFields,
      libraryId: libraryRevision.libraryId,
    })
    .from(libraryRevision)
    .where(and(eq(libraryRevision.kind, "mcp"), eq(libraryRevision.id, id)));
  if (!revision?.libraryId) throw new CommandError("not-found", "MCP revision not found");
  return { ...mcpRevision.parse(revision), libraryId: revision.libraryId };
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
  // Sharing a definition does not share credentials. Even system connections
  // require an explicit grant before Project work can read external data.
  if (entry.scope === "personal") {
    if (entry.ownerId !== userId)
      throw new CommandError("forbidden", "Personal MCP access is private");
  } else if (entry.scope === "project") {
    if (entry.projectId !== projectId)
      throw new CommandError("forbidden", "MCP connection belongs to another Project");
    await projectAuthorityIn(sql, connection.authorizedBy, projectId, true);
  } else {
    const manager = await isAdministratorIn(sql, connection.authorizedBy);
    const grant = connection.projectGrants[projectId];
    if (!manager || !grant || grant.credentialEpoch !== connection.credentialEpoch)
      throw new CommandError(
        "forbidden",
        "This MCP connection has not been granted to the Project",
      );
  }
  if (connection.state !== "ready")
    throw new CommandError("conflict", "Reconnect or review the MCP connection before using it");
}

export async function recordAccessDecisionIn(
  sql: DatabaseTransaction,
  decision: {
    connectionId: string;
    actorId: string;
    credentialEpoch: string;
    projectId: string | null;
    action: "grant" | "revoke" | "disconnect";
  },
) {
  await drizzleTransaction(sql)
    .insert(auditEvent)
    .values({
      id: crypto.randomUUID(),
      kind: "mcp.access_decision",
      scopeType: "connection",
      scopeId: decision.connectionId,
      actorId: decision.actorId,
      payload: {
        credentialEpoch: decision.credentialEpoch,
        projectId: decision.projectId,
        action: decision.action,
      },
    });
}

export async function viewMCPLibraryIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
) {
  const access = await capabilitiesIn(sql, userId, projectId);
  const db = drizzleTransaction(sql);
  const entries = await db
    .select()
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.kind, "mcp"),
        or(
          eq(libraryItem.scope, "system"),
          eq(libraryItem.ownerId, userId),
          projectId ? eq(libraryItem.projectId, projectId) : undefined,
        ),
      ),
    )
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));
  const entryIds = entries.map((entry) => entry.id);
  const covers = await libraryCoversIn(sql, "mcp", entryIds);
  const revisionRows = entryIds.length
    ? await db
        .select({ libraryId: libraryRevision.libraryId, ...mcpRevisionFields })
        .from(libraryRevision)
        .where(and(eq(libraryRevision.kind, "mcp"), inArray(libraryRevision.libraryId, entryIds)))
        .orderBy(desc(libraryRevision.revision))
    : [];
  const revisionsByLibrary = new Map<string, Array<ReturnType<typeof mcpRevision.parse>>>();
  for (const row of revisionRows) {
    if (!row.libraryId) continue;
    const { libraryId, ...fields } = row;
    const list = revisionsByLibrary.get(libraryId) ?? [];
    list.push(mcpRevision.parse(fields));
    revisionsByLibrary.set(libraryId, list);
  }
  const result = await Promise.all(
    entries.map(async (entry) => {
      const editable = canEditEntry(entry, userId, access);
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
      const resolvedTools =
        connection && visible
          ? await readJsonBlob<MCPTool[]>(connection.tools as BlobRef | MCPTool[])
          : null;
      return {
        id: entry.id,
        scope: entry.scope,
        ownerId: entry.ownerId,
        projectId: entry.projectId,
        cover: covers.get(entry.id) ?? null,
        editable,
        revisions: revisionsByLibrary.get(entry.id) ?? [],
        connection:
          connection && visible && resolvedTools
            ? {
                ...connection,
                tools: resolvedTools,
                allowedTools: (connection.allowedTools as MCPConnection["allowedTools"]).map(
                  (tool) => tool.name,
                ),
                projectGrants: grants,
                editable,
              }
            : null,
      };
    }),
  );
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
  const entryIdSet = new Set(entryIds);
  return mcpLibraryView.parse({
    ...access,
    entries: result,
    choices: choices.filter((choice) => entryIdSet.has(choice.libraryId)),
  });
}

type MCPSaveInput = typeof mcpSaveInput._output;

async function validateExistingMCPLibraryEntryIn(
  sql: DatabaseTransaction,
  old: MCPEntry,
  userId: string,
  input: MCPSaveInput,
) {
  if (old.kind !== "mcp")
    throw new CommandError("conflict", "MCP library identity is already in use");
  await authorizeIn(sql, old.id, userId);
  const expectedProjectId = input.scope === "project" ? input.projectId : null;
  if (old.scope !== input.scope || old.projectId !== expectedProjectId)
    throw new CommandError(
      "conflict",
      "MCP ownership cannot change; create a separate shared definition",
    );
}

async function ensureMCPLibraryEntryIn(
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  userId: string,
  input: MCPSaveInput,
) {
  const [old] = await db
    .select()
    .from(libraryItem)
    .where(eq(libraryItem.id, input.libraryId))
    .for("no key update");
  if (old) {
    await validateExistingMCPLibraryEntryIn(sql, old, userId, input);
    return;
  }
  const [inserted] = await db
    .insert(libraryItem)
    .values({
      id: input.libraryId,
      kind: "mcp",
      scope: input.scope,
      ownerId: input.scope === "personal" ? userId : null,
      projectId: input.scope === "project" ? (input.projectId ?? null) : null,
    })
    .onConflictDoNothing({ target: libraryItem.id })
    .returning({ id: libraryItem.id });
  if (!inserted) {
    const [existing] = await db
      .select()
      .from(libraryItem)
      .where(eq(libraryItem.id, input.libraryId))
      .for("no key update");
    if (!existing) throw new CommandError("conflict", "MCP library identity is already in use");
    await validateExistingMCPLibraryEntryIn(sql, existing, userId, input);
    return;
  }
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
    await ensureMCPLibraryEntryIn(sql, db, userId, input);
    const content = mcpDefinition.parse(input.content);
    const digest = mcpDigest(content);
    const [replay] = await db
      .select({
        kind: libraryRevision.kind,
        digest: libraryRevision.contentDigest,
        libraryId: libraryRevision.libraryId,
      })
      .from(libraryRevision)
      .where(eq(libraryRevision.id, input.revisionId));
    if (replay) {
      if (replay.kind !== "mcp" || replay.digest !== digest || replay.libraryId !== input.libraryId)
        throw new CommandError("conflict", "MCP save identity was reused with different content");
      return { saved: true };
    }
    const [latest] = await db
      .select({ revision: max(libraryRevision.revision) })
      .from(libraryRevision)
      .where(and(eq(libraryRevision.kind, "mcp"), eq(libraryRevision.libraryId, input.libraryId)));
    if ((latest?.revision ?? 0) !== input.expectedRevision)
      throw new CommandError("conflict", "The MCP entry changed. Reload before saving");
    await db.insert(libraryRevision).values({
      id: input.revisionId,
      kind: "mcp",
      libraryId: input.libraryId,
      revision: input.expectedRevision + 1,
      content,
      contentDigest: digest,
      createdBy: userId,
    });
    return { saved: true };
  });
}

export async function saveMCPLibraryCover(database: MCPDatabase, value: unknown, userId: string) {
  const input = libraryCoverInput.parse(value);
  return database.client.begin(async (sql) => {
    await drizzleTransaction(sql)
      .select({ id: libraryItem.id })
      .from(libraryItem)
      .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, input.libraryId)))
      .for("no key update");
    await authorizeIn(sql, input.libraryId, userId);
    return saveLibraryCoverIn(sql, "mcp", input, userId);
  });
}

type ChoiceInput = typeof mcpChoiceInput._output;

async function validateMCPChoiceTargetIn(
  sql: DatabaseTransaction,
  userId: string,
  input: ChoiceInput,
): Promise<{ contextId: string; ownerId: string }> {
  const access = await capabilitiesIn(sql, userId, input.projectId);
  if (!input.projectId && input.scope !== "system")
    throw new CommandError("conflict", "Select a Project before choosing MCP connections");
  if (
    !hasScopeManagerAccess(access, input.scope, input.projectId) ||
    (input.scope === "personal" && input.state === "required")
  )
    throw new CommandError("forbidden", "You cannot change these MCP defaults");
  const view = await viewMCPLibraryIn(sql, userId, input.projectId);
  const entry = view.entries.find((item) => item.id === input.libraryId);
  const revision = entry?.revisions.find((item) => item.id === input.revisionId);
  if (!entry || !revision) throw new CommandError("not-found", "MCP revision not found");
  if (input.scope !== "personal" && entry.scope === "personal")
    throw new CommandError("conflict", "Create a shared definition before setting shared defaults");
  if (input.scope === "system" && entry.scope !== "system")
    throw new CommandError("conflict", "Kabiro defaults require a Kabiro-owned entry");
  if (!revision.content.roles.includes(input.role))
    throw new CommandError("conflict", "MCP entry is unavailable for this work type");
  if (input.state === "enable" || input.state === "required") {
    const connection = await connectionIn(sql, input.libraryId);
    if (connection.state !== "ready" || connection.revisionId !== input.revisionId)
      throw new CommandError(
        "conflict",
        "Connect and review this exact MCP version before enabling it",
      );
    if (input.projectId) await usableIn(sql, connection, input.projectId, userId);
  }
  const contextId = input.scope === "system" ? NIL_UUID : input.projectId;
  if (!contextId) throw new CommandError("conflict", "MCP choices require a Project context");
  return { contextId, ownerId: input.scope === "personal" ? userId : NIL_UUID };
}

export async function chooseMCPDefault(database: MCPDatabase, value: unknown, userId: string) {
  const input = mcpChoiceInput.parse(value);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const { contextId, ownerId } = await validateMCPChoiceTargetIn(sql, userId, input);
    const [current] = await db
      .select({ version: libraryChoice.version })
      .from(libraryChoice)
      .where(
        and(
          eq(libraryChoice.kind, "mcp"),
          eq(libraryChoice.libraryId, input.libraryId),
          eq(libraryChoice.scope, input.scope),
          eq(libraryChoice.contextId, contextId),
          eq(libraryChoice.userId, ownerId),
          eq(libraryChoice.role, input.role),
        ),
      )
      .for("update");
    if ((current?.version ?? 0) !== input.expectedVersion)
      throw new CommandError("conflict", "The MCP choice changed. Reload before saving");
    const [upserted] = await db
      .insert(libraryChoice)
      .values({
        id: crypto.randomUUID(),
        kind: "mcp",
        libraryId: input.libraryId,
        scope: input.scope,
        contextId,
        userId: ownerId,
        role: input.role,
        state: input.state,
        revisionId: input.revisionId,
        version: input.expectedVersion + 1,
        createdBy: userId,
      })
      .onConflictDoUpdate({
        target: [
          libraryChoice.kind,
          libraryChoice.libraryId,
          libraryChoice.scope,
          libraryChoice.contextId,
          libraryChoice.userId,
          libraryChoice.role,
        ],
        set: {
          state: input.state,
          revisionId: input.revisionId,
          version: input.expectedVersion + 1,
          updatedAt: expression`now()`,
        },
        setWhere: eq(libraryChoice.version, input.expectedVersion),
      })
      .returning({ id: libraryChoice.id });
    if (!upserted)
      throw new CommandError("conflict", "The MCP choice changed. Reload before saving");
    return { saved: true };
  });
}
