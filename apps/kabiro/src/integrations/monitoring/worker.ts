import { and, asc, eq, lt, notExists, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { notifyInvalidation } from "#db/invalidation";
import { monitoringIncident, projectAgentRun } from "#db/schema";
import {
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../../agents/models/api";
import type { clarifyProjectInput } from "../../agents/orchestrator/api";
import { createSkillController } from "../../agents/skills/api";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal } from "../../platform/usage/api";
import type { createMCPConnections } from "../mcp/api";
import {
  createIncidentDiagnoser,
  type Database,
  hasBusyProjectIncidentIn,
  incidentColumns,
  monitoringUsageId,
} from "./worker-diagnose";

export function createMonitoringWorker(
  database: Database,
  input: {
    mcp: ReturnType<typeof createMCPConnections>;
    code: Pick<ReturnType<typeof createKnowledgeController>, "codePaths" | "code">;
    signingKey: string;
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    prepare?: typeof clarifyProjectInput;
  },
) {
  const diagnose = createIncidentDiagnoser(database, {
    mcp: input.mcp,
    code: input.code,
    models: input.modelSettings ?? createModelSettingsController(database),
    skills: createSkillController(database),
    connections:
      input.modelConnections ??
      createModelConnections(
        database,
        createOpenBaoModelSecrets(),
        input.signingKey,
        input.modelAllowedOrigins ? [...input.modelAllowedOrigins] : [],
      ),
    ...(input.prepare ? { prepare: input.prepare } : {}),
  });

  const running = new Map<string, AbortController>();
  const pending = new Set<Promise<void>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let sweeping = false;

  async function runProject(projectId: string) {
    if (closed || running.has(projectId)) return;
    const controller = new AbortController();
    running.set(projectId, controller);
    try {
      if (await hasBusyProjectIncidentIn(database.db, projectId)) return;
      const [incident] = await database.db
        .select(incidentColumns)
        .from(monitoringIncident)
        .where(
          and(eq(monitoringIncident.projectId, projectId), eq(monitoringIncident.state, "queued")),
        )
        .orderBy(asc(monitoringIncident.receivedAt), asc(monitoringIncident.id))
        .limit(1);
      if (incident) await diagnose(incident, controller);
    } finally {
      running.delete(projectId);
    }
  }

  function project(projectId: string): Promise<void> {
    if (closed) return Promise.resolve();
    const task = runProject(projectId);
    pending.add(task);
    void task.finally(() => pending.delete(task));
    return task;
  }

  async function sweep(): Promise<boolean> {
    if (closed) return false;
    if (sweeping) return true;
    sweeping = true;
    try {
      const expired = await database.db
        .update(monitoringIncident)
        .set({
          state: "blocked",
          reason: "Diagnosis timed out before completing. No automatic retry was started.",
          ownerToken: null,
          ownerExpiresAt: null,
          settledAt: query<Date>`now()`,
        })
        .where(
          and(
            eq(monitoringIncident.state, "diagnosing"),
            lt(monitoringIncident.startedAt, query`now() - interval '10 minutes'`),
          ),
        )
        .returning({ id: monitoringIncident.id, projectId: monitoringIncident.projectId });
      if (expired.length > 0) {
        await notifyInvalidation(
          database.db,
          expired.flatMap((r) => [
            { projectId: r.projectId, scope: "inbox" as const },
            { projectId: r.projectId, scope: "system" as const },
            { projectId: r.projectId, scope: "inputs" as const },
          ]),
        );
        const journal = createUsageJournal(database);
        for (const item of expired) await journal.abandon(monitoringUsageId(item.id));
      }
      const diagnosing = alias(monitoringIncident, "diagnosing");
      const projects = await database.db
        .selectDistinct({ id: monitoringIncident.projectId })
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.state, "queued"),
            notExists(
              database.db
                .select({ id: diagnosing.id })
                .from(diagnosing)
                .where(
                  and(
                    eq(diagnosing.projectId, monitoringIncident.projectId),
                    eq(diagnosing.state, "diagnosing"),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(monitoringIncident.projectId))
        .limit(50);
      for (const row of projects) {
        void project(row.id).catch(reportFailure("Monitoring project sweep"));
      }
      return expired.length > 0 || projects.length > 0 || running.size > 0;
    } finally {
      sweeping = false;
    }
  }

  return {
    project,
    sweep,
    async pruneRetention(): Promise<boolean> {
      if (closed) return false;
      const pruned = await database.db
        .delete(projectAgentRun)
        .where(
          and(
            eq(projectAgentRun.source, "production"),
            lt(projectAgentRun.createdAt, query`now() - interval '14 days'`),
          ),
        )
        .returning({ projectId: projectAgentRun.projectId });
      if (pruned.length === 0) return false;
      await notifyInvalidation(
        database.db,
        [...new Set(pruned.map((r) => r.projectId))].flatMap((projectId) => [
          { projectId, scope: "agents" as const },
          { projectId, scope: "system" as const },
          { projectId, scope: "inputs" as const },
        ]),
      ).catch(reportFailure("Production trace retention invalidation"));
      return true;
    },
    async recover() {
      await sweep();
    },
    close() {
      closed = true;
      for (const controller of running.values()) controller.abort();
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
  };
}
