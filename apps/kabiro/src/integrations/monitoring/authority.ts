import { and, eq, inArray, or, sql as query } from "drizzle-orm";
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
export const ACTIVE_INCIDENT_STATES = ["queued", "diagnosing"] as const;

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

export async function manageMonitoringIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId: string,
) {
  await projectAuthorityIn(sql, userId, projectId, true);
}
export type PreloadedConnectionTools = {
  version: number;
  credentialEpoch: string | null;
  tools: MCPTool[];
};

export class StalePreloadedConnectionTools extends CommandError {
  constructor() {
    super("conflict", "MCP connection changed while preparing tools. Retry saving.");
  }
}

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
  const decoded = await Promise.all(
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
  );
  return new Map(decoded);
}

async function monitoringAssignmentIn(
  database: Database,
  sql: DatabaseTransaction,
  connectionId: string,
  projectId: string,
  userId: string,
  preloadedTools?: ReadonlyMap<string, PreloadedConnectionTools>,
): Promise<MCPAssignment> {
  const library = createMCPLibrary(database);
  const [entry] = await drizzleTransaction(sql)
    .select({ scope: libraryItem.scope })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, connectionId)));
  if (!entry || entry.scope === "personal")
    throw new CommandError(
      "conflict",
      "Inputs use Project or Kabiro connections, never personal credentials",
    );
  const connection = await library.connectionIn(sql, connectionId);
  await library.usableIn(sql, connection, projectId, userId);
  const revision = await library.revisionIn(sql, connection.revisionId);
  if (!revision.content.roles.includes("planning") || !revision.content.roles.includes("build"))
    throw new CommandError("conflict", "Enable this source for both planning and Build work");
  const preloaded = preloadedTools?.get(connectionId);
  const freshPreloaded =
    preloaded &&
    preloaded.version === connection.version &&
    preloaded.credentialEpoch === connection.credentialEpoch
      ? preloaded.tools
      : undefined;
  let allTools: MCPTool[];
  if (freshPreloaded) {
    allTools = freshPreloaded;
  } else if (Array.isArray(connection.tools)) {
    allTools = connection.tools;
  } else if (preloadedTools) {
    throw new StalePreloadedConnectionTools();
  } else {
    allTools = await readJsonBlob<MCPTool[]>(connection.tools);
  }
  const tools = allTools.filter((tool) =>
    connection.allowedTools.some(
      (allowed) => allowed.name === tool.name && allowed.digest === tool.digest,
    ),
  );
  if (!tools.length) throw new CommandError("conflict", "Enable at least one source tool first");
  return {
    connectionId,
    credentialEpoch: connection.credentialEpoch,
    revisionId: connection.revisionId,
    policyVersion: connection.version,
    tools,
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
  if (ids.length)
    return Promise.all(
      ids.map((id) => monitoringAssignmentIn(database, sql, id, projectId, userId, preloadedTools)),
    );
  const library = createMCPLibrary(database);
  const view = await library.viewIn(sql, userId, projectId, { decodeTools: false });
  const assignments: MCPAssignment[] = [];
  for (const entry of view.entries) {
    if (entry.scope === "personal") continue;
    const choice = resolveMCPChoice(view.choices, entry.id, "planning", false);
    if (!choice || choice.state === "disable") continue;
    try {
      if (entry.connection?.revisionId !== choice.revisionId)
        throw new CommandError("conflict", "A Project source needs version adoption");
      assignments.push({
        ...(await monitoringAssignmentIn(
          database,
          sql,
          entry.id,
          projectId,
          userId,
          preloadedTools,
        )),
        required: choice.state === "required",
      });
    } catch (cause) {
      if (
        cause instanceof StalePreloadedConnectionTools ||
        !(cause instanceof CommandError) ||
        choice.state === "required"
      )
        throw cause;
    }
  }
  return assignments;
}

export function retainedInputAssignments(value: { sourceAssignments: MCPAssignment[] | null }) {
  return value.sourceAssignments ?? [];
}

async function validateInputAssignmentsIn(
  database: Database,
  sql: DatabaseTransaction,
  assignments: MCPAssignment[],
  projectId: string,
  userId: string,
): Promise<MCPAssignment[]> {
  const library = createMCPLibrary(database);
  const validated: MCPAssignment[] = [];
  for (const assignment of assignments) {
    const [entry] = await drizzleTransaction(sql)
      .select({ scope: libraryItem.scope })
      .from(libraryItem)
      .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, assignment.connectionId)));
    if (!entry || entry.scope === "personal")
      throw new CommandError(
        "conflict",
        "Inputs use Project or Kabiro connections, never personal credentials",
      );
    const connection = await library.connectionIn(sql, assignment.connectionId);
    await library.usableIn(sql, connection, projectId, userId);
    const revision = await library.revisionIn(sql, connection.revisionId);
    if (!revision.content.roles.includes("planning") || !revision.content.roles.includes("build"))
      throw new CommandError("conflict", "Enable this source for both planning and Build work");
    if (
      connection.credentialEpoch !== assignment.credentialEpoch ||
      connection.version !== assignment.policyVersion ||
      connection.revisionId !== assignment.revisionId
    )
      throw new CommandError(
        "conflict",
        "A connected source changed. Review and enable the Input again",
      );
    const tools = assignment.tools.filter((tool) =>
      connection.allowedTools.some(
        (allowed) => allowed.name === tool.name && allowed.digest === tool.digest,
      ),
    );
    if (!tools.length) throw new CommandError("conflict", "Enable at least one source tool first");
    validated.push({
      connectionId: assignment.connectionId,
      credentialEpoch: connection.credentialEpoch,
      revisionId: connection.revisionId,
      policyVersion: connection.version,
      tools,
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
  const db = drizzleTransaction(sql);
  const [incident] = await db
    .select({
      id: monitoringIncident.id,
      projectId: monitoringIncident.projectId,
      policyId: monitoringIncident.policyId,
      hookId: monitoringIncident.hookId,
      hookVersion: monitoringIncident.hookVersion,
    })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    );
  if (!incident) throw new CommandError("not-found", "Monitoring incident not found");
  const [hook] = await db
    .select({
      id: monitoringHook.id,
      userId: monitoringHook.delegatedBy,
      sourceAssignments: monitoringHook.sourceAssignments,
      instructions: query<string>`coalesce(${monitoringHook.instructions},${defaultInputInstructions})`,
    })
    .from(monitoringHook)
    .where(
      and(
        eq(monitoringHook.id, incident.hookId),
        eq(monitoringHook.projectId, incident.projectId),
        eq(monitoringHook.enabled, true),
        eq(monitoringHook.version, incident.hookVersion),
        eq(monitoringHook.policyId, incident.policyId),
      ),
    )
    .for("share");
  if (!hook) throw new CommandError("conflict", "Monitoring delegation changed or was disabled");
  await manageMonitoringIn(sql, hook.userId, incident.projectId);
  const assignments = await validateInputAssignmentsIn(
    database,
    sql,
    retainedInputAssignments({ sourceAssignments: hook.sourceAssignments }),
    incident.projectId,
    hook.userId,
  );
  const [active] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    );
  if (!active) throw new CommandError("conflict", "Monitoring work was stopped");
  return {
    id: incident.id,
    projectId: incident.projectId,
    policyId: incident.policyId,
    userId: hook.userId,
    sourceIds: assignments.filter((source) => source.required).map((source) => source.connectionId),
    instructions: hook.instructions,
    assignments,
  };
}
