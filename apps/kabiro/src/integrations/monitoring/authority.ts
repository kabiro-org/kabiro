import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  change,
  libraryItem,
  type MonitoringPolicySnapshot,
  monitoringHook,
  monitoringIncident,
  ticket,
} from "#db/schema";
import { defaultAutofixInstructions, type inputDelegation } from "#domain/monitoring";
import { type MCPAssignment, resolveMCPChoice } from "#domain/skills-and-mcp";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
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
  delegation: z.infer<typeof inputDelegation>;
};
export const ACTIVE_INCIDENT_STATES = ["queued", "diagnosing", "implementing"] as const;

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
  delegation: MonitoringAuthority["delegation"] = "application-fix-and-delivery",
) {
  await projectAuthorityIn(sql, userId, projectId, true);
  if (delegation === "application-fix-and-delivery")
    await projectDevelopmentAuthorityIn(sql, userId, projectId);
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
  const tools = connection.tools.filter((tool) =>
    connection.allowedTools.some((allowed) => allowed.name === tool.name),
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
): Promise<MCPAssignment[]> {
  const validated: MCPAssignment[] = [];
  for (const assignment of assignments) {
    const current = await monitoringAssignmentIn(
      database,
      sql,
      assignment.connectionId,
      projectId,
      userId,
    );
    if (
      current.credentialEpoch !== assignment.credentialEpoch ||
      current.policyVersion !== assignment.policyVersion ||
      current.revisionId !== assignment.revisionId
    )
      throw new CommandError(
        "conflict",
        "A connected source changed. Review and enable the Input again",
      );
    validated.push({ ...current, required: assignment.required });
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
      sourceIds: monitoringHook.sourceIds,
      instructions: query<string>`coalesce(${monitoringHook.instructions},${defaultAutofixInstructions})`,
      delegation: monitoringHook.delegation,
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
  const delegation = hook.delegation as MonitoringAuthority["delegation"];
  await manageMonitoringIn(sql, hook.userId, incident.projectId, delegation);
  const assignments = await validateInputAssignmentsIn(
    database,
    sql,
    retainedInputAssignments({ sourceAssignments: hook.sourceAssignments }),
    incident.projectId,
    hook.userId,
  );
  if (delegation === "application-fix-and-delivery" && !assignments.length)
    throw new CommandError("conflict", "Automatic fixes require a connected read-only source");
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
    sourceIds: hook.sourceIds,
    instructions: hook.instructions,
    delegation,
    assignments,
  };
}

export async function monitoringChangeAuthorityIn(
  database: Database,
  sql: DatabaseTransaction,
  changeId: string,
  incidentId: string,
) {
  const [basis] = await drizzleTransaction(sql)
    .select({ id: change.id })
    .from(change)
    .innerJoin(
      ticket,
      and(
        eq(ticket.id, change.ticketId),
        eq(ticket.requirementApprovalId, change.requirementApprovalId),
      ),
    )
    .innerJoin(monitoringIncident, eq(monitoringIncident.id, ticket.approvedMonitoringIncidentId))
    .where(
      and(
        eq(change.id, changeId),
        eq(monitoringIncident.id, incidentId),
        eq(monitoringIncident.ticketId, change.ticketId),
        eq(monitoringIncident.projectId, change.projectId),
        eq(monitoringIncident.policyId, ticket.approvedMonitoringPolicyId),
      ),
    );
  if (!basis)
    throw new CommandError("conflict", "Autofix no longer matches its delegated requirements");
  const authority = await monitoringAuthorityIn(database, sql, incidentId);
  if (authority.delegation !== "application-fix-and-delivery")
    throw new CommandError("forbidden", "This Input does not delegate implementation or Delivery");
  return authority;
}
