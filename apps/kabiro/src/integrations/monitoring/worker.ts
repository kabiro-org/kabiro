import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  lt,
  lte,
  notExists,
  notInArray,
  sql as query,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  changeCommitOperation,
  change as changeTable,
  monitoringIncident,
  operation as operationTable,
  projectAgentRun,
  ticket,
} from "#db/schema";
import { lockChangeWriterIn } from "../../platform/access/change-writer";
import type { createAgentController } from "../../agents/agent/api";
import type { createChangeController } from "../../coding/change/api";
import { CommandError } from "../../shared/command-error";
import {
  type BroadcastPhraser,
  broadcastWorkerGateForChangeIn,
} from "../../agents/conversations/api";
import type { createDeliveryController } from "../../coding/delivery/api";
import { reportFailure } from "../../platform/server/failure-log";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import type { createMCPConnections } from "../mcp/api";
import {
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../../agents/models/api";
import type { clarifyProjectInput } from "../../agents/project-agent/api";
import { createSkillController } from "../../agents/skills/api";
import { createUsageJournal } from "../../platform/usage/api";
import { monitoringAuthorityIn } from "./authority";
import type { diagnoseMonitoringIncident } from "./diagnosis";
import { createIncidentDiagnoser } from "./worker-diagnose";
import {
  type Database,
  hasBusyProjectIncidentIn,
  type Incident,
  incidentColumns,
  lockMonitoringProjectIn,
  monitoringUsageId,
  settleIncidentFailure,
} from "./worker-state";

const SWEEPABLE_INCIDENT_STATES = ["queued", "implementing"] as const;

type AutofixDeps = {
  changes: Pick<ReturnType<typeof createChangeController>, "start">;
  agent: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
  delivery: Pick<ReturnType<typeof createDeliveryController>, "get" | "approve">;
  broadcastPhraser?: BroadcastPhraser;
};

function isCurrentIncompleteReview(
  delivery: Record<string, unknown> | null | undefined,
): string | null {
  const reviewId = delivery?.["reviewId"];
  if (
    typeof reviewId === "string" &&
    delivery?.["reviewState"] === "incomplete" &&
    delivery["reviewCurrent"] === true
  )
    return reviewId;
  return null;
}

function isReadyForAutoApproval(delivery: Record<string, unknown> | null | undefined): boolean {
  return (
    delivery?.["verificationState"] === "succeeded" &&
    delivery["reviewState"] === "passed" &&
    !delivery["approvedAt"] &&
    !Number(delivery["openReviewThreads"])
  );
}

async function markIncidentDelivered(database: Database, id: string): Promise<void> {
  await database.db
    .update(monitoringIncident)
    .set({ state: "delivered", reason: null, settledAt: query<Date>`now()` })
    .where(and(eq(monitoringIncident.id, id), eq(monitoringIncident.state, "implementing")));
}

async function expireStaleDiagnoses(database: Database): Promise<{ id: string }[]> {
  return database.db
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
    .returning({ id: monitoringIncident.id });
}

function createIncidentAutofix(database: Database, deps: AutofixDeps) {
  async function commission(incident: Incident) {
    if (!incident.ticketId || !incident.diagnosis) return;
    const authority = await database.client.begin((sql) =>
      monitoringAuthorityIn(database, sql, incident.id),
    );
    const [revision] = await database.db
      .select({ id: ticket.approvedRequirementRevisionId })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, incident.ticketId),
          eq(ticket.approvedMonitoringIncidentId, incident.id),
          eq(ticket.approvedMonitoringPolicyId, authority.policyId),
        ),
      );
    if (!revision?.id)
      throw new CommandError("conflict", "Autofix requirements are no longer current");
    const baseSha = incident.diagnosis.code[0]?.commitSha;
    if (!baseSha)
      throw new CommandError("conflict", "Autofix diagnosis has no exact application source");
    await deps.changes.start(incident.ticketId, authority.userId, {
      commandID: incident.id,
      revisionID: revision.id,
      expectedBaseSHA: baseSha,
      admitBuild: (sql, changeId) =>
        deps.agent.admitStartIn(sql, changeId, authority.userId, incident.id),
    });
  }

  async function blockIncompleteReview(incidentId: string, changeId: string, reviewId: string) {
    // Share admission's writer lock before rechecking the exact completed
    // review. A newer candidate or continuation keeps its own authority.
    await database.client.begin(async (sql) => {
      const writer = await lockChangeWriterIn(sql, changeId);
      if (!writer.available || writer.state === "human" || writer.state === "handoff") return;
      const db = drizzleTransaction(sql);
      const latestReview = alias(candidateReview, "latest_review");
      const updated = await db
        .update(monitoringIncident)
        .set({
          state: "blocked",
          reason:
            "Independent review is incomplete. The retained Change requires a human decision before retrying review or continuing Build.",
          ownerToken: null,
          ownerExpiresAt: null,
          settledAt: query<Date>`now()`,
        })
        .where(
          and(
            eq(monitoringIncident.id, incidentId),
            eq(monitoringIncident.state, "implementing"),
            exists(
              db
                .select({ id: candidateReview.id })
                .from(candidateReview)
                .innerJoin(agentTurn, eq(agentTurn.id, candidateReview.turnId))
                .where(
                  and(
                    eq(candidateReview.id, reviewId),
                    eq(candidateReview.changeId, changeId),
                    eq(candidateReview.state, "incomplete"),
                    eq(agentTurn.state, "completed"),
                    eq(
                      candidateReview.turnId,
                      db
                        .select({ id: agentTurn.id })
                        .from(agentTurn)
                        .where(eq(agentTurn.changeId, candidateReview.changeId))
                        .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
                        .limit(1),
                    ),
                    eq(
                      candidateReview.id,
                      db
                        .select({ id: latestReview.id })
                        .from(latestReview)
                        .where(eq(latestReview.verificationId, candidateReview.verificationId))
                        .orderBy(desc(latestReview.ordinal))
                        .limit(1),
                    ),
                    eq(
                      candidateReview.commitSha,
                      db
                        .select({ commitSha: changeCommitOperation.commitSha })
                        .from(changeCommitOperation)
                        .where(
                          and(
                            eq(changeCommitOperation.changeId, candidateReview.changeId),
                            eq(changeCommitOperation.state, "succeeded"),
                          ),
                        )
                        .orderBy(desc(changeCommitOperation.sequence))
                        .limit(1),
                    ),
                    notExists(
                      db
                        .select({ id: agentTurn.id })
                        .from(agentTurn)
                        .where(
                          and(
                            eq(agentTurn.changeId, candidateReview.changeId),
                            inArray(agentTurn.state, [
                              "pending",
                              "dispatching",
                              "running",
                              "uncertain",
                            ]),
                          ),
                        ),
                    ),
                    notExists(
                      db
                        .select({ id: changeCommitOperation.id })
                        .from(changeCommitOperation)
                        .where(
                          and(
                            eq(changeCommitOperation.changeId, candidateReview.changeId),
                            notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
                          ),
                        ),
                    ),
                    notExists(
                      db
                        .select({ id: operationTable.id })
                        .from(operationTable)
                        .where(
                          and(
                            eq(operationTable.kind, "delivery.merge"),
                            eq(operationTable.scopeType, "change"),
                            eq(
                              operationTable.scopeId,
                              query<string>`${candidateReview.changeId}::text`,
                            ),
                            query`${operationTable.result}->>'mergeSha' IS NOT NULL`,
                          ),
                        ),
                    ),
                  ),
                ),
            ),
          ),
        )
        .returning({ id: monitoringIncident.id });
      if (updated.length > 0) {
        await broadcastWorkerGateForChangeIn(
          sql,
          {
            changeId,
            gate: "blocked",
            gateKey: `monitoring-blocked:${incidentId}:${reviewId}`,
            summary: "Independent review is incomplete — needs a human decision.",
          },
          deps.broadcastPhraser,
        );
      }
    });
  }

  async function checkAuthorityOrSettle(incidentId: string): Promise<boolean> {
    try {
      await database.client.begin((sql) => monitoringAuthorityIn(database, sql, incidentId));
      return true;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      await settleIncidentFailure(database, incidentId, cause.message);
      // Native execution observes the revoked turn authority and stops its
      // exact owner. A stale worker must not stop a newer human's Change turn.
      return false;
    }
  }

  return async function advanceImplementation(incident: Incident) {
    if (!incident.ticketId) return;
    const [change] = await database.db
      .select({
        id: changeTable.id,
        state: changeTable.state,
        humanWork: exists(
          database.db
            .select({ id: agentTurn.id })
            .from(agentTurn)
            .where(
              and(
                eq(agentTurn.changeId, changeTable.id),
                eq(query<string>`${agentTurn.input}->>'kind'`, "change-prompt"),
              ),
            ),
        ),
      })
      .from(changeTable)
      .where(eq(changeTable.ticketId, incident.ticketId));
    if (!change) {
      await commission(incident);
      return;
    }
    const delivery = await deps.delivery.get(change.id);
    if (change.state === "delivered") {
      await markIncidentDelivered(database, incident.id);
      return;
    }
    // An accepted merge is irreversible. Revocation does not abandon its
    // recorded promotion/cleanup or pretend that the default branch did not move.
    if (delivery?.["mergedCommitSha"]) return;
    if (delivery?.["mergeState"] === "failed") {
      await settleIncidentFailure(
        database,
        incident.id,
        "Automatic merge was not confirmed. The retained Change requires a human decision.",
      );
      return;
    }
    if (!(await checkAuthorityOrSettle(incident.id))) return;
    if (change.humanWork || ["failed", "cancelled", "cancelling"].includes(change.state)) {
      await settleIncidentFailure(
        database,
        incident.id,
        change.humanWork
          ? "A human took over this Change. Automatic Delivery is disabled."
          : "Autofix stopped. The retained Ticket and source require a human decision.",
      );
      return;
    }
    if (change.state === "branch-pending" || change.state === "starting") return;
    const incompleteReviewId = isCurrentIncompleteReview(delivery);
    if (incompleteReviewId) {
      await blockIncompleteReview(incident.id, change.id, incompleteReviewId);
      return;
    }
    if (isReadyForAutoApproval(delivery)) {
      const authority = await database.client.begin((sql) =>
        monitoringAuthorityIn(database, sql, incident.id),
      );
      await deps.delivery.approve(change.id, authority.userId, incident.id);
    }
  };
}

