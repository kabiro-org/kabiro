import { and, asc, eq, inArray, lt, notExists, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { monitoringIncident } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { createRequirementRevision } from "#domain/digests";
import { broadcastWorkerGateIn, ensureConversationIn } from "../../agents/conversations/api";
import {
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
  installationPlanningConnection,
} from "../../agents/models/api";
import { knownModelRejection } from "../../agents/models/execution-policy";
import {
  type clarifyProjectInput,
  type InputClarification,
  inputClarification,
} from "../../agents/orchestrator/api";
import { admittedProjectContext } from "../../agents/orchestrator/ticket-context";
import { createSkillController } from "../../agents/skills/api";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal, recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import type { createMCPConnections } from "../mcp/api";
import {
  ACTIVE_INCIDENT_STATES,
  hasProjectDevelopmentAuthorityIn,
  monitoringAuthorityIn,
} from "./authority";

type Database = ReturnType<typeof createDatabase>;
type Incident = {
  id: string;
  projectId: string;
  title: string;
  reference: string | null;
  context: string;
};

const monitoringUsageId = (id: string) => `monitoring:${id}`;
const incidentInvalidations = (projectId: string) =>
  (["inbox", "system", "inputs"] as const).map((scope) => ({ projectId, scope }));

const hasBusyProjectIncidentIn = async (db: DbExecutor, projectId: string) =>
  Boolean(
    (
      await db
        .select({ id: monitoringIncident.id })
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.projectId, projectId),
            eq(monitoringIncident.state, "diagnosing"),
          ),
        )
        .limit(1)
    )[0],
  );

