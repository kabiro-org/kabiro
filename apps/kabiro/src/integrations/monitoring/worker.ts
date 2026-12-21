import { and, eq, inArray, lt, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { monitoringIncident } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { createRequirementRevision } from "#domain/digests";
import { broadcastWorkerGateIn, ensureConversationIn } from "../../agents/conversations/api";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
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

type Incident = {
  id: string;
  projectId: string;
  title: string;
  reference: string | null;
  context: string;
};

const usageId = (id: string) => `monitoring:${id}`;
const scopes = (projectId: string) =>
  (["inbox", "system", "inputs"] as const).map((scope) => ({ projectId, scope }));
const failureReason = (c: unknown) =>
  c instanceof CommandError
    ? c.message
    : (c instanceof Error && /Project(?:AgentOutput|ContextLimit)Error/.test(c.name)) ||
        c instanceof z.ZodError ||
        knownModelRejection(c)
      ? "Input preparation was rejected. No automatic retry was started."
      : "Input preparation failed before completing. No automatic retry was started.";

export function createMonitoringWorker(
  database: ReturnType<typeof createDatabase>,
  input: {
    mcp: ReturnType<typeof createMCPConnections>;
    code: Pick<ReturnType<typeof createKnowledgeController>, "codePaths" | "code">;
    signingKey?: string;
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
    createDefaultModelConnections(database, {
      ...(input.modelAllowedOrigins && { allowedOrigins: input.modelAllowedOrigins }),
    });
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  let sweepRun: Promise<boolean> | undefined;
  let closing: Promise<void> | undefined;

  const notify = (db: DbExecutor, projectIds: string[], ticketId?: string) =>
    notifyInvalidation(db, [
      ...projectIds.flatMap(scopes),
      ...(ticketId && projectIds[0]
        ? ticketInvalidationEvents({
            projectId: projectIds[0],
            ticketId,
            planning: true,
            conversation: true,
          })
        : []),
    ]);

  async function blockIncident(id: string, reason: string) {
    const [row] = await database.db
      .update(monitoringIncident)
      .set({ state: "blocked", reason: reason.slice(0, 2_000) })
      .where(
        and(
          eq(monitoringIncident.id, id),
          inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
        ),
      )
      .returning({ projectId: monitoringIncident.projectId });
    if (row) await notify(database.db, [row.projectId]);
  }

  async function claimNext(projectId: string) {
    let inc: Incident | undefined;
    try {
      return await database.db.transaction(async (db) => {
        [inc] = await db.execute<Incident>(query`
          SELECT id, project_id AS "projectId", title, reference, coalesce(context, '') AS context
          FROM kabiro.monitoring_incident WHERE project_id = ${projectId} AND state = 'queued'
            AND NOT EXISTS (SELECT 1 FROM kabiro.monitoring_incident WHERE project_id = ${projectId} AND state = 'diagnosing')
          ORDER BY received_at ASC, id ASC LIMIT 1`);
        if (!inc) return null;
        const authority = await monitoringAuthorityIn(database, db, inc.id);
        const [claimed] = await db
          .update(monitoringIncident)
          .set({ state: "diagnosing", startedAt: query<Date>`now()` })
          .where(and(eq(monitoringIncident.id, inc.id), eq(monitoringIncident.state, "queued")))
          .returning({ id: monitoringIncident.id });
        if (!claimed) return null;
        const scope = { projectID: projectId, userID: authority.userId, personal: false };
        const [modelId, reference, assigned, codeAccess, projectContext] = await Promise.all([
          models.resolve("planning", db, scope),
          connections.reference("planning", db),
          skills.resolveAssignment("planning", db, scope),
          hasProjectDevelopmentAuthorityIn(db, authority.userId, projectId),
          admittedProjectContext(db, projectId, null),
        ]);
        await notify(db, [projectId]);
        return {
          inc,
          authority,
          modelId,
          reference,
          skillAssignment: { ...assigned, projectContext, codeAccess },
        };
      });
    } catch (cause) {
      if (isUniqueViolation(cause)) return null;
      if (cause instanceof CommandError && inc) {
        await blockIncident(inc.id, cause.message);
        return "blocked" as const;
      }
      throw cause;
    }
  }

  async function persistOutcome(inc: Incident, userId: string, res: InputClarification) {
    await database.db.transaction(async (db) => {
      await monitoringAuthorityIn(database, db, inc.id);
      let ticketId: string | undefined;
      if (res.outcome === "fix" || res.outcome === "ticket") {
        if (!res.requirements)
          throw new CommandError(
            "conflict",
            "Diagnosis did not establish the monitoring incident and exact application source",
          );
        ticketId = crypto.randomUUID();
        const rev = createRequirementRevision({
          id: crypto.randomUUID(),
          ticketId,
          ordinal: 1,
          content: res.requirements,
        });
        await insertInitialTicketIn(db, {
          id: ticketId,
          projectId: inc.projectId,
          title: res.title,
          description: `Prepared by the Project Harness from an external Input. Implementation requires approval.\n\n${res.explanation}${inc.reference ? `\n\nSource: ${inc.reference}` : ""}`,
          state: "ready",
          createdBy: userId,
          authoring: {
            id: rev.id,
            canonicalContent: rev.canonicalContent,
            authorKind: "ai",
            meta: { inputDigest: rev.contentDigest },
          },
        });
        await ensureConversationIn(db, inc.projectId, ticketId, userId);
        await broadcastWorkerGateIn(db, {
          projectId: inc.projectId,
          ticketId,
          gate: "needs-reply",
          gateKey: `monitoring-prepared:${inc.id}`,
          summary: res.title,
        });
      }
      const patch =
        res.outcome === "fix" || res.outcome === "ticket"
          ? { state: "prepared" as const, ticketId, reason: null }
          : { state: res.outcome, reason: res.explanation };
      const [updated] = await db
        .update(monitoringIncident)
        .set(patch)
        .where(and(eq(monitoringIncident.id, inc.id), eq(monitoringIncident.state, "diagnosing")))
        .returning({ id: monitoringIncident.id });
      if (!updated)
        throw new CommandError("conflict", "Monitoring result lost execution ownership");
      await notify(db, [inc.projectId], ticketId);
    });
  }

  function project(projectId: string): Promise<void> {
    if (closing || running.has(projectId)) return Promise.resolve();
    const abort = new AbortController();
    const done = (async () => {
      while (!closing) {
        const admitted = await claimNext(projectId);
        if (!admitted) break;
        if (admitted === "blocked") continue;
        const { inc, authority, modelId, reference, skillAssignment } = admitted;
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(600_000)]);
        try {
          if (!input.prepare)
            throw new CommandError(
              "unavailable",
              "Monitoring input clarification is not configured",
            );
          const [connection, loadedSkills] = await Promise.all([
            reference
              ? connections.resolve(reference.connectionID)
              : installationPlanningConnection(),
            skills.load(skillAssignment.revisionIds),
          ]);
          const result = inputClarification.parse(
            await input.prepare({
              ...authority,
              database,
              title: inc.title,
              context: inc.context,
              modelId,
              connection,
              code: input.code,
              mcp: input.mcp,
              skills: loadedSkills,
              skillAssignment,
              signal,
              authorize: async () => signal.throwIfAborted(),
              usage: recordedModelUsage(database, {
                id: usageId(inc.id),
                projectID: projectId,
                userID: authority.userId,
                purpose: "research",
                provider: connection.provider ?? "openai",
                model: modelId,
              }),
            }),
          );
          await persistOutcome(inc, authority.userId, result);
        } catch (cause) {
          await blockIncident(inc.id, failureReason(cause));
        }
      }
    })().finally(() => running.delete(projectId));
    running.set(projectId, { abort, done });
    return done;
  }

  function sweep(expireAll = false): Promise<boolean> {
    if (closing) return Promise.resolve(false);
    if (sweepRun) return Promise.resolve(true);
    sweepRun = (async () => {
      const expired = await database.db
        .update(monitoringIncident)
        .set({
          state: "blocked",
          reason: expireAll
            ? "Diagnosis was interrupted by a restart before completing."
            : "Diagnosis timed out before completing. No automatic retry was started.",
        })
        .where(
          and(
            eq(monitoringIncident.state, "diagnosing"),
            ...(expireAll
              ? []
              : [lt(monitoringIncident.startedAt, query`now() - interval '10 minutes'`)]),
          ),
        )
        .returning({ id: monitoringIncident.id, projectId: monitoringIncident.projectId });
      if (expired.length) {
        const journal = createUsageJournal(database);
        await Promise.all([
          notify(
            database.db,
            expired.map((r) => r.projectId),
          ),
          ...expired.map((item) => journal.settle(usageId(item.id))),
        ]);
      }
      const projects = await database.db.execute<{ id: string }>(query`
        SELECT DISTINCT q.project_id AS id FROM kabiro.monitoring_incident q
        WHERE q.state = 'queued' AND NOT EXISTS (
          SELECT 1 FROM kabiro.monitoring_incident d WHERE d.project_id = q.project_id AND d.state = 'diagnosing'
        ) ORDER BY q.project_id ASC LIMIT 50`);
      for (const row of projects)
        void project(row.id).catch(reportFailure("Monitoring project sweep"));
      return expired.length > 0 || projects.length > 0 || running.size > 0;
    })().finally(() => {
      sweepRun = undefined;
    });
    return sweepRun;
  }

  return {
    project,
    sweep: () => sweep(false),
    recover: async () => void (await sweep(true)),
    close() {
      for (const item of running.values()) item.abort.abort();
      closing ??= Promise.allSettled([...running.values()].map((i) => i.done)).then(() => {});
      return closing;
    },
  };
}
