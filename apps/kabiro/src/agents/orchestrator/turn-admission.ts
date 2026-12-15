import { and, desc, eq, exists, gt, inArray, isNotNull, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationEntry, ticket, ticketConversation, ticketRevision } from "#db/schema";
import { type AgentTurnCommand, agentTurnCommandInput } from "#domain/agent-execution";
import {
  interviewQuestionInput,
  normalizeInterviewAnswer,
  type ProjectAgentProgress,
} from "#domain/conversation";
import type { ModelConnectionReference } from "#domain/models";
import { technicalPlanningBaseInput } from "#domain/requirement";
import type { createMCPConnections } from "../../integrations/mcp/api";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import type { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { assertSpendingBudgetIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import type { createAgentTurnStore, createUsageObservations } from "../agent/api";
import {
  appendConversationEntry,
  type ConversationEntry,
  ensureConversationIn,
  lockConversation,
} from "../conversations/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { createSkillController } from "../skills/api";
import { assertSameCommandScope } from "../turn-authority/api";
import type { ProjectStreamRuntime } from "./stream-runtime";
import { admittedProjectContext, admittedTicketContext } from "./ticket-context";

export type ProjectAgentDatabase = ReturnType<typeof createDatabase>;
export type ProjectResponseObserver = {
  admitted(turnId: string): void;
  progress?(turnId: string, progress: ProjectAgentProgress): void;
  answerText(turnId: string, text: string): void;
};
export type WorkerCoordinator = {
  promptWorker(changeID: string, text: string, userID: string, commandID: string): Promise<unknown>;
  stopWorker(changeID: string): Promise<unknown>;
};
export type ProjectKnowledgeTools = Pick<
  ReturnType<typeof createKnowledgeController>,
  "codePaths" | "code"
> & {
  headCommit?: (projectID: string, userID: string) => Promise<string>;
};
export type RetainedMessagesReader = (
  conversationID: string,
  contextID?: string,
) => Promise<{ messages: unknown[]; messagesAvailable: boolean } | undefined>;
export type ProjectTurnRequest =
  | Omit<Extract<AgentTurnCommand, { kind: "project-message" }>, "conversationId">
  | Omit<Extract<AgentTurnCommand, { kind: "project-answer" }>, "conversationId">;
export type ProjectTurnAdmissionDeps = {
  database: ProjectAgentDatabase;
  turns: ReturnType<typeof createAgentTurnStore>;
  modelSettings: ReturnType<typeof createModelSettingsController>;
  modelConnections: ReturnType<typeof createModelConnections>;
  skills: ReturnType<typeof createSkillController>;
};
export type ProjectTurnExecutionDeps = {
  database: ProjectAgentDatabase;
  access: ReturnType<typeof createAccessController>;
  turns: ReturnType<typeof createAgentTurnStore>;
  modelConnections: ReturnType<typeof createModelConnections>;
  skills: ReturnType<typeof createSkillController>;
  usage: ReturnType<typeof createUsageObservations>;
  progress: Map<string, ProjectAgentProgress>;
  responses: Set<AbortController>;
  getStreamRuntime: () => Promise<ProjectStreamRuntime>;
  setDeveloperRestricted?: (turnID: string, check: () => boolean) => void;
  isClosed: () => boolean;
  onDispatchStarted: (turnID: string) => void;
  knowledge?: ProjectKnowledgeTools;
  mcp?: ReturnType<typeof createMCPConnections>;
  coordinator?: WorkerCoordinator;
};

type ProjectAnswerCommand = Extract<AgentTurnCommand, { kind: "project-answer" }>;
const sameContext = (col: SQLWrapper, contextId?: string) =>
  sql<boolean>`${col}->>'contextId' IS NOT DISTINCT FROM ${contextId ?? null}`;

export function filterVisibleEntries(history: ConversationEntry[], developer: boolean) {
  return developer
    ? history
    : history.filter(
        (entry) =>
          entry.payload["visibility"] !== "developer" &&
          !entry.citations.some((c) => c.source === "code"),
      );
}

export async function hasCurrentTechnicalDesign(
  database: ProjectAgentDatabase,
  ticketID: string,
): Promise<boolean> {
  const [[row], latest] = await Promise.all([
    database.db
      .select({ approvedId: ticket.approvedRequirementRevisionId, mode: ticketConversation.mode })
      .from(ticket)
      .leftJoin(ticketConversation, eq(ticketConversation.ticketId, ticket.id))
      .where(eq(ticket.id, ticketID))
      .limit(1),
    database.db
      .selectDistinctOn([ticketRevision.kind], {
        kind: ticketRevision.kind,
        id: ticketRevision.id,
        reqId: ticketRevision.requirementRevisionId,
      })
      .from(ticketRevision)
      .where(
        and(
          eq(ticketRevision.ticketId, ticketID),
          inArray(ticketRevision.kind, ["requirement", "technical_design"]),
        ),
      )
      .orderBy(ticketRevision.kind, desc(ticketRevision.ordinal)),
  ]);
  const req = latest.find((r) => r.kind === "requirement");
  const design = latest.find((r) => r.kind === "technical_design");
  return (
    Boolean(req) &&
    !row?.approvedId &&
    (!row?.mode || row.mode === "plan") &&
    design?.reqId === req?.id
  );
}

export async function resolveTechnicalDesignModel(
  deps: Pick<ProjectTurnAdmissionDeps, "modelSettings" | "modelConnections">,
  tx: DatabaseTransaction,
  scope: { projectID: string; userID: string },
): Promise<{ modelId: string; modelConnection?: ModelConnectionReference }> {
  const [buildConnection, planningConnection] = await Promise.all([
    deps.modelConnections.reference("build", tx),
    deps.modelConnections.reference("planning", tx),
  ]);
  const envBuildConfigured =
    !planningConnection &&
    Boolean(process.env["KABIRO_AGENT_MODEL_ID"]?.trim()) &&
    Boolean(process.env["KABIRO_MODEL_API_KEY"]?.trim());
  if (buildConnection || envBuildConfigured) {
    try {
      const modelId = await deps.modelSettings.resolve("build", tx, scope);
      return { modelId, ...(buildConnection ? { modelConnection: buildConnection } : {}) };
    } catch (cause) {
      if (!(cause instanceof CommandError && cause.code === "unavailable")) throw cause;
    }
  }
  const modelId = await deps.modelSettings.resolve("planning", tx, scope);
  return { modelId, ...(planningConnection ? { modelConnection: planningConnection } : {}) };
}

async function isTechnicalPlanningAnswer(
  tx: DatabaseTransaction,
  conversationID: string,
  command: ProjectAnswerCommand,
): Promise<boolean> {
  const db = drizzleTransaction(tx);
  const [question] = await db
    .select({ ordinal: conversationEntry.ordinal })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.id, command.questionEntryId),
        eq(conversationEntry.conversationId, conversationID),
        eq(conversationEntry.kind, "question"),
        sameContext(conversationEntry.payload, command.contextId),
      ),
    );
  if (!question) return false;
  const [req] = await db
    .select({
      intent: sql<string | null>`${conversationEntry.payload}->>'intent'`,
      hasBase: sql<boolean>`${conversationEntry.payload} ? 'technicalBase'`,
    })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationID),
        sql<boolean>`${conversationEntry.ordinal} < ${question.ordinal}`,
        eq(conversationEntry.kind, "user-message"),
        sameContext(conversationEntry.payload, command.contextId),
      ),
    )
    .orderBy(desc(conversationEntry.ordinal))
    .limit(1);
  return req?.intent === "technical-planning" || Boolean(req?.hasBase);
}