function classifyFailure(cause: unknown): string {
  if (cause instanceof CommandError) return cause.message;
  const known =
    (cause instanceof Error &&
      (cause.name === "ProjectAgentOutputError" || cause.name === "ProjectContextLimitError")) ||
    cause instanceof z.ZodError ||
    knownModelRejection(cause);
  return known
    ? "Input preparation was rejected. No automatic retry was started."
    : "Input preparation failed before completing. No automatic retry was started.";
}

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
  const models = input.modelSettings ?? createModelSettingsController(database);
  const skills = createSkillController(database);
  const connections =
    input.modelConnections ??
    createModelConnections(
      database,
      createOpenBaoModelSecrets(),
      input.modelAllowedOrigins ? [...input.modelAllowedOrigins] : [],
    );

  const running = new Map<string, AbortController>();
  const pending = new Set<Promise<void>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let sweeping = false;

  async function settleFailure(id: string, reason: string) {
    const [settled] = await database.db
      .update(monitoringIncident)
      .set({ state: "blocked", reason: reason.slice(0, 2_000) })
      .where(
        and(
          eq(monitoringIncident.id, id),
          inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
        ),
      )
      .returning({ projectId: monitoringIncident.projectId });
    if (settled) await notifyInvalidation(database.db, incidentInvalidations(settled.projectId));
  }

  async function admitDiagnosis(incident: Incident) {
    try {
      return await database.db.transaction(async (db) => {
        if (await hasBusyProjectIncidentIn(db, incident.projectId)) return null;
        const authority = await monitoringAuthorityIn(database, db, incident.id);
        const [claimed] = await db
          .update(monitoringIncident)
          .set({ state: "diagnosing", startedAt: query<Date>`now()` })
          .where(
            and(eq(monitoringIncident.id, incident.id), eq(monitoringIncident.state, "queued")),
          )
          .returning({ id: monitoringIncident.id });
        if (!claimed) return null;
        const modelId = await models.resolve("planning", db, {
          projectID: incident.projectId,
          userID: authority.userId,
          personal: false,
        });
        const [reference, assigned, codeAccess, projectContext] = await Promise.all([
          connections.reference("planning", db),
          skills.resolveAssignment("planning", db, {
            projectID: incident.projectId,
            userID: authority.userId,
            personal: false,
          }),
          hasProjectDevelopmentAuthorityIn(db, authority.userId, incident.projectId),
          admittedProjectContext(db, incident.projectId, null),
        ]);
        await notifyInvalidation(db, incidentInvalidations(incident.projectId));
        return {
          authority,
          modelId,
          reference,
          skillAssignment: { ...assigned, projectContext, codeAccess },
        };
      });
    } catch (cause) {
      if (isUniqueViolation(cause)) return { kind: "busy" as const };
      if (cause instanceof CommandError) {
        await settleFailure(incident.id, cause.message);
        return { kind: "blocked" as const };
      }
      throw cause;
    }
  }

  async function persistOutcome(incident: Incident, userId: string, result: InputClarification) {
    await database.db.transaction(async (db) => {
      const diagnosingWhere = and(
        eq(monitoringIncident.id, incident.id),
        eq(monitoringIncident.state, "diagnosing"),
      );
      await monitoringAuthorityIn(database, db, incident.id);
      if (result.outcome !== "fix" && result.outcome !== "ticket") {
        const [updated] = await db
          .update(monitoringIncident)
          .set({ state: result.outcome, reason: result.explanation })
          .where(diagnosingWhere)
          .returning({ id: monitoringIncident.id });
        if (!updated)
          throw new CommandError("conflict", "Monitoring result lost execution ownership");
        return notifyInvalidation(db, incidentInvalidations(incident.projectId));
      }
      if (!result.requirements)
        throw new CommandError(
          "conflict",
          "Diagnosis did not establish the monitoring incident and exact application source",
        );
      const ticketId = crypto.randomUUID();
      const revision = createRequirementRevision({
        id: crypto.randomUUID(),
        ticketId,
        ordinal: 1,
        content: result.requirements,
      });
      await insertInitialTicketIn(db, {
        id: ticketId,
        projectId: incident.projectId,
        title: result.title,
        description: `Prepared by the Project Harness from an external Input. Implementation requires approval.\n\n${result.explanation}${incident.reference ? `\n\nSource: ${incident.reference}` : ""}`,
        state: "ready",
        createdBy: userId,
        authoring: {
          id: revision.id,
          canonicalContent: revision.canonicalContent,
          authorKind: "ai",
          meta: { inputDigest: revision.contentDigest },
        },
      });
      await ensureConversationIn(db, incident.projectId, ticketId, userId);
      const [updated] = await db
        .update(monitoringIncident)
        .set({ state: "prepared", ticketId, reason: null })
        .where(diagnosingWhere)
        .returning({ id: monitoringIncident.id });
      if (!updated)
        throw new CommandError("conflict", "Monitoring result lost execution ownership");
      await broadcastWorkerGateIn(db, {
        projectId: incident.projectId,
        ticketId,
        gate: "needs-reply",
        gateKey: `monitoring-prepared:${incident.id}`,
        summary: result.title,
      });
      await notifyInvalidation(db, [
        ...ticketInvalidationEvents({
          projectId: incident.projectId,
          ticketId,
          planning: true,
          conversation: true,
        }),
        { projectId: incident.projectId, scope: "system" },
        { projectId: incident.projectId, scope: "inputs" },
      ]);
    });
  }

  async function scheduleNextQueued(projectId: string) {
    if (closed) return;
    const [more] = await database.db
      .select({ id: monitoringIncident.id })
      .from(monitoringIncident)
      .where(
        and(eq(monitoringIncident.projectId, projectId), eq(monitoringIncident.state, "queued")),
      )
      .limit(1)
      .catch(() => []);
    if (more) void project(projectId);
  }

  async function runProject(projectId: string) {
    if (closed || running.has(projectId)) return;
    const controller = new AbortController();
    running.set(projectId, controller);
    let processed = false;
    try {
      if (await hasBusyProjectIncidentIn(database.db, projectId)) return;
      const [incident] = await database.db
        .select({
          id: monitoringIncident.id,
          projectId: monitoringIncident.projectId,
          title: monitoringIncident.title,
          reference: monitoringIncident.reference,
          context: query<string>`coalesce(${monitoringIncident.context}, '')`,
        })
        .from(monitoringIncident)
        .where(
          and(eq(monitoringIncident.projectId, projectId), eq(monitoringIncident.state, "queued")),
        )
        .orderBy(asc(monitoringIncident.receivedAt), asc(monitoringIncident.id))
        .limit(1);
      if (!incident) return;
      const admitted = await admitDiagnosis(incident);
      if (!admitted || "kind" in admitted) {
        if (admitted && "kind" in admitted && admitted.kind === "blocked") processed = true;
        return;
      }
      processed = true;
      const runSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
      try {
        const { authority } = admitted;
        const connection = admitted.reference
          ? await connections.resolve(admitted.reference.connectionID, admitted.reference.version)
          : installationPlanningConnection();
        if (!input.prepare)
          throw new CommandError("unavailable", "Monitoring input clarification is not configured");
        const result = inputClarification.parse(
          await input.prepare({
            ...authority,
            database,
            title: incident.title,
            context: incident.context,
            modelId: admitted.modelId,
            connection,
            code: input.code,
            mcp: input.mcp,
            skills: await skills.load(admitted.skillAssignment.revisionIds),
            skillAssignment: admitted.skillAssignment,
            signal: runSignal,
            authorize: async () => runSignal.throwIfAborted(),
            usage: recordedModelUsage(database, {
              id: monitoringUsageId(incident.id),
              projectID: incident.projectId,
              userID: authority.userId,
              purpose: "research",
              provider: connection.provider ?? "openai",
              model: admitted.modelId,
            }),
          }),
        );
        await persistOutcome(incident, authority.userId, result);
      } catch (cause) {
        await settleFailure(incident.id, classifyFailure(cause));
      }
    } finally {
      running.delete(projectId);
      if (processed) void scheduleNextQueued(projectId);
    }
  }

  function project(projectId: string): Promise<void> {
    if (closed) return Promise.resolve();
    const task = runProject(projectId);
    pending.add(task);
    void task.finally(() => pending.delete(task));
    return task;
  }

  async function sweep(expireAllDiagnosing = false): Promise<boolean> {
    if (closed) return false;
    if (sweeping) return true;
    sweeping = true;
    try {
      const expired = await database.db
        .update(monitoringIncident)
        .set({
          state: "blocked",
          reason: expireAllDiagnosing
            ? "Diagnosis was interrupted by a restart before completing."
            : "Diagnosis timed out before completing. No automatic retry was started.",
        })
        .where(
          expireAllDiagnosing
            ? eq(monitoringIncident.state, "diagnosing")
            : and(
                eq(monitoringIncident.state, "diagnosing"),
                lt(monitoringIncident.startedAt, query`now() - interval '10 minutes'`),
              ),
        )
        .returning({ id: monitoringIncident.id, projectId: monitoringIncident.projectId });
      if (expired.length) {
        await notifyInvalidation(
          database.db,
          expired.flatMap((r) => incidentInvalidations(r.projectId)),
        );
        const journal = createUsageJournal(database);
        for (const item of expired) await journal.settle(monitoringUsageId(item.id));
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
      for (const row of projects)
        void project(row.id).catch(reportFailure("Monitoring project sweep"));
      return expired.length > 0 || projects.length > 0 || running.size > 0;
    } finally {
      sweeping = false;
    }
  }

  return {
    project,
    sweep: () => sweep(false),
    recover: async () => void (await sweep(true)),
    close() {
      closed = true;
      for (const controller of running.values()) controller.abort();
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
  };
}
