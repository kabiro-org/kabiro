import { and, eq, inArray, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { libraryItem, monitoringHook, monitoringIncident } from "#db/schema";
import { defaultInputInstructions } from "#domain/monitoring";
import { type MCPAssignment, type MCPTool, resolveMCPChoice } from "#domain/skills-and-mcp";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { createMCPLibrary } from "../mcp/library-service";

type Database = ReturnType<typeof createDatabase>;
export type MonitoringAuthority = {
  id: string;
  projectId: string;
  userId: string;
  assignments: MCPAssignment[];
  sourceIds: string[];
  instructions: string;
};

export const ACTIVE_INCIDENT_STATES = ["queued", "diagnosing"] as const;

export async function hasProjectDevelopmentAuthorityIn(
  db: DbExecutor,
  userId: string,
  projectId: string,
): Promise<boolean> {
  try {
    await projectDevelopmentAuthorityIn(db, userId, projectId);
    return true;
  } catch (cause) {
    if (!(cause instanceof CommandError) || cause.code !== "forbidden") throw cause;
    return false;
  }
}

export const manageMonitoringIn = (db: DbExecutor, userId: string, projectId: string) =>
  projectAuthorityIn(db, userId, projectId, true);

export const retainedInputAssignments = (value: { sourceAssignments: MCPAssignment[] | null }) =>
  value.sourceAssignments ?? [];

function filterAllowedByName(
  candidates: readonly MCPTool[],
  allowedTools: readonly { name: string }[],
): MCPTool[] {
  const names = new Set(allowedTools.map((a) => a.name));
  const tools = candidates.filter((t) => names.has(t.name));
  if (!tools.length) throw new CommandError("conflict", "Enable at least one source tool first");
  return tools;
}

async function resolveSharedAssignmentIn(
  library: ReturnType<typeof createMCPLibrary>,
  db: DbExecutor,
  connectionId: string,
  projectId: string,
  userId: string,
  required = true,
): Promise<MCPAssignment> {
  const [entry] = await db
    .select({ scope: libraryItem.scope })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, connectionId)));
  if (!entry || entry.scope === "personal") {
    throw new CommandError(
      "conflict",
      "Inputs use Project or Kabiro connections, never personal credentials",
    );
  }
  const connection = await library.connectionIn(db, connectionId);
  await library.usableIn(db, connection, projectId, userId);
  const revision = await library.revisionIn(db, connection.revisionId);
  if (!revision.content.roles.includes("planning") || !revision.content.roles.includes("build")) {
    throw new CommandError("conflict", "Enable this source for both planning and Build work");
  }
  return {
    connectionId,
    revisionId: connection.revisionId,
    policyVersion: connection.version,
    tools: filterAllowedByName(connection.tools, connection.allowedTools),
    required,
  };
}

export async function inputAssignmentsIn(
  database: Database,
  db: DbExecutor,
  ids: string[],
  projectId: string,
  userId: string,
) {
  const library = createMCPLibrary(database);
  if (ids.length) {
    return Promise.all(
      ids.map((id) => resolveSharedAssignmentIn(library, db, id, projectId, userId, true)),
    );
  }
  const view = await library.viewIn(db, userId, projectId);
  const assignments: MCPAssignment[] = [];
  for (const entry of view.entries) {
    if (entry.scope === "personal") continue;
    const choice = resolveMCPChoice(view.choices, entry.id, "planning", false);
    if (!choice || choice.state === "disable") continue;
    try {
      assignments.push(
        await resolveSharedAssignmentIn(
          library,
          db,
          entry.id,
          projectId,
          userId,
          choice.state === "required",
        ),
      );
    } catch (cause) {
      if (!(cause instanceof CommandError) || choice.state === "required") throw cause;
    }
  }
  return assignments;
}

export async function inputTicketAssignmentsIn(
  database: Database,
  db: DbExecutor,
  ticketId: string,
  projectId: string,
  userId: string,
) {
  const [policy] = await db
    .select({ sourceAssignments: monitoringHook.sourceAssignments })
    .from(monitoringIncident)
    .innerJoin(monitoringHook, eq(monitoringHook.id, monitoringIncident.hookId))
    .where(
      and(eq(monitoringIncident.ticketId, ticketId), eq(monitoringIncident.projectId, projectId)),
    );
  const retained = policy ? retainedInputAssignments(policy) : [];
  if (!retained.length) return [];
  const library = createMCPLibrary(database);
  return Promise.all(
    retained.map((a) =>
      resolveSharedAssignmentIn(library, db, a.connectionId, projectId, userId, a.required),
    ),
  );
}

export async function monitoringAuthorityIn(
  database: Database,
  db: DbExecutor,
  incidentId: string,
): Promise<MonitoringAuthority> {
  const hook = alias(monitoringHook, "hook");
  const [row] = await db
    .select({
      id: monitoringIncident.id,
      projectId: monitoringIncident.projectId,
      hookId: hook.id,
      hookProjectId: hook.projectId,
      hookEnabled: hook.enabled,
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
    );
  if (!row) throw new CommandError("not-found", "Monitoring incident not found");
  if (!row.hookId || row.hookProjectId !== row.projectId || !row.hookEnabled || !row.userId) {
    throw new CommandError("conflict", "Monitoring delegation changed or was disabled");
  }
  await manageMonitoringIn(db, row.userId, row.projectId);
  const library = createMCPLibrary(database);
  const retained = retainedInputAssignments({ sourceAssignments: row.sourceAssignments });
  const assignments = await Promise.all(
    retained.map((a) =>
      resolveSharedAssignmentIn(library, db, a.connectionId, row.projectId, row.userId, a.required),
    ),
  );
  return {
    id: row.id,
    projectId: row.projectId,
    userId: row.userId,
    sourceIds: assignments.filter((s) => s.required).map((s) => s.connectionId),
    instructions: row.instructions,
    assignments,
  };
}
