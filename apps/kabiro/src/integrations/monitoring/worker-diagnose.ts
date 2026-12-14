import { and, eq, gt, inArray, sql as query } from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  monitoringIncident,
  project,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import { createRequirementRevision } from "#domain/digests";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import type {
  createModelConnections,
  createModelSettingsController,
} from "../../agents/models/api";
import { knownModelRejection } from "../../agents/models/execution-policy";
import { installationPlanningConnection } from "../../agents/models/resolver";
import {
  admittedProjectContext,
  clarifyProjectInput,
  type InputClarification,
  inputClarification,
  ProjectAgentOutputError,
  ProjectContextLimitError,
} from "../../agents/orchestrator/api";
import type { createSkillController } from "../../agents/skills/api";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import { readTextBlob } from "../../platform/storage/objects";
import { assertSpendingBudgetIn } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import type { createMCPConnections } from "../mcp/api";
import {
  ACTIVE_INCIDENT_STATES,
  hasProjectDevelopmentAuthorityIn,
  monitoringAuthorityIn,
} from "./authority";

class MonitoringDiagnosisError extends Error {
  constructor() {
    super("Diagnosis did not establish the monitoring incident and exact application source");
    this.name = "MonitoringDiagnosisError";
  }
}

export type Database = ReturnType<typeof createDatabase>;
export type TransactionDb = ReturnType<typeof drizzleTransaction>;
export type Incident = {
  id: string;
  projectId: string;
  title: string;
  reference: string | null;
  context: string;
};

type IncidentState =
  | "queued"
  | "diagnosing"
  | "insufficient-context"
  | "not-application-defect"
  | "prepared"
  | "blocked"
  | "uncertain";

type DiagnosisDeps = {
  mcp: ReturnType<typeof createMCPConnections>;
  code: Pick<ReturnType<typeof createKnowledgeController>, "codePaths" | "code">;
  models: ReturnType<typeof createModelSettingsController>;
  skills: ReturnType<typeof createSkillController>;
  connections: ReturnType<typeof createModelConnections>;
  prepare?: typeof clarifyProjectInput;
};

export const incidentColumns = {
  id: monitoringIncident.id,
  projectId: monitoringIncident.projectId,
  title: monitoringIncident.title,
  reference: monitoringIncident.reference,
  context: query<string>`coalesce(${monitoringIncident.meta}->>'context', '')`,
};

export const monitoringUsageId = (id: string) => `monitoring:${id}`;

const incidentInvalidations = (projectId: string) => [
  { projectId, scope: "inbox" as const },
  { projectId, scope: "system" as const },
  { projectId, scope: "inputs" as const },
];

export async function lockMonitoringProjectIn(db: TransactionDb, projectId: string): Promise<void> {
  await db
    .select({ id: project.id })
    .from(project)
    .where(eq(project.id, projectId))
    .for("no key update");
}

export async function hasBusyProjectIncidentIn(
  db: TransactionDb,
  projectId: string,
): Promise<boolean> {
  const [busy] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(eq(monitoringIncident.projectId, projectId), eq(monitoringIncident.state, "diagnosing")),
    )
    .limit(1);
  return Boolean(busy);
}

async function requireOwnedDiagnosingIncidentIn(
  db: TransactionDb,
  incidentId: string,
  token: string,
  lostMessage: string,
): Promise<void> {
  const [owned] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        eq(monitoringIncident.state, "diagnosing"),
        eq(monitoringIncident.ownerToken, token),
        gt(monitoringIncident.ownerExpiresAt, query`now()`),
      ),
    )
    .for("update");
  if (!owned) throw new CommandError("conflict", lostMessage);
}

async function settleIncidentFailure(
  database: Database,
  id: string,
  reason: string,
  state: "blocked" | "uncertain" = "blocked",
  options: { token?: string; allowedFrom?: readonly IncidentState[] } = {},
): Promise<void> {
  const [settled] = await database.db
    .update(monitoringIncident)
    .set({
      state,
      reason: reason.slice(0, 2_000),
      ownerToken: null,
      ownerExpiresAt: null,
      settledAt: query<Date>`now()`,
    })
    .where(
      and(
        eq(monitoringIncident.id, id),
        inArray(monitoringIncident.state, [...(options.allowedFrom ?? ACTIVE_INCIDENT_STATES)]),
        options.token === undefined ? undefined : eq(monitoringIncident.ownerToken, options.token),
      ),
    )
    .returning({ projectId: monitoringIncident.projectId });
  if (settled) await notifyInvalidation(database.db, incidentInvalidations(settled.projectId));
}