async function resolveTechnicalPlanningBase(
  tx: DatabaseTransaction,
  ticketID: string | null,
  turnID: string,
  sourceCommit: string | undefined,
  ticketContext: Awaited<ReturnType<typeof admittedTicketContext>>,
  requireExistingDesign: boolean,
) {
  if (!ticketID) {
    if (requireExistingDesign) return undefined;
    throw new Error("Technical Planning Ticket required");
  }
  const db = drizzleTransaction(tx);
  const [[latest], [scope]] = await Promise.all([
    db
      .select({ id: ticketRevision.id, reqId: ticketRevision.requirementRevisionId })
      .from(ticketRevision)
      .where(
        and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "technical_design")),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1),
    db
      .select({ id: ticket.approvedRequirementRevisionId })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), isNotNull(ticket.approvedRequirementRevisionId))),
  ]);
  if (!ticketContext?.revisionId || ticketContext.implementationAdmitted || scope) {
    if (requireExistingDesign) return undefined;
    throw new CommandError(
      "conflict",
      "Save complete product requirements before Technical Planning.",
    );
  }
  if (requireExistingDesign && latest?.reqId !== ticketContext.revisionId) return undefined;
  return technicalPlanningBaseInput.parse({
    requestId: turnID,
    requirementRevisionId: ticketContext.revisionId,
    documentId: ticketContext.documentId,
    previousDesignId: latest?.id ?? null,
    sourceCommit,
  });
}

