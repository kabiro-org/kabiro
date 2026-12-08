import { and, desc, eq, exists, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  conversationEntry,
  requirementRevision,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import { type AgentTurnCommand, agentTurnCommandInput } from "#domain/conversation/agent-turn";
import {
  interviewQuestionInput,
  normalizeInterviewAnswer,
} from "#domain/conversation/conversation";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import { technicalPlanningBaseInput } from "#domain/requirement/technical-design";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { AgentTurnRecord } from "../agent/turn-record";
import { offloadTurnMetaBlobs } from "../turn-authority/api";
import {
  appendConversationEntry,
  type ConversationRow,
  ensureConversationIn,
  lockConversation,
} from "../conversations/api";
import { admittedProjectContext, admittedTicketContext } from "./ticket-context";
import type {
  ProjectAgentDatabase,
  ProjectTurnAdmissionDeps,
  ProjectTurnRequest,
} from "./turn-types";

type AdmittedTicketContext = Awaited<ReturnType<typeof admittedTicketContext>>;
type AdmittedProjectContext = Awaited<ReturnType<typeof admittedProjectContext>>;
type ProjectMessageCommand = Extract<AgentTurnCommand, { kind: "project-message" }>;
type ProjectAnswerCommand = Extract<AgentTurnCommand, { kind: "project-answer" }>;

export async function hasCurrentTechnicalDesign(
  database: ProjectAgentDatabase,
  ticketID: string,
): Promise<boolean> {
  const [[latestRequirement], [approval], [conversation], [latestDesign]] = await Promise.all([
    database.db
      .select({ id: requirementRevision.id })
      .from(requirementRevision)
      .where(eq(requirementRevision.ticketId, ticketID))
      .orderBy(desc(requirementRevision.ordinal))
      .limit(1),
    database.db
      .select({ id: ticket.requirementApprovalId })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), isNotNull(ticket.requirementApprovalId)))
      .limit(1),
    database.db
      .select({ mode: ticketConversation.mode })
      .from(ticketConversation)
      .where(eq(ticketConversation.ticketId, ticketID))
      .limit(1),
    database.db
      .select({ requirementRevisionId: ticketRevision.requirementRevisionId })
      .from(ticketRevision)
      .where(
        and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "technical_design")),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1),
  ]);
  return (
    Boolean(latestRequirement) &&
    !approval &&
    (!conversation || conversation.mode === "plan") &&
    latestDesign?.requirementRevisionId === latestRequirement?.id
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
      return {
        modelId,
        ...(buildConnection ? { modelConnection: buildConnection } : {}),
      };
    } catch (cause) {
      if (!(cause instanceof CommandError && cause.code === "unavailable")) throw cause;
    }
  }
  const modelId = await deps.modelSettings.resolve("planning", tx, scope);
  return {
    modelId,
    ...(planningConnection ? { modelConnection: planningConnection } : {}),
  };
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
        sql<boolean>`${conversationEntry.payload}->>'contextId' IS NOT DISTINCT FROM ${command.contextId ?? null}`,
      ),
    );
  if (!question) return false;
  const [request] = await db
    .select({
      intent: sql<string | null>`${conversationEntry.payload}->>'intent'`,
      hasTechnicalBase: sql<boolean>`${conversationEntry.payload} ? 'technicalBase'`,
    })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationID),
        sql<boolean>`${conversationEntry.ordinal} < ${question.ordinal}`,
        eq(conversationEntry.kind, "user-message"),
        sql<boolean>`${conversationEntry.payload}->>'contextId' IS NOT DISTINCT FROM ${command.contextId ?? null}`,
      ),
    )
    .orderBy(desc(conversationEntry.ordinal))
    .limit(1);
  return request?.intent === "technical-planning" || Boolean(request?.hasTechnicalBase);
}

async function resolveTechnicalPlanningBase(
  transaction: DatabaseTransaction,
  ticketID: string | null,
  turnID: string,
  sourceCommit: string | undefined,
  ticketContext: AdmittedTicketContext,
  requireExistingDesign = false,
): Promise<z.infer<typeof technicalPlanningBaseInput> | undefined> {
  if (!ticketID) {
    if (requireExistingDesign) return undefined;
    throw new Error("Technical Planning Ticket required");
  }
  const db = drizzleTransaction(transaction);
  const [latest] = await db
    .select({
      id: ticketRevision.id,
      requirementRevisionId: ticketRevision.requirementRevisionId,
    })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "technical_design")))
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  const [scope] = await db
    .select({ id: ticket.requirementApprovalId })
    .from(ticket)
    .where(and(eq(ticket.id, ticketID), isNotNull(ticket.requirementApprovalId)));
  if (!ticketContext?.revisionId || ticketContext.implementationAdmitted || scope) {
    if (requireExistingDesign) return undefined;
    throw new CommandError(
      "conflict",
      "Save complete product requirements before Technical Planning.",
    );
  }
  if (requireExistingDesign && latest?.requirementRevisionId !== ticketContext.revisionId)
    return undefined;
  return technicalPlanningBaseInput.parse({
    requestId: turnID,
    requirementRevisionId: ticketContext.revisionId,
    documentId: ticketContext.documentId,
    previousDesignId: latest?.id ?? null,
    sourceCommit,
  });
}