function classifyDiagnosisFailure(cause: unknown): {
  state: "blocked" | "uncertain";
  message: string;
} {
  if (cause instanceof CommandError || cause instanceof MonitoringDiagnosisError) {
    return { state: "blocked", message: cause.message };
  }
  const known =
    cause instanceof ProjectAgentOutputError ||
    cause instanceof ProjectContextLimitError ||
    cause instanceof z.ZodError ||
    knownModelRejection(cause);
  return {
    state: known ? "blocked" : "uncertain",
    message: known
      ? "Input preparation was rejected. No automatic retry was started."
      : "Input preparation outcome is uncertain. No automatic retry was started.",
  };
}

async function insertClarifiedTicketIn(
  db: TransactionDb,
  incident: Incident,
  result: InputClarification,
  userId: string,
): Promise<string> {
  if (!result.requirements) throw new MonitoringDiagnosisError();
  const ticketId = crypto.randomUUID();
  const revision = createRequirementRevision({
    id: crypto.randomUUID(),
    ticketId,
    ordinal: 1,
    content: result.requirements,
  });
  const description = `Prepared by the Project Harness from an external Input. Implementation requires approval.\n\n${result.explanation}${incident.reference ? `\n\nSource: ${incident.reference}` : ""}`;
  const docRevisionId = crypto.randomUUID();
  await db.insert(ticket).values({
    id: ticketId,
    projectId: incident.projectId,
    title: result.title,
    description,
    state: "ready",
    createdBy: userId,
  });
  await db.insert(ticketRevision).values([
    {
      id: revision.id,
      ticketId,
      kind: "requirement",
      ordinal: 1,
      canonicalContent: revision.canonicalContent,
      contentDigest: revision.contentDigest,
      createdBy: userId,
    },
    {
      id: docRevisionId,
      ticketId,
      kind: "document",
      ordinal: 1,
      canonicalContent: revision.canonicalContent,
      contentDigest: revision.contentDigest,
      requirementRevisionId: revision.id,
      createdBy: userId,
      authorKind: "ai",
      meta: { title: result.title, description, inputDigest: revision.contentDigest },
    },
  ]);
  for (const ref of [
    { kind: "ticket" as const, referenceId: ticketId, content: description },
    { kind: "requirement" as const, referenceId: revision.id, content: revision.canonicalContent },
    {
      kind: "ticket" as const,
      referenceId: docRevisionId,
      content: `${description}\n${revision.canonicalContent}`,
    },
  ]) {
    await bindAttachmentReferencesIn(db, {
      projectId: incident.projectId,
      actorId: userId,
      shared: true,
      ...ref,
    });
  }
  await db.insert(ticketConversation).values({
    id: crypto.randomUUID(),
    projectId: incident.projectId,
    ticketId,
    mode: "plan",
    createdBy: userId,
  });
  return ticketId;
}

