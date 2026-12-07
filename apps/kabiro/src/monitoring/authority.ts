import { and, eq, inArray, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { mcpLibrary, monitoringHook, monitoringIncident } from "#db/schema";
import type { MCPAssignment } from "#domain/conversation/mcp-library";
import { resolveMCPChoice } from "#domain/conversation/mcp-library";
import { defaultInputInstructions } from "#domain/conversation/monitoring";
import { projectAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import { createMCPLibrary } from "../mcp/library-service";
import { monitoringDigest } from "./payload";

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
export async function manageMonitoringIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId: string,
) {
  await projectAuthorityIn(sql, userId, projectId, true);
}
async function monitoringAssignmentIn(
  database: Database,
  sql: DatabaseTransaction,
  connectionId: string,
  projectId: string,
  userId: string,
): Promise<MCPAssignment> {
  const library = createMCPLibrary(database);
  const [entry] = await drizzleTransaction(sql)
    .select({ scope: mcpLibrary.scope })
    .from(mcpLibrary)
    .where(eq(mcpLibrary.id, connectionId));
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
  const tools = connection.tools.filter((tool) =>
    connection.allowedTools.some(
      (allowed) => allowed.name === tool.name && allowed.digest === tool.digest,
    ),
  );
  if (!tools.length)
    throw new CommandError("conflict", "Review at least one read-only source tool first");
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
) {
  if (ids.length)
    return Promise.all(
      ids.map((id) => monitoringAssignmentIn(database, sql, id, projectId, userId)),
    );
  const library = createMCPLibrary(database);
  const view = await library.viewIn(sql, userId, projectId);
  const assignments: MCPAssignment[] = [];
  for (const entry of view.entries) {
    if (entry.scope === "personal") continue;
    const choice = resolveMCPChoice(view.choices, entry.id, "planning", false);
    if (!choice || choice.state === "disable") continue;
    try {
      if (entry.connection?.revisionId !== choice.revisionId)
        throw new CommandError("conflict", "A Project source needs version adoption");
      assignments.push({
        ...(await monitoringAssignmentIn(database, sql, entry.id, projectId, userId)),
        required: choice.state === "required",
      });
    } catch (cause) {
      if (!(cause instanceof CommandError) || choice.state === "required") throw cause;
    }
  }
  return assignments;
}

export function retainedInputAssignments(value: { sourceAssignments: MCPAssignment[] | null }) {
  return value.sourceAssignments ?? [];
}

export async function validateInputAssignmentsIn(
  database: Database,
  sql: DatabaseTransaction,
  assignments: MCPAssignment[],
  projectId: string,
  userId: string,
) {
  for (const assignment of assignments) {
    const current = await monitoringAssignmentIn(
      database,
      sql,
      assignment.connectionId,
      projectId,
      userId,
    );
    if (
      monitoringDigest({ ...current, required: assignment.required }) !==
      monitoringDigest(assignment)
    )
      throw new CommandError(
        "conflict",
        "A connected source changed. Review and enable the Input again",
      );
  }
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
      policySnapshot: monitoringIncident.policySnapshot,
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
  await validateInputAssignmentsIn(database, sql, assignments, projectId, userId);
  return assignments;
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
        inArray(monitoringIncident.state, ["queued", "diagnosing"]),
      ),
    );
  if (!incident) throw new CommandError("not-found", "Monitoring incident not found");
  const [hook] = await db
    .select({
      id: monitoringHook.id,
      userId: monitoringHook.delegatedBy,
      sourceAssignments: monitoringHook.sourceAssignments,
      sourceIds: monitoringHook.sourceIds,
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
  if (!hook) throw new CommandError("conflict", "Input policy changed or was disabled");
  await manageMonitoringIn(sql, hook.userId, incident.projectId);
  const assignments = retainedInputAssignments({
    sourceAssignments: hook.sourceAssignments,
  });
  await validateInputAssignmentsIn(database, sql, assignments, incident.projectId, hook.userId);
  const [active] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        inArray(monitoringIncident.state, ["queued", "diagnosing"]),
      ),
    );
  if (!active) throw new CommandError("conflict", "Monitoring work was stopped");
  return {
    id: incident.id,
    projectId: incident.projectId,
    policyId: incident.policyId,
    userId: hook.userId,
    sourceIds: hook.sourceIds,
    instructions: hook.instructions,
    assignments,
  };
}
