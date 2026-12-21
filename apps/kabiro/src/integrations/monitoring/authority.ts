import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { getLibraryItemIn } from "#db/library-item";
import { monitoringHook, monitoringIncident } from "#db/schema";
import { defaultInputInstructions } from "#domain/monitoring";
import { resolveScopedChoice } from "#domain/schema-primitives";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  createMCPLibrary,
  filterAllowedTools,
  parseCurrentMCPDefinition,
  toMCPConnection,
} from "../mcp/library-service";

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
export const manageMonitoringIn = (db: DbExecutor, userId: string, projectId: string) =>
  projectAuthorityIn(db, userId, projectId, true);
export const retainedInputAssignments = (value: { sourceAssignments: MCPAssignment[] | null }) =>
  value.sourceAssignments ?? [];
export const hasProjectDevelopmentAuthorityIn = (
  db: DbExecutor,
  userId: string,
  projectId: string,
): Promise<boolean> =>
  projectDevelopmentAuthorityIn(db, userId, projectId).then(
    () => true,
    (cause) => {
      if (cause instanceof CommandError && cause.code === "forbidden") return false;
      throw cause;
    },
  );

async function resolveSharedAssignments(
  database: Database,
  db: DbExecutor,
  specs: ReadonlyArray<{ connectionId: string; required: boolean }>,
  projectId: string,
  userId: string,
  skipOptional = false,
): Promise<MCPAssignment[]> {
  if (!specs.length) return [];
  const lib = createMCPLibrary(database);
  const out: MCPAssignment[] = [];
  for (const { connectionId, required } of specs) {
    try {
      const row = await getLibraryItemIn(db, "mcp", connectionId);
      if (!row || row.scope === "personal")
        throw new CommandError(
          "conflict",
          "Inputs use Project or Kabiro connections, never personal credentials",
        );
      const conn = toMCPConnection(row);
      const def = parseCurrentMCPDefinition(row);
      if (!def) throw new CommandError("not-found", "MCP definition not found");
      await lib.usableIn(db, conn, projectId, userId, row);
      if (!def.content.roles.includes("planning") || !def.content.roles.includes("build"))
        throw new CommandError("conflict", "Enable this source for both planning and Build work");
      const tools = filterAllowedTools(conn.tools, conn.allowedTools);
      if (!tools.length)
        throw new CommandError("conflict", "Enable at least one source tool first");
      out.push({ connectionId, name: def.content.name, tools, required });
    } catch (cause) {
      if (!skipOptional || !(cause instanceof CommandError) || required) throw cause;
    }
  }
  return out;
}

export async function inputAssignmentsIn(
  database: Database,
  db: DbExecutor,
  ids: string[],
  projectId: string,
  userId: string,
) {
  if (ids.length)
    return resolveSharedAssignments(
      database,
      db,
      ids.map((connectionId) => ({ connectionId, required: true })),
      projectId,
      userId,
    );
  const view = await createMCPLibrary(database).viewIn(db, userId, projectId);
  const specs = view.entries.flatMap((entry) => {
    if (entry.scope === "personal") return [];
    const choice = resolveScopedChoice(view.choices, entry.id, "planning", false);
    return choice && choice.state !== "disable"
      ? [{ connectionId: entry.id, required: choice.state === "required" }]
      : [];
  });
  return resolveSharedAssignments(database, db, specs, projectId, userId, true);
}

export async function monitoringAuthorityIn(
  database: Database,
  db: DbExecutor,
  incidentId: string,
): Promise<MonitoringAuthority> {
  const [row] = await db
    .select({
      id: monitoringIncident.id,
      projectId: monitoringIncident.projectId,
      hookId: monitoringHook.id,
      hookProjectId: monitoringHook.projectId,
      hookEnabled: monitoringHook.enabled,
      userId: monitoringHook.delegatedBy,
      sourceAssignments: monitoringHook.sourceAssignments,
      instructions: query<string>`coalesce(${monitoringHook.instructions},${defaultInputInstructions})`,
    })
    .from(monitoringIncident)
    .innerJoin(monitoringHook, eq(monitoringHook.id, monitoringIncident.hookId))
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    );
  if (!row) throw new CommandError("not-found", "Monitoring incident not found");
  if (!row.hookId || row.hookProjectId !== row.projectId || !row.hookEnabled || !row.userId)
    throw new CommandError("conflict", "Monitoring delegation changed or was disabled");
  await manageMonitoringIn(db, row.userId, row.projectId);
  const assignments = await resolveSharedAssignments(
    database,
    db,
    retainedInputAssignments(row),
    row.projectId,
    row.userId,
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
