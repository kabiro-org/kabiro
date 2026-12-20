import { and, desc, eq, exists, gt, inArray, isNotNull, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { conversationEntry, ticket, ticketConversation, ticketRevision } from "#db/schema";
import {
  type InterviewAnswer,
  interviewQuestionInput,
  type NonTicketConversationSpace,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type ProjectAgentProgress,
  type ResponseLocale,
  type StudioFocus,
  type TurnObservation,
} from "#domain/conversation";
import type { ModelConnectionReference } from "#domain/models";
import { technicalPlanningBaseInput } from "#domain/requirement";
import type { createMCPConnections } from "../../integrations/mcp/api";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  appendConversationEntry,
  type ConversationEntry,
  ensureConversationIn,
  lockConversation,
} from "../conversations/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { createSkillController } from "../skills/api";
import type { ProjectStreamRuntime } from "./response-stream";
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
> & { headCommit?: (projectID: string, userID: string) => Promise<string> };

type ProjectCommandBase = {
  commandId: string;
  projectId: string;
  ticketId: string | null;
  conversationId: string;
  createdBy: string;
  space?: NonTicketConversationSpace | undefined;
  contextId?: string | undefined;
  locale?: ResponseLocale | undefined;
};
type ProjectMessageCommand = ProjectCommandBase & {
  kind: "project-message";
  text: string;
  studioFocus?: StudioFocus | undefined;
  intent?: PlanningIntent | undefined;
  sourceCommit?: string | undefined;
};
type ProjectAnswerCommand = ProjectCommandBase & {
  kind: "project-answer";
  questionEntryId: string;
  answer: InterviewAnswer;
};
export type ProjectTurnCommand = ProjectMessageCommand | ProjectAnswerCommand;
export type ProjectTurnRequest =
  Omit<ProjectMessageCommand, "conversationId"> | Omit<ProjectAnswerCommand, "conversationId">;

export type ProjectTurn = {
  id: string;
  command: ProjectTurnCommand;
  authority: {
    mode: "plan";
    conversationVersion: number;
    modelId: string;
    modelConnection?: ModelConnectionReference | undefined;
    skillRevisionIds: string[];
    requiredSkillRevisionIds: string[];
  };
};

export type ProjectTurnAdmissionDeps = {
  database: ProjectAgentDatabase;
  modelSettings: ReturnType<typeof createModelSettingsController>;
  modelConnections: ReturnType<typeof createModelConnections>;
  skills: ReturnType<typeof createSkillController>;
};
export type ProjectTurnExecutionDeps = {
  database: ProjectAgentDatabase;
  modelConnections: ReturnType<typeof createModelConnections>;
  skills: ReturnType<typeof createSkillController>;
  progress: Map<string, ProjectAgentProgress>;
  responses: Set<AbortController>;
  streamRuntime: ProjectStreamRuntime;
  setDeveloperRestricted?: (turnID: string, check: () => boolean) => void;
  onSkillsLoaded?: (turnID: string, skills: TurnObservation["skills"]) => void;
  onOutcome?: (turnID: string, state: "completed" | "failed" | "stopped", summary: string) => void;
  isClosed: () => boolean;
  knowledge?: ProjectKnowledgeTools;
  mcp?: ReturnType<typeof createMCPConnections>;
  coordinator?: WorkerCoordinator;
};

export type AdmittedProjectTurn =
  | { replayed: true; turnId: string; conversationId: string }
  | { replayed: false; turn: ProjectTurn };

const sameContext = (col: SQLWrapper, contextId?: string) =>
  sql<boolean>`${col}->>'contextId' IS NOT DISTINCT FROM ${contextId ?? null}`;

