import { and, asc, eq, gt, lt, lte, sql as query, type SQL } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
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
  lockMonitoringProjectIn,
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
  let sweepCursor: string | undefined;

  async function runProject(projectId: string) {
    if (closed || running.has(projectId)) return;
    const controller = new AbortController();
    running.set(projectId, controller);
    try {
      const incident = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await lockMonitoringProjectIn(db, projectId);
        if (await hasBusyProjectIncidentIn(db, projectId)) return;
        const [next] = await db
          .select(incidentColumns)
          .from(monitoringIncident)
          .where(
            and(
              eq(monitoringIncident.projectId, projectId),
              eq(monitoringIncident.state, "queued"),
            ),
          )
          .orderBy(asc(monitoringIncident.receivedAt), asc(monitoringIncident.id))
          .limit(1)
          .for("update", { skipLocked: true });
        return next;
      });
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

  const selectSweepProjects = (cursorCondition: SQL | undefined, limit: number) =>
    database.db
      .selectDistinct({ id: monitoringIncident.projectId })
      .from(monitoringIncident)
      .where(and(eq(monitoringIncident.state, "queued"), cursorCondition))
      .orderBy(asc(monitoringIncident.projectId))
      .limit(limit);

  async function sweep(): Promise<boolean> {
    if (closed) return false;
    if (sweeping) return true;
    sweeping = true;
    try {
      const expired = await database.db
        .update(monitoringIncident)
        .set({
          state: "uncertain",
          reason:
            "Diagnosis ownership expired. The provider outcome is unknown; no automatic retry was started.",
          ownerToken: null,
          ownerExpiresAt: null,
          settledAt: query<Date>`now()`,
        })
        .where(
          and(
            eq(monitoringIncident.state, "diagnosing"),
            lt(monitoringIncident.ownerExpiresAt, query`now()`),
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
      const projects = await selectSweepProjects(
        sweepCursor ? gt(monitoringIncident.projectId, sweepCursor) : undefined,
        50,
      );
      if (sweepCursor && projects.length < 50) {
        projects.push(
          ...(await selectSweepProjects(
            lte(monitoringIncident.projectId, sweepCursor),
            50 - projects.length,
          )),
        );
      }
      sweepCursor = projects.at(-1)?.id;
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