async function admitMessageEntry(
  transaction: DatabaseTransaction,
  current: ConversationRow,
  record: AgentTurnRecord,
  command: ProjectMessageCommand,
  projectContext: AdmittedProjectContext,
  ticketContext: AdmittedTicketContext,
) {
  const isTechnical = command.intent === "technical-planning";
  const technicalBase =
    isTechnical || (command.intent === undefined && command.sourceCommit && command.ticketId)
      ? await resolveTechnicalPlanningBase(
          transaction,
          command.ticketId,
          record.id,
          command.sourceCommit,
          ticketContext,
          !isTechnical,
        )
      : undefined;

  await appendConversationEntry(transaction, current.id, {
    kind: "user-message",
    actor: "user",
    mode: current.mode,
    body: command.text,
    payload: {
      commandId: command.commandId,
      turnId: record.id,
      projectContext,
      ...(command.intent ? { intent: command.intent } : {}),
      ...(command.studioFocus ? { studioFocus: command.studioFocus } : {}),
      ...(command.sourceCommit
        ? { sourceCommit: command.sourceCommit, visibility: "developer" }
        : {}),
      ...(technicalBase ? { technicalBase } : {}),
      ...(ticketContext ? { ticketContext } : {}),
    },
    citations: [],
    inReplyToEntryId: null,
    requirementRevisionId: null,
    createdBy: command.createdBy,
    ...(command.contextId ? { contextId: command.contextId } : {}),
  });
}

async function admitAnswerEntry(
  transaction: DatabaseTransaction,
  current: ConversationRow,
  record: AgentTurnRecord,
  command: ProjectAnswerCommand,
  projectContext: AdmittedProjectContext,
  ticketContext: AdmittedTicketContext,
) {
  const db = drizzleTransaction(transaction);
  const question = alias(conversationEntry, "question");
  const answer = alias(conversationEntry, "answer");
  const newer = alias(conversationEntry, "newer");
  const [found] = await db
    .select({
      payload: question.payload,
      answered: exists(
        db
          .select({ id: answer.id })
          .from(answer)
          .where(and(eq(answer.inReplyToEntryId, question.id), eq(answer.kind, "answer"))),
      ),
      superseded: exists(
        db
          .select({ id: newer.id })
          .from(newer)
          .where(
            and(
              eq(newer.conversationId, question.conversationId),
              gt(newer.ordinal, question.ordinal),
              sql<boolean>`${newer.payload}->>'contextId' IS NOT DISTINCT FROM ${question.payload}->>'contextId'`,
              inArray(newer.kind, ["question", "requirement", "user-message"]),
            ),
          ),
      ),
    })
    .from(question)
    .where(
      and(
        eq(question.id, command.questionEntryId),
        eq(question.conversationId, current.id),
        eq(question.kind, "question"),
        sql<boolean>`${question.payload}->>'contextId' IS NOT DISTINCT FROM ${command.contextId ?? null}`,
      ),
    );

  if (!found) throw new CommandError("conflict", "Interview question not found");
  if (found.payload["visibility"] === "developer")
    await projectDevelopmentAuthorityIn(transaction, command.createdBy, command.projectId);
  if (found.answered) throw new CommandError("conflict", "Interview question was already answered");
  if (found.superseded)
    throw new CommandError(
      "conflict",
      "The Interview direction changed. Answer the current question instead.",
    );

  const normalized = normalizeInterviewAnswer(
    interviewQuestionInput.parse(found.payload["question"]),
    command.answer,
  );
  await appendConversationEntry(transaction, current.id, {
    kind: "answer",
    actor: "user",
    mode: "plan",
    body: normalized.labels.join(", "),
    payload: {
      ...normalized,
      commandId: command.commandId,
      turnId: record.id,
      projectContext,
      ...(found.payload["visibility"] === "developer" ? { visibility: "developer" } : {}),
      ...(ticketContext ? { ticketContext } : {}),
    },
    citations: [],
    inReplyToEntryId: command.questionEntryId,
    requirementRevisionId: null,
    createdBy: command.createdBy,
    ...(command.contextId ? { contextId: command.contextId } : {}),
  });
}

