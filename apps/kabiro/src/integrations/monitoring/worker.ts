import { and, asc, eq, inArray, lt, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { monitoringIncident as M } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { canonicalRequirementContent } from "#domain/requirement";
import { ensureConversationIn } from "../../agents/conversations/api";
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
import { ACTIVE_INCIDENT_STATES, monitoringAuthorityIn, monitoringScopes } from "./controller";

type Incident = {
  id: string;
  projectId: string;
  title: string;
  reference: string | null;
  context: string;
};

const usageId = (id: string) => `monitoring:${id}`;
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
      ...projectIds.flatMap((id) => monitoringScopes(id)),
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
      .update(M)
      .set({ state: "blocked", reason: reason.slice(0, 2_000) })
      .where(and(eq(M.id, id), inArray(M.state, [...ACTIVE_INCIDENT_STATES])))
      .returning({ projectId: M.projectId });
    if (row) await notify(database.db, [row.projectId]);
  }

  async function claimNext(projectId: string) {
    let inc: Incident | undefined;
    try {
      return await database.db.transaction(async (db) => {
        [inc] = await db
          .select({
            id: M.id,
            projectId: M.projectId,
            title: M.title,
            reference: M.reference,
            context: query<string>`coalesce(${M.context}, '')`,
          })
          .from(M)
          .where(and(eq(M.projectId, projectId), eq(M.state, "queued")))
          .orderBy(asc(M.receivedAt), asc(M.id))
          .limit(1);
        if (!inc) return null;
        const authority = await monitoringAuthorityIn(database, db, inc.id);
        const [claimed] = await db
          .update(M)
          .set({ state: "diagnosing", startedAt: query<Date>`now()` })
          .where(and(eq(M.id, inc.id), eq(M.state, "queued")))
          .returning({ id: M.id });
        if (!claimed) return null;
        const scope = { projectID: projectId, userID: authority.userId, personal: false };
        const [modelId, reference, assigned, projectContext] = await Promise.all([
          models.resolve("planning", db, scope),
          connections.reference("planning", db),
          skills.resolveAssignment("planning", db, scope),
          admittedProjectContext(db, projectId, null),
        ]);
        await notify(db, [projectId]);
        return {
          inc,
          authority,
          modelId,
          reference,
          loadedSkills: assigned.revisions,
          skillAssignment: {
            revisionIds: assigned.revisionIds,
            projectContext,
            codeAccess: authority.codeAccess,
          },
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
        const ref = inc.reference ? `\n\nSource: ${inc.reference}` : "";
        await insertInitialTicketIn(db, {
          id: ticketId,
          projectId: inc.projectId,
          title: res.title,
          description: `Prepared by the Project Harness from an external Input. Implementation requires approval.\n\n${res.explanation}${ref}`,
          currentContent: canonicalRequirementContent(res.requirements),
          state: "ready",
          createdBy: userId,
        });
        await ensureConversationIn(db, inc.projectId, ticketId, userId);
      }
      const patch =
        res.outcome === "fix" || res.outcome === "ticket"
          ? { state: "prepared" as const, ticketId, reason: null }
          : { state: res.outcome, reason: res.explanation };
      const [updated] = await db
        .update(M)
        .set(patch)
        .where(and(eq(M.id, inc.id), eq(M.state, "diagnosing")))
        .returning({ id: M.id });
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
        const { inc, authority, modelId, reference, loadedSkills, skillAssignment } = admitted;
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(600_000)]);
        try {
          if (!input.prepare)
            throw new CommandError(
              "unavailable",
              "Monitoring input clarification is not configured",
            );
          const connection = reference
            ? await connections.resolve(reference.connectionID)
            : await installationPlanningConnection();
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
        .update(M)
        .set({
          state: "blocked",
          reason: expireAll
            ? "Diagnosis was interrupted by a restart before completing."
            : "Diagnosis timed out before completing. No automatic retry was started.",
        })
        .where(
          and(
            eq(M.state, "diagnosing"),
            ...(expireAll ? [] : [lt(M.startedAt, query`now() - interval '10 minutes'`)]),
          ),
        )
        .returning({ id: M.id, projectId: M.projectId });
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
      const projects = await database.db
        .selectDistinct({ id: M.projectId })
        .from(M)
        .where(eq(M.state, "queued"))
        .orderBy(asc(M.projectId))
        .limit(50);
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
