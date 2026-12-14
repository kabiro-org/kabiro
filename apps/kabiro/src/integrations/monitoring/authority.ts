import { and, eq, inArray, or, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  libraryItem,
  type MonitoringPolicySnapshot,
  monitoringHook,
  monitoringIncident,
} from "#db/schema";
import { defaultInputInstructions } from "#domain/monitoring";
import { type MCPAssignment, type MCPTool, resolveMCPChoice } from "#domain/skills-and-mcp";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { type BlobRef, readJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { createMCPLibrary } from "../mcp/library-service";

type Database = ReturnType<typeof createDatabase>;
export type MonitoringAuthority = {
  id: string;
  projectId: string;
  policyId: string;
  userId: string;
  assignments: MCPAssignment[];
  sourceIds: string[];
  instructions: string;
};
export type PreloadedConnectionTools = {
  version: number;
  credentialEpoch: string | null;
  tools: MCPTool[];
};

export const ACTIVE_INCIDENT_STATES = ["queued", "diagnosing"] as const;

class StalePreloadedConnectionTools extends CommandError {
  constructor() {
    super("conflict", "MCP connection changed while preparing tools. Retry saving.");
  }
}

export async function hasProjectDevelopmentAuthorityIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId: string,
): Promise<boolean> {
  try {
    await projectDevelopmentAuthorityIn(sql, userId, projectId);
    return true;
  } catch (cause) {
    if (!(cause instanceof CommandError) || cause.code !== "forbidden") throw cause;
    return false;
  }
}

export const manageMonitoringIn = (sql: DatabaseTransaction, userId: string, projectId: string) =>
  projectAuthorityIn(sql, userId, projectId, true);

export const retainedInputAssignments = (value: { sourceAssignments: MCPAssignment[] | null }) =>
  value.sourceAssignments ?? [];

export async function preloadConnectionTools(
  database: Database,
  projectId: string,
  connectionIds: readonly string[],
): Promise<Map<string, PreloadedConnectionTools>> {
  const rows = await database.db
    .select({
      id: libraryItem.id,
      version: libraryItem.connectionVersion,
      credentialEpoch: libraryItem.credentialEpoch,
      tools: libraryItem.tools,
    })
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.kind, "mcp"),
        connectionIds.length > 0
          ? inArray(libraryItem.id, [...connectionIds])
          : or(eq(libraryItem.scope, "system"), eq(libraryItem.projectId, projectId)),
      ),
    );
  return new Map(
    await Promise.all(
      rows.map(
        async (row) =>
          [
            row.id,
            {
              version: row.version,
              credentialEpoch: row.credentialEpoch,
              tools: await readJsonBlob<MCPTool[]>(row.tools as BlobRef | MCPTool[]),
            },
          ] as const,
      ),
    ),
  );
}

async function resolveSharedConnectionIn(
  library: ReturnType<typeof createMCPLibrary>,
  sql: DatabaseTransaction,
  connectionId: string,
  projectId: string,
  userId: string,
) {
  const [entry] = await drizzleTransaction(sql)
    .select({ scope: libraryItem.scope })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, connectionId)));
  if (!entry || entry.scope === "personal") {
    throw new CommandError(
      "conflict",
      "Inputs use Project or Kabiro connections, never personal credentials",
    );
  }
  const connection = await library.connectionIn(sql, connectionId);
  await library.usableIn(sql, connection, projectId, userId);
  const revision = await library.revisionIn(sql, connection.revisionId);
  if (!revision.content.roles.includes("planning") || !revision.content.roles.includes("build")) {
    throw new CommandError("conflict", "Enable this source for both planning and Build work");
  }
  return connection;
}

function filterAllowedTools(
  candidates: readonly MCPTool[],
  allowedTools: readonly { name: string; digest: string }[],
): MCPTool[] {
  const tools = candidates.filter((t) =>
    allowedTools.some((a) => a.name === t.name && a.digest === t.digest),
  );
  if (!tools.length) throw new CommandError("conflict", "Enable at least one source tool first");
  return tools;
}

async function monitoringAssignmentIn(
  library: ReturnType<typeof createMCPLibrary>,
  sql: DatabaseTransaction,
  connectionId: string,
  projectId: string,
  userId: string,
  preloadedTools?: ReadonlyMap<string, PreloadedConnectionTools>,
): Promise<MCPAssignment> {
  const connection = await resolveSharedConnectionIn(library, sql, connectionId, projectId, userId);
  const preloaded = preloadedTools?.get(connectionId);
  const freshPreloaded =
    preloaded &&
    preloaded.version === connection.version &&
    preloaded.credentialEpoch === connection.credentialEpoch
      ? preloaded.tools
      : undefined;
  let allTools: MCPTool[];
  if (freshPreloaded) allTools = freshPreloaded;
  else if (Array.isArray(connection.tools)) allTools = connection.tools;
  else if (preloadedTools) throw new StalePreloadedConnectionTools();
  else allTools = await readJsonBlob<MCPTool[]>(connection.tools);
  return {
    connectionId,
    credentialEpoch: connection.credentialEpoch,
    revisionId: connection.revisionId,
    policyVersion: connection.version,
    tools: filterAllowedTools(allTools, connection.allowedTools),
    required: true,
  };
}