export const filterVisibleEntries = (history: ConversationEntry[], developer: boolean) =>
  developer
    ? history
    : history.filter(
        (entry) =>
          entry.payload["visibility"] !== "developer" &&
          !entry.citations.some((c) => c.source === "code"),
      );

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
  tx: DbExecutor,
  scope: { projectID: string; userID: string },
): Promise<{ modelId: string; modelConnection?: ModelConnectionReference }> {
  const [buildConnection, planningConnection] = await Promise.all([
    deps.modelConnections.reference("build", tx),
    deps.modelConnections.reference("planning", tx),
  ]);
  const envBuild =
    !planningConnection &&
    Boolean(process.env["KABIRO_AGENT_MODEL_ID"]?.trim()) &&
    Boolean(process.env["KABIRO_MODEL_API_KEY"]?.trim());
  if (buildConnection || envBuild) {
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

async function resolveTechnicalPlanningBase(
  db: DbExecutor,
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
  db: DbExecutor,
  conversationID: string,
  command: ProjectAnswerCommand,
) {
  const [q, a, newer] = [
    alias(conversationEntry, "question"),
    alias(conversationEntry, "answer"),
    alias(conversationEntry, "newer"),
  ];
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
  if (devOnly) await projectDevelopmentAuthorityIn(db, command.createdBy, command.projectId);
  if (found.answered) throw new CommandError("conflict", "Interview question was already answered");
  if (found.superseded)
    throw new CommandError(
      "conflict",
      "The Interview direction changed. Answer the current question instead.",
    );
  return {
    devOnly,
    normalized: normalizeInterviewAnswer(
      interviewQuestionInput.parse(found.payload["question"]),
      command.answer,
    ),
  };
}

async function persistAdmittedProjectEntry(
  admitTx: DbExecutor,
  current: { id: string; mode: "plan" | "build" },
  turnId: string,
  command: ProjectTurnCommand,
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
    turnId,
    projectContext,
    ...(command.locale ? { locale: command.locale } : {}),
    ...(ticketContext ? { ticketContext } : {}),
  };
  if (command.kind === "project-message") {
    const isTech = command.intent === "technical-planning";
    const technicalBase =
      isTech || (command.intent === undefined && command.sourceCommit && command.ticketId)
        ? await resolveTechnicalPlanningBase(
            admitTx,
            command.ticketId,
            turnId,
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
  tx: DbExecutor,
): Promise<AdmittedProjectTurn> {
  const { modelSettings, modelConnections, skills } = deps;
  const [existing] = await tx
    .select({
      conversationId: conversationEntry.conversationId,
      projectId: ticketConversation.projectId,
      createdBy: conversationEntry.createdBy,
      turnId: sql<string | null>`${conversationEntry.payload}->>'turnId'`,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(eq(sql<string>`${conversationEntry.payload}->>'commandId'`, request.commandId))
    .limit(1);
  if (existing) {
    await projectAuthorityIn(tx, request.createdBy, request.projectId);
    if (existing.projectId !== request.projectId || existing.createdBy !== request.createdBy)
      throw new CommandError("conflict", "This command belongs to another conversation");
    return {
      replayed: true,
      conversationId: existing.conversationId,
      turnId: existing.turnId ?? crypto.randomUUID(),
    };
  }

  const root = await ensureConversationIn(
    tx,
    request.projectId,
    request.ticketId ?? undefined,
    request.createdBy,
    request.space,
  );
  const current = await lockConversation(tx, root.id);
  if (!current) throw new CommandError("conflict", "This conversation is read-only.");
  if (current.mode === "build")
    throw new CommandError("conflict", "Build messages belong to the Change Agent");
  const command: ProjectTurnCommand = { ...request, conversationId: current.id };
  if (
    command.kind === "project-message" &&
    (command.intent === "full-planning" ||
      command.intent === "technical-planning" ||
      Boolean(command.sourceCommit))
  ) {
    await projectDevelopmentAuthorityIn(tx, command.createdBy, command.projectId);
    if (!command.ticketId || !command.sourceCommit || current.mode !== "plan")
      throw new CommandError(
        "conflict",
        "Technical Planning needs a selected Ticket and pinned source.",
      );
  }
  const scope = { projectID: request.projectId, userID: request.createdBy };
  const isTechnicalDesign =
    command.kind === "project-message"
      ? command.intent === "technical-planning" ||
        (command.intent === undefined && Boolean(command.ticketId) && Boolean(command.sourceCommit))
      : (
          await tx
            .select({
              planningKind: sql<string | null>`${conversationEntry.payload}->>'planningKind'`,
            })
            .from(conversationEntry)
            .where(
              and(
                eq(conversationEntry.id, command.questionEntryId),
                eq(conversationEntry.conversationId, current.id),
                eq(conversationEntry.kind, "question"),
                sameContext(conversationEntry.payload, command.contextId),
              ),
            )
        )[0]?.planningKind === "technical";
  const { modelId, modelConnection } = isTechnicalDesign
    ? await resolveTechnicalDesignModel({ modelSettings, modelConnections }, tx, scope)
    : {
        modelId: await modelSettings.resolve("planning", tx, scope),
        modelConnection: await modelConnections.reference("planning", tx),
      };
  const assignedSkills = await skills.resolveAssignment("planning", tx, scope);
  const turnId = crypto.randomUUID();
  await persistAdmittedProjectEntry(tx, current, turnId, command);
  return {
    replayed: false,
    turn: {
      id: turnId,
      command,
      authority: {
        mode: "plan",
        conversationVersion: current.version,
        ...(modelConnection ? { modelConnection } : {}),
        modelId,
        skillRevisionIds: assignedSkills.revisionIds,
        requiredSkillRevisionIds: assignedSkills.requiredRevisionIds,
      },
    },
  };
}

export const admitProjectTurn = (
  deps: ProjectTurnAdmissionDeps,
  request: ProjectTurnRequest,
  tx?: DbExecutor,
) =>
  tx
    ? admitProjectTurnInTransaction(deps, request, tx)
    : deps.database.db.transaction((inner) => admitProjectTurnInTransaction(deps, request, inner));
