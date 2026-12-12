import { and, asc, eq, gt, lt, lte, type SQL, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { monitoringIncident, projectAgentRun } from "#db/schema";
import type { createAgentController } from "../../agents/agent/api";
import type { BroadcastPhraser } from "../../agents/conversations/api";
import {
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../../agents/models/api";
import type { clarifyProjectInput } from "../../agents/orchestrator/api";
import { createSkillController } from "../../agents/skills/api";
import type { createChangeController } from "../../coding/change/api";
import type { createDeliveryController } from "../../coding/delivery/api";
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

async function expireStaleDiagnoses(database: Database): Promise<{ id: string }[]> {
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
      expired.flatMap((row) => [
        { projectId: row.projectId, scope: "inbox" as const },
        { projectId: row.projectId, scope: "system" as const },
        { projectId: row.projectId, scope: "inputs" as const },
      ]),
    );
  }
  return expired;
}

export function createMonitoringWorker(
  database: Database,
  input: {
    mcp: ReturnType<typeof createMCPConnections>;
    code: Pick<ReturnType<typeof createKnowledgeController>, "codePaths" | "code">;
    changes?: Pick<ReturnType<typeof createChangeController>, "start">;
    agent?: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
    delivery?: Pick<ReturnType<typeof createDeliveryController>, "get" | "approve">;
    signingKey: string;
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    broadcastPhraser?: BroadcastPhraser;
    // Controlled controller tests replace inference, never production engines.
    prepare?: typeof clarifyProjectInput;
  },
) {
  const models = input.modelSettings ?? createModelSettingsController(database);
  const skills = createSkillController(database);
  const allowedOrigins = input.modelAllowedOrigins
    ? [...input.modelAllowedOrigins]
    : (process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
        ?.split(",")
        .map((value) => value.trim())
        .filter(Boolean) ?? []);
  const connections =
    input.modelConnections ??
    createModelConnections(database, createOpenBaoModelSecrets(), input.signingKey, allowedOrigins);
  const diagnose = createIncidentDiagnoser(database, {
    mcp: input.mcp,
    code: input.code,
    models,
    skills,
    connections,
    ...(input.prepare ? { prepare: input.prepare } : {}),
    ...(input.broadcastPhraser ? { broadcastPhraser: input.broadcastPhraser } : {}),
  });

  const running = new Map<string, AbortController>();
  const pending = new Set<Promise<void>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let sweeping = false;
  let sweepCursor: string | undefined;
  let lastOtelPruneAt = 0;

  function project(projectId: string): Promise<void> {
    if (closed) return Promise.resolve();
    const task = runProject(projectId);
    pending.add(task);
    const settled = () => {
      pending.delete(task);
    };
    void task.then(settled, settled);
    return task;
  }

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
        // Claim is persisted in diagnose before the first provider request.
        return next;
      });
      if (incident) await diagnose(incident, controller);
    } finally {
      running.delete(projectId);
    }
  }

  function selectSweepProjects(cursorCondition: SQL | undefined, limit: number) {
    return database.db
      .selectDistinct({ id: monitoringIncident.projectId })
      .from(monitoringIncident)
      .where(and(eq(monitoringIncident.state, "queued"), cursorCondition))
      .orderBy(asc(monitoringIncident.projectId))
      .limit(limit);
  }

  async function sweep(): Promise<boolean> {
    if (closed) return false;
    if (sweeping) return true;
    sweeping = true;
    try {
      const expired = await expireStaleDiagnoses(database);
      for (const item of expired)
        await createUsageJournal(database).abandon(monitoringUsageId(item.id));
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
      // Advance past busy owners too, otherwise a persistent prefix starves the tail.
      sweepCursor = projects.at(-1)?.id;
      for (const row of projects)
        void project(row.id).catch(reportFailure("Monitoring project sweep"));

      // Enforce 14-day retention on production OpenTelemetry traces every ~10 minutes.
      const now = Date.now();
      if (now - lastOtelPruneAt >= 10 * 60_000) {
        lastOtelPruneAt = now;
        const pruned = await database.db
          .delete(projectAgentRun)
          .where(
            and(
              eq(projectAgentRun.source, "production"),
              lt(projectAgentRun.createdAt, query`now() - interval '14 days'`),
            ),
          )
          .returning({ projectId: projectAgentRun.projectId })
          .catch((cause) => {
            reportFailure("Production trace retention cleanup")(cause);
            return [];
          });
        if (pruned.length > 0) {
          await notifyInvalidation(
            database.db,
            pruned.flatMap((row) => [
              { projectId: row.projectId, scope: "agents" as const },
              { projectId: row.projectId, scope: "system" as const },
              { projectId: row.projectId, scope: "inputs" as const },
            ]),
          ).catch(reportFailure("Production trace retention invalidation"));
        }
      }
      return expired.length > 0 || projects.length > 0 || running.size > 0;
    } finally {
      sweeping = false;
    }
  }

  return {
    project,
    sweep,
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