export async function inputAssignmentsIn(
  database: Database,
  sql: DatabaseTransaction,
  ids: string[],
  projectId: string,
  userId: string,
  preloadedTools?: ReadonlyMap<string, PreloadedConnectionTools>,
) {
  const library = createMCPLibrary(database);
  if (ids.length) {
    return Promise.all(
      ids.map((id) => monitoringAssignmentIn(library, sql, id, projectId, userId, preloadedTools)),
    );
  }
  const view = await library.viewIn(sql, userId, projectId);
  const assignments: MCPAssignment[] = [];
  for (const entry of view.entries) {
    if (entry.scope === "personal") continue;
    const choice = resolveMCPChoice(view.choices, entry.id, "planning", false);
    if (!choice || choice.state === "disable") continue;
    try {
      if (entry.connection?.revisionId !== choice.revisionId) {
        throw new CommandError("conflict", "A Project source needs version adoption");
      }
      assignments.push({
        ...(await monitoringAssignmentIn(
          library,
          sql,
          entry.id,
          projectId,
          userId,
          preloadedTools,
        )),
        required: choice.state === "required",
      });
    } catch (cause) {
      if (cause instanceof StalePreloadedConnectionTools) throw cause;
      if (!(cause instanceof CommandError) || choice.state === "required") throw cause;
    }
  }
  return assignments;
}

async function validateInputAssignmentsIn(
  database: Database,
  sql: DatabaseTransaction,
  assignments: MCPAssignment[],
  projectId: string,
  userId: string,
): Promise<MCPAssignment[]> {
  if (!assignments.length) return [];
  const library = createMCPLibrary(database);
  const validated: MCPAssignment[] = [];
  for (const assignment of assignments) {
    const connection = await resolveSharedConnectionIn(
      library,
      sql,
      assignment.connectionId,
      projectId,
      userId,
    );
    if (
      connection.credentialEpoch !== assignment.credentialEpoch ||
      connection.version !== assignment.policyVersion ||
      connection.revisionId !== assignment.revisionId
    ) {
      throw new CommandError(
        "conflict",
        "A connected source changed. Review and enable the Input again",
      );
    }
    validated.push({
      connectionId: assignment.connectionId,
      credentialEpoch: connection.credentialEpoch,
      revisionId: connection.revisionId,
      policyVersion: connection.version,
      tools: filterAllowedTools(assignment.tools, connection.allowedTools),
      required: assignment.required,
    });
  }
  return validated;
}

export async function inputTicketAssignmentsIn(
  database: Database,
  sql: DatabaseTransaction,
  ticketId: string,
  projectId: string,
  userId: string,
) {
  const [policy] = await drizzleTransaction(sql)
    .select({
      policySnapshot: query<MonitoringPolicySnapshot | null>`${monitoringIncident.meta}->'policySnapshot'`,
      sourceAssignments: monitoringHook.sourceAssignments,
    })
    .from(monitoringIncident)
    .innerJoin(monitoringHook, eq(monitoringHook.id, monitoringIncident.hookId))
    .where(
      and(eq(monitoringIncident.ticketId, ticketId), eq(monitoringIncident.projectId, projectId)),
    );
  const assignments = policy
    ? retainedInputAssignments({
        sourceAssignments: policy.policySnapshot?.sourceAssignments ?? policy.sourceAssignments,
      })
    : [];
  return validateInputAssignmentsIn(database, sql, assignments, projectId, userId);
}

export async function monitoringAuthorityIn(
  database: Database,
  sql: DatabaseTransaction,
  incidentId: string,
): Promise<MonitoringAuthority> {
  // Single JOIN + FOR SHARE on aliased hook (PostgreSQL rejects schema-qualified FOR SHARE OF).
  const hook = alias(monitoringHook, "hook");
  const [row] = await drizzleTransaction(sql)
    .select({
      id: monitoringIncident.id,
      projectId: monitoringIncident.projectId,
      policyId: monitoringIncident.policyId,
      hookVersion: monitoringIncident.hookVersion,
      hookId: hook.id,
      hookProjectId: hook.projectId,
      hookEnabled: hook.enabled,
      hookCurrentVersion: hook.version,
      hookPolicyId: hook.policyId,
      userId: hook.delegatedBy,
      sourceAssignments: hook.sourceAssignments,
      instructions: query<string>`coalesce(${hook.instructions},${defaultInputInstructions})`,
    })
    .from(monitoringIncident)
    .innerJoin(hook, eq(hook.id, monitoringIncident.hookId))
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    )
    .for("share", { of: hook });
  if (!row) throw new CommandError("not-found", "Monitoring incident not found");
  if (
    !row.hookId ||
    row.hookProjectId !== row.projectId ||
    !row.hookEnabled ||
    row.hookCurrentVersion !== row.hookVersion ||
    row.hookPolicyId !== row.policyId ||
    !row.userId
  ) {
    throw new CommandError("conflict", "Monitoring delegation changed or was disabled");
  }
  await manageMonitoringIn(sql, row.userId, row.projectId);
  const assignments = await validateInputAssignmentsIn(
    database,
    sql,
    retainedInputAssignments({ sourceAssignments: row.sourceAssignments }),
    row.projectId,
    row.userId,
  );
  return {
    id: row.id,
    projectId: row.projectId,
    policyId: row.policyId,
    userId: row.userId,
    sourceIds: assignments.filter((s) => s.required).map((s) => s.connectionId),
    instructions: row.instructions,
    assignments,
  };
}