async function validateAndNormalizeAnswer(
  tx: DatabaseTransaction,
  conversationID: string,
  command: ProjectAnswerCommand,
) {
  const db = drizzleTransaction(tx);
  const q = alias(conversationEntry, "question");
  const a = alias(conversationEntry, "answer");
  const newer = alias(conversationEntry, "newer");
  const [found] = await db
    .select({
      payload: q.payload,
      answered: exists(
        db
          .select({ id: a.id })
          .from(a)
          .where(and(eq(a.inReplyToEntryId, q.id), eq(a.kind, "answer"))),
      ),
      superseded: exists(
        db
          .select({ id: newer.id })
          .from(newer)
          .where(
            and(
              eq(newer.conversationId, q.conversationId),
              gt(newer.ordinal, q.ordinal),
              sql<boolean>`${newer.payload}->>'contextId' IS NOT DISTINCT FROM ${q.payload}->>'contextId'`,
              inArray(newer.kind, ["question", "requirement", "user-message"]),
            ),
          ),
      ),
    })
    .from(q)
    .where(
      and(
        eq(q.id, command.questionEntryId),
        eq(q.conversationId, conversationID),
        eq(q.kind, "question"),
        sameContext(q.payload, command.contextId),
      ),
    );
  if (!found) throw new CommandError("conflict", "Interview question not found");
  const devOnly = found.payload["visibility"] === "developer";
  if (devOnly) await projectDevelopmentAuthorityIn(tx, command.createdBy, command.projectId);
  if (found.answered) throw new CommandError("conflict", "Interview question was already answered");
  if (found.superseded) {
    throw new CommandError(
      "conflict",
      "The Interview direction changed. Answer the current question instead.",
    );
  }
  return {
    devOnly,
    normalized: normalizeInterviewAnswer(
      interviewQuestionInput.parse(found.payload["question"]),
      command.answer,
    ),
  };
}

async function persistAdmittedProjectEntry(
  admitTx: DatabaseTransaction,
  current: { id: string; mode: "plan" | "build" },
  record: { id: string },
  command: AgentTurnCommand,
) {
  const [ticketContext, projectContext] = await Promise.all([
    admittedTicketContext(admitTx, command.projectId, command.ticketId),
    admittedProjectContext(admitTx, command.projectId, command.ticketId),
  ]);
  const base = {
    actor: "user" as const,
    citations: [],
    requirementRevisionId: null,
    createdBy: command.createdBy,
    ...(command.contextId ? { contextId: command.contextId } : {}),
  };
  const commonPayload = {
    commandId: command.commandId,
    turnId: record.id,
    projectContext,
    ...(command.kind === "project-message" || command.kind === "project-answer"
      ? command.locale
        ? { locale: command.locale }
        : {}
      : {}),
    ...(ticketContext ? { ticketContext } : {}),
  };
  if (command.kind === "project-message") {
    const isTech = command.intent === "technical-planning";
    const technicalBase =
      isTech || (command.intent === undefined && command.sourceCommit && command.ticketId)
        ? await resolveTechnicalPlanningBase(
            admitTx,
            command.ticketId,
            record.id,
            command.sourceCommit,
            ticketContext,
            !isTech,
          )
        : undefined;
    await appendConversationEntry(admitTx, current.id, {
      ...base,
      kind: "user-message",
      mode: current.mode,
      body: command.text,
      inReplyToEntryId: null,
      payload: {
        ...commonPayload,
        ...(command.intent ? { intent: command.intent } : {}),
        ...(command.studioFocus ? { studioFocus: command.studioFocus } : {}),
        ...(command.sourceCommit
          ? { sourceCommit: command.sourceCommit, visibility: "developer" }
          : {}),
        ...(technicalBase ? { technicalBase } : {}),
      },
    });
    return;
  }
  if (command.kind !== "project-answer") throw new Error("Project command required");
  const { devOnly, normalized } = await validateAndNormalizeAnswer(admitTx, current.id, command);
  await appendConversationEntry(admitTx, current.id, {
    ...base,
    kind: "answer",
    mode: "plan",
    body: normalized.labels.join(", "),
    inReplyToEntryId: command.questionEntryId,
    payload: {
      ...normalized,
      ...commonPayload,
      ...(devOnly ? { visibility: "developer" } : {}),
    },
  });
}