export function createMonitoringWorker(
  database: Database,
  input: {
    mcp: ReturnType<typeof createMCPConnections>;
    code: Pick<ReturnType<typeof createKnowledgeController>, "codePaths" | "code">;
    changes: Pick<ReturnType<typeof createChangeController>, "start">;
    agent: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
    delivery: Pick<ReturnType<typeof createDeliveryController>, "get" | "approve">;
    signingKey: string;
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    broadcastPhraser?: BroadcastPhraser;
    // Controlled controller tests replace inference, never production engines.
    diagnose?: typeof diagnoseMonitoringIncident;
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
    ...(input.diagnose ? { diagnose: input.diagnose } : {}),
    ...(input.prepare ? { prepare: input.prepare } : {}),
    ...(input.broadcastPhraser ? { broadcastPhraser: input.broadcastPhraser } : {}),
  });
  const advanceImplementation = createIncidentAutofix(database, {
    changes: input.changes,
    agent: input.agent,
    delivery: input.delivery,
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
      const [active] = await database.db
        .select(incidentColumns)
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.projectId, projectId),
            eq(monitoringIncident.state, "implementing"),
          ),
        )
        .orderBy(asc(monitoringIncident.receivedAt), asc(monitoringIncident.id))
        .limit(1);
      if (active) {
        try {
          await advanceImplementation(active);
        } catch (cause) {
          if (cause instanceof CommandError)
            await settleIncidentFailure(database, active.id, cause.message);
          else throw cause;
        }
        return;
      }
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
      .where(
        and(inArray(monitoringIncident.state, [...SWEEPABLE_INCIDENT_STATES]), cursorCondition),
      )
      .orderBy(asc(monitoringIncident.projectId))
      .limit(limit);
  }

  async function sweep() {
    if (closed || sweeping) return;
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
        await database.db
          .delete(projectAgentRun)
          .where(
            and(
              eq(projectAgentRun.source, "production"),
              lt(projectAgentRun.createdAt, query`now() - interval '14 days'`),
            ),
          )
          .catch(reportFailure("Production trace retention cleanup"));
      }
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