export function createIncidentDiagnoser(database: Database, deps: DiagnosisDeps) {
  async function admitDiagnosis(incident: Incident, token: string) {
    try {
      return await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await lockMonitoringProjectIn(db, incident.projectId);
        if (await hasBusyProjectIncidentIn(db, incident.projectId)) return null;
        const authority = await monitoringAuthorityIn(database, sql, incident.id);
        const [locked] = await db
          .select({ id: monitoringIncident.id })
          .from(monitoringIncident)
          .where(
            and(eq(monitoringIncident.id, incident.id), eq(monitoringIncident.state, "queued")),
          )
          .for("update");
        if (!locked) return null;
        const modelId = await deps.models.resolve("planning", sql, {
          projectID: incident.projectId,
          userID: authority.userId,
          personal: false,
        });
        const reference = await deps.connections.reference("planning", sql);
        await assertSpendingBudgetIn(database, sql, {
          projectID: incident.projectId,
          userID: null,
          purpose: "research",
          modelID: modelId,
          modelConnection: reference ?? undefined,
        });
        const [assigned, codeAccess, projectContext] = await Promise.all([
          deps.skills.resolveAssignment("planning", sql, {
            projectID: incident.projectId,
            userID: authority.userId,
            personal: false,
          }),
          hasProjectDevelopmentAuthorityIn(sql, authority.userId, incident.projectId),
          admittedProjectContext(sql, incident.projectId, null),
        ]);
        const skillAssignment = { ...assigned, projectContext, codeAccess };
        const [claimed] = await db
          .update(monitoringIncident)
          .set({
            state: "diagnosing",
            startedAt: query<Date>`now()`,
            modelId,
            ownerToken: token,
            ownerExpiresAt: query<Date>`now()+interval '10 minutes'`,
            meta: query`${monitoringIncident.meta} || jsonb_build_object(
              'modelConnection', ${JSON.stringify(reference ?? null)}::jsonb,
              'skillAssignment', ${JSON.stringify(skillAssignment)}::jsonb
            )`,
          })
          .where(
            and(eq(monitoringIncident.id, incident.id), eq(monitoringIncident.state, "queued")),
          )
          .returning({ id: monitoringIncident.id });
        if (!claimed) {
          throw new CommandError("conflict", "Monitoring diagnosis already has an owner");
        }
        await notifyInvalidation(sql, incidentInvalidations(incident.projectId));
        return { authority, modelId, reference, skillAssignment };
      });
    } catch (cause) {
      if (cause instanceof CommandError) {
        await settleIncidentFailure(database, incident.id, cause.message, "blocked", {
          allowedFrom: ["queued"],
        });
        return null;
      }
      throw cause;
    }
  }

  async function persistOutcome(
    incident: Incident,
    userId: string,
    token: string,
    result: InputClarification,
  ) {
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await requireOwnedDiagnosingIncidentIn(
        db,
        incident.id,
        token,
        "Monitoring result lost execution ownership",
      );
      await monitoringAuthorityIn(database, sql, incident.id);
      const diagnosisMeta = query`${monitoringIncident.meta} || jsonb_build_object('diagnosis', ${JSON.stringify(result)}::jsonb)`;
      const settledBase = {
        meta: diagnosisMeta,
        ownerToken: null,
        ownerExpiresAt: null,
        settledAt: query<Date>`now()`,
      };
      if (result.outcome !== "fix" && result.outcome !== "ticket") {
        await db
          .update(monitoringIncident)
          .set({ ...settledBase, state: result.outcome, reason: result.explanation })
          .where(eq(monitoringIncident.id, incident.id));
        await notifyInvalidation(sql, incidentInvalidations(incident.projectId));
        return;
      }
      const ticketId = await insertClarifiedTicketIn(db, incident, result, userId);
      await db
        .update(monitoringIncident)
        .set({ ...settledBase, state: "prepared", ticketId, reason: null })
        .where(eq(monitoringIncident.id, incident.id));
      await broadcastWorkerGateIn(sql, {
        projectId: incident.projectId,
        ticketId,
        gate: "needs-reply",
        gateKey: `monitoring-prepared:${incident.id}`,
        summary: result.title,
      });
      await notifyInvalidation(sql, [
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

  return async function diagnose(incident: Incident, controller: AbortController) {
    const token = crypto.randomUUID();
    const admitted = await admitDiagnosis(incident, token);
    if (!admitted) return;
    // CRITICAL INVARIANT: mid-diagnosis authority & ownership verification on every tool/LLM boundary.
    const ensureLive = async () => {
      controller.signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await requireOwnedDiagnosingIncidentIn(
          drizzleTransaction(sql),
          incident.id,
          token,
          "Monitoring execution lost ownership",
        );
        await monitoringAuthorityIn(database, sql, incident.id);
      });
    };
    const leaseTimer = setInterval(() => {
      void database.db
        .update(monitoringIncident)
        .set({ ownerExpiresAt: query<Date>`now()+interval '10 minutes'` })
        .where(
          and(
            eq(monitoringIncident.id, incident.id),
            eq(monitoringIncident.state, "diagnosing"),
            eq(monitoringIncident.ownerToken, token),
          ),
        )
        .catch(() => {});
    }, 60_000);
    leaseTimer.unref();
    try {
      const { authority } = admitted;
      const connection = admitted.reference
        ? await deps.connections.resolve(
            admitted.reference.connectionID,
            admitted.reference.version,
          )
        : installationPlanningConnection();
      const result = inputClarification.parse(
        await (deps.prepare ?? clarifyProjectInput)({
          ...authority,
          database,
          title: incident.title,
          context: await readTextBlob(incident.context),
          modelId: admitted.modelId,
          connection,
          code: deps.code,
          mcp: deps.mcp,
          skills: await deps.skills.load(admitted.skillAssignment.revisionIds),
          skillAssignment: admitted.skillAssignment,
          signal: controller.signal,
          authorize: ensureLive,
          usage: recordedMastraUsage(database, {
            id: monitoringUsageId(incident.id),
            projectID: incident.projectId,
            userID: authority.userId,
            purpose: "research",
            engine: "mastra",
            provider: connection.provider ?? "openai",
            model: admitted.modelId,
          }),
          observe: ensureLive,
        }),
      );
      await persistOutcome(incident, authority.userId, token, result);
    } catch (cause) {
      const failure = classifyDiagnosisFailure(cause);
      await settleIncidentFailure(database, incident.id, failure.message, failure.state, { token });
    } finally {
      clearInterval(leaseTimer);
    }
  };
}