async function admitProjectTurnInTransaction(
  deps: ProjectTurnAdmissionDeps,
  request: ProjectTurnRequest,
  tx: DatabaseTransaction,
) {
  const { turns, modelSettings, modelConnections, skills } = deps;
  const previous = await turns.getByCommand(request.commandId, tx);
  if (previous) {
    await projectAuthorityIn(tx, request.createdBy, request.projectId);
    assertSameCommandScope(previous.command, {
      kind: request.kind,
      projectId: request.projectId,
      createdBy: request.createdBy,
      ticketId: request.ticketId,
      space: request.space,
      contextId: request.contextId ?? null,
      ...(request.kind === "project-answer"
        ? { questionEntryId: request.questionEntryId }
        : { text: request.text }),
    });
    return { turn: previous, replayed: true };
  }

  const root = await ensureConversationIn(
    tx,
    request.projectId,
    request.ticketId ?? undefined,
    request.createdBy,
    request.space,
  );
  const current = await lockConversation(tx, root.id, request.contextId);
  if (!current) throw new CommandError("conflict", "This conversation is read-only.");
  if (current.mode === "build") {
    throw new CommandError("conflict", "Build messages belong to the Change Agent");
  }

  const command = agentTurnCommandInput.parse({ ...request, conversationId: current.id });
  if (
    command.kind === "project-message" &&
    (command.intent === "full-planning" ||
      command.intent === "technical-planning" ||
      Boolean(command.sourceCommit))
  ) {
    await projectDevelopmentAuthorityIn(tx, command.createdBy, command.projectId);
    if (!command.ticketId || !command.sourceCommit || current.mode !== "plan") {
      throw new CommandError(
        "conflict",
        "Technical Planning needs a selected Ticket and pinned source.",
      );
    }
  }

  const scope = { projectID: request.projectId, userID: request.createdBy };
  const isTechnicalDesign =
    command.kind === "project-message"
      ? command.intent === "technical-planning" ||
        (command.intent === undefined && Boolean(command.ticketId) && Boolean(command.sourceCommit))
      : command.kind === "project-answer"
        ? await isTechnicalPlanningAnswer(tx, current.id, command)
        : false;
  const { modelId, modelConnection } = isTechnicalDesign
    ? await resolveTechnicalDesignModel({ modelSettings, modelConnections }, tx, scope)
    : {
        modelId: await modelSettings.resolve("planning", tx, scope),
        modelConnection: await modelConnections.reference("planning", tx),
      };
  const assignedSkills = await skills.resolveAssignment("planning", tx, scope);
  await assertSpendingBudgetIn(deps.database, tx, {
    projectID: request.projectId,
    userID: request.createdBy,
    purpose: "requirements",
    modelID: modelId,
    modelConnection,
  });

  return turns.admitIn(
    tx,
    command,
    {
      mode: current.mode,
      conversationVersion: current.version,
      ...(modelConnection ? { modelConnection } : {}),
      modelId,
      skillRevisionIds: assignedSkills.revisionIds,
      requiredSkillRevisionIds: assignedSkills.requiredRevisionIds,
    },
    (admitTx, record) => persistAdmittedProjectEntry(admitTx, current, record, command),
  );
}

export function admitProjectTurn(
  deps: ProjectTurnAdmissionDeps,
  request: ProjectTurnRequest,
  transaction?: DatabaseTransaction,
) {
  return transaction
    ? admitProjectTurnInTransaction(deps, request, transaction)
    : deps.database.client.begin((tx) => admitProjectTurnInTransaction(deps, request, tx));
}
