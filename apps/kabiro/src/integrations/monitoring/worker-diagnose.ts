import { and, desc, eq, inArray, isNull, notInArray, sql as query } from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  monitoringIncident,
  project,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import { createRequirementRevision } from "#domain/digests";
import { monitoringDiagnosis } from "#domain/monitoring";
import { broadcastWorkerGateIn, shortTicketRef } from "../../agents/conversations/api";
import type {
  createModelConnections,
  createModelSettingsController,
} from "../../agents/models/api";
import { knownModelRejection } from "../../agents/models/execution-policy";
import { installationPlanningConnection } from "../../agents/models/resolver";
import type { clarifyProjectInput, InputClarification } from "../../agents/orchestrator/api";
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

const inputClarification = monitoringDiagnosis.extend({
  outcome: z.enum(["ticket", "fix", "insufficient-context", "not-application-defect"]),
  explanation: z.string().trim().min(1).max(16_000),
});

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

/** Exclusivity is enforced by monitoring_incident_project_diagnosing_idx; retained for worker.ts. */
export const lockMonitoringProjectIn = (_db: TransactionDb, _projectId: string): Promise<void> =>
  Promise.resolve();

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

async function settleIncidentFailure(
  database: Database,
  id: string,
  reason: string,
): Promise<void> {
  const [settled] = await database.db
    .update(monitoringIncident)
    .set({
      state: "blocked",
      reason: reason.slice(0, 2_000),
      ownerToken: null,
      ownerExpiresAt: null,
      settledAt: query<Date>`now()`,
    })
    .where(
      and(
        eq(monitoringIncident.id, id),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    )
    .returning({ projectId: monitoringIncident.projectId });
  if (settled) await notifyInvalidation(database.db, incidentInvalidations(settled.projectId));
}

function classifyDiagnosisFailure(cause: unknown): string {
  if (cause instanceof CommandError || cause instanceof MonitoringDiagnosisError) {
    return cause.message;
  }
  const known =
    (cause instanceof Error &&
      (cause.name === "ProjectAgentOutputError" || cause.name === "ProjectContextLimitError")) ||
    cause instanceof z.ZodError ||
    knownModelRejection(cause);
  return known
    ? "Input preparation was rejected. No automatic retry was started."
    : "Input preparation failed before completing. No automatic retry was started.";
}

async function loadMonitoringProjectContextIn(db: TransactionDb, projectId: string) {
  const [[projectRow], openTickets] = await Promise.all([
    db
      .select({
        id: project.id,
        name: project.name,
        defaultBranch: project.defaultBranch,
        actorTemplatePath: project.actorTemplatePath,
      })
      .from(project)
      .where(eq(project.id, projectId)),
    db
      .select({ id: ticket.id, title: ticket.title, state: ticket.state })
      .from(ticket)
      .where(
        and(
          eq(ticket.projectId, projectId),
          isNull(ticket.trashedAt),
          isNull(ticket.convertedToEpicId),
          notInArray(ticket.state, ["done", "cancelled"]),
        ),
      )
      .orderBy(desc(ticket.updatedAt))
      .limit(12),
  ]);
  return {
    project: projectRow,
    relationships: [],
    projectPulse: {
      openTickets: openTickets.map((row) => ({
        id: row.id,
        ref: shortTicketRef(row.id),
        title: row.title.slice(0, 120),
        state: row.state,
      })),
    },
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
  async function admitDiagnosis(incident: Incident) {
    try {
      return await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        if (await hasBusyProjectIncidentIn(db, incident.projectId)) return null;
        const authority = await monitoringAuthorityIn(database, sql, incident.id);
        const [queued] = await db
          .select({ id: monitoringIncident.id })
          .from(monitoringIncident)
          .where(
            and(eq(monitoringIncident.id, incident.id), eq(monitoringIncident.state, "queued")),
          )
          .limit(1);
        if (!queued) return null;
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
          loadMonitoringProjectContextIn(db, incident.projectId),
        ]);
        const skillAssignment = { ...assigned, projectContext, codeAccess };
        const [claimed] = await db
          .update(monitoringIncident)
          .set({
            state: "diagnosing",
            startedAt: query<Date>`now()`,
            modelId,
            meta: query`${monitoringIncident.meta} || jsonb_build_object(
              'modelConnection', ${JSON.stringify(reference ?? null)}::jsonb,
              'skillAssignment', ${JSON.stringify(skillAssignment)}::jsonb
            )`,
          })
          .where(
            and(eq(monitoringIncident.id, incident.id), eq(monitoringIncident.state, "queued")),
          )
          .returning({ id: monitoringIncident.id });
        if (!claimed) return null;
        await notifyInvalidation(sql, incidentInvalidations(incident.projectId));
        return { authority, modelId, reference, skillAssignment };
      });
    } catch (cause) {
      if (isUniqueViolation(cause)) return null;
      if (cause instanceof CommandError) {
        await settleIncidentFailure(database, incident.id, cause.message);
        return null;
      }
      throw cause;
    }
  }

  async function persistOutcome(incident: Incident, userId: string, result: InputClarification) {
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [current] = await db
        .select({ id: monitoringIncident.id })
        .from(monitoringIncident)
        .where(
          and(eq(monitoringIncident.id, incident.id), eq(monitoringIncident.state, "diagnosing")),
        )
        .for("update");
      if (!current)
        throw new CommandError("conflict", "Monitoring result lost execution ownership");
      await monitoringAuthorityIn(database, sql, incident.id);
      const settledBase = {
        meta: query`${monitoringIncident.meta} || jsonb_build_object('diagnosis', ${JSON.stringify(result)}::jsonb)`,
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
    const admitted = await admitDiagnosis(incident);
    if (!admitted) return;
    const ensureLive = async () => {
      controller.signal.throwIfAborted();
    };
    try {
      const { authority } = admitted;
      const connection = admitted.reference
        ? await deps.connections.resolve(
            admitted.reference.connectionID,
            admitted.reference.version,
          )
        : installationPlanningConnection();
      if (!deps.prepare) {
        throw new CommandError("unavailable", "Monitoring input clarification is not configured");
      }
      const result = inputClarification.parse(
        await deps.prepare({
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
      await persistOutcome(incident, authority.userId, result);
    } catch (cause) {
      await settleIncidentFailure(database, incident.id, classifyDiagnosisFailure(cause));
    }
  };
}