function requiresDevelopmentAuthority(command: AgentTurnCommand): boolean {
  if (command.kind !== "project-message") return false;
  return (
    command.intent === "full-planning" ||
    command.intent === "technical-planning" ||
    Boolean(command.sourceCommit)
  );
}

async function isTechnicalDesignCommand(
  tx: DatabaseTransaction,
  conversationID: string,
  command: AgentTurnCommand,
): Promise<boolean> {
  if (command.kind === "project-message") {
    return (
      command.intent === "technical-planning" ||
      (command.intent === undefined && Boolean(command.ticketId) && Boolean(command.sourceCommit))
    );
  }
  if (command.kind === "project-answer") {
    return isTechnicalPlanningAnswer(tx, conversationID, command);
  }
  return false;
}

async function admitProjectTurnInTransaction(
  deps: ProjectTurnAdmissionDeps,
  request: ProjectTurnRequest,
  tx: DatabaseTransaction,
) {
  const { turns, modelSettings, modelConnections, skills } = deps;
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-command:${request.commandId}`}, 0))`;
  // A proposal can bind a draft to a Ticket. Resolve replay before looking for a new draft.
  const previous = await turns.getByCommand(request.commandId, tx);
  if (previous) {
    await projectAuthorityIn(tx, request.createdBy, previous.command.projectId);
    if (previous.command.kind !== request.kind || previous.authority.mode === "build") {
      throw new CommandError(
        "conflict",
        "The Agent command identity was reused with different input",
      );
    }
    return turns.admitIn(
      tx,
      agentTurnCommandInput.parse({
        ...request,
        conversationId: previous.command.conversationId,
      }),
      previous.authority,
    );
  }

  const root = await ensureConversationIn(
    tx,
    request.projectId,
    request.ticketId ?? undefined,
    request.createdBy,
    request.space,
  );
  const current = request.contextId ? await lockConversation(tx, root.id, request.contextId) : root;
  if (!current) throw new CommandError("conflict", "This conversation is read-only.");
  if (current.mode === "build")
    throw new CommandError("conflict", "Build messages belong to the Change Agent");

  const command = agentTurnCommandInput.parse({ ...request, conversationId: current.id });
  if (requiresDevelopmentAuthority(command) && command.kind === "project-message") {
    await projectDevelopmentAuthorityIn(tx, command.createdBy, command.projectId);
    if (!command.ticketId || !command.sourceCommit || current.mode !== "plan")
      throw new CommandError(
        "conflict",
        "Technical Planning needs a selected Ticket and pinned source.",
      );
  }

  const scope = { projectID: request.projectId, userID: request.createdBy };
  const isTechnicalDesign = await isTechnicalDesignCommand(tx, current.id, command);
  const { modelId, modelConnection } = isTechnicalDesign
    ? await resolveTechnicalDesignModel({ modelSettings, modelConnections }, tx, scope)
    : {
        modelId: await modelSettings.resolve("planning", tx, scope),
        modelConnection: await modelConnections.reference("planning", tx),
      };
  const assignedSkills = await skills.resolveAssignment("planning", tx, scope);
  const authority = {
    mode: current.mode,
    conversationVersion: current.version,
    ...(modelConnection ? { modelConnection } : {}),
    modelId,
    skillRevisionIds: assignedSkills.revisionIds,
    requiredSkillRevisionIds: assignedSkills.requiredRevisionIds,
  };

  return turns.admitIn(tx, command, authority, async (admitTx, record) => {
    const locked = await lockConversation(admitTx, current.id, request.contextId);
    if (!locked || locked.mode !== current.mode || locked.version !== current.version)
      throw new CommandError("conflict", "The conversation changed before admission");

    const ticketContext = await admittedTicketContext(admitTx, command.projectId, command.ticketId);
    const projectContext = await admittedProjectContext(
      admitTx,
      command.projectId,
      command.ticketId,
    );

    if (command.kind === "project-message") {
      await admitMessageEntry(admitTx, current, record, command, projectContext, ticketContext);
      return;
    }
    if (command.kind !== "project-answer") throw new Error("Project command required");
    await admitAnswerEntry(admitTx, current, record, command, projectContext, ticketContext);
  });
}

export async function admitProjectTurn(
  deps: ProjectTurnAdmissionDeps,
  request: ProjectTurnRequest,
  transaction?: DatabaseTransaction,
) {
  const admit = (tx: DatabaseTransaction) => admitProjectTurnInTransaction(deps, request, tx);
  if (transaction) return admit(transaction);
  const result = await deps.database.client.begin(admit);
  if (!result.replayed) await offloadTurnMetaBlobs(deps.database, result.turn.id);
  return result;
}
