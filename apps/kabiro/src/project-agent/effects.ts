import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationEntry, ticket } from "#db/schema";
import type { ProjectAgentOutput } from "#domain/conversation/conversation";
import type { TechnicalPlanningBase } from "#domain/requirement/technical-design";
import type { AgentTurnRecord } from "../agent/turn-record";
import { CommandError } from "../command-error";
import {
  appendConversationEntry,
  type BroadcastPhraser,
  broadcastWorkerGateIn,
  lockConversation,
} from "../conversations/api";
import { saveTechnicalDesignIn } from "../technical-design/api";

async function broadcastNeedsReplyIfTicket(
  transaction: DatabaseTransaction,
  projectId: string,
  ticketId: string | null,
  entryId: string,
  prompt: string,
  broadcastPhraser?: BroadcastPhraser,
) {
  if (!ticketId) return;
  await broadcastWorkerGateIn(
    transaction,
    {
      projectId,
      ticketId,
      gate: "needs-reply",
      gateKey: `needs-reply:${ticketId}:${entryId}`,
      summary: prompt,
    },
    broadcastPhraser,
  );
}

async function persistTechnicalDesignOutput(params: {
  transaction: DatabaseTransaction;
  turn: AgentTurnRecord;
  current: NonNullable<Awaited<ReturnType<typeof lockConversation>>>;
  output: Extract<ProjectAgentOutput, { kind: "technical-design" }>;
  technical?: { base: TechnicalPlanningBase; renders: (string | null)[] } | undefined;
}) {
  const { transaction, turn, current, output, technical } = params;
  const { command } = turn;
  if (!technical || !command.ticketId || current.mode !== "plan")
    throw new Error("Technical designs require an admitted Technical Planning task.");
  await saveTechnicalDesignIn(transaction, {
    id: turn.id,
    ticketID: command.ticketId,
    userID: command.createdBy,
    base: technical.base,
    content: output.design,
    citations: output.citations,
    renders: technical.renders,
    turnID: turn.id,
  });
  await appendConversationEntry(transaction, current.id, {
    kind: "agent-message",
    actor: "project-agent",
    mode: "plan",
    body: technical.renders.some((render) => render === null)
      ? `${output.message}\n\nAn optional architecture diagram could not be rendered. Its source is retained in the Technical design.`
      : output.message,
    payload: { visibility: "developer", technicalDesignRevisionId: turn.id },
    citations: output.citations,
    inReplyToEntryId: null,
    requirementRevisionId: null,
    ...(command.contextId ? { contextId: command.contextId } : {}),
  });
}

async function resolveProposedTicket(params: {
  db: ReturnType<typeof drizzleTransaction>;
  output: ProjectAgentOutput;
  current: NonNullable<Awaited<ReturnType<typeof lockConversation>>>;
  projectId: string;
  inputPayload: Record<string, unknown> | undefined;
}) {
  const { db, output, current, projectId, inputPayload } = params;
  if (output.kind !== "requirement") return null;
  const proposedTicket = output.ticket;
  if (!current.ticketId) return proposedTicket;
  const base = z
    .object({ id: z.uuid(), version: z.number().int().positive() })
    .safeParse(inputPayload?.["ticketContext"]);
  if (!base.success || base.data.id !== current.ticketId) return proposedTicket;
  const [request] = await db
    .select({ description: ticket.description })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, current.ticketId),
        eq(ticket.projectId, projectId),
        eq(ticket.version, base.data.version),
      ),
    );
  // The summary and criteria are advisory. Keep authored Request details,
  // including diagnostics/attachments the model may omit, for confirmation
  // and the technical continuation. Read the full exact base, not its
  // potentially truncated model snapshot. Human edits remain authoritative.
  return request?.description.trim()
    ? { ...proposedTicket, description: request.description }
    : proposedTicket;
}

function buildStandardEntryPayload(params: {
  output: Exclude<ProjectAgentOutput, { kind: "technical-design" | "epic" | "round" }>;
  ticketId: string | null;
  proposedTicket: Extract<ProjectAgentOutput, { kind: "requirement" }>["ticket"] | null;
  inputPayload: Record<string, unknown> | undefined;
  developerOnly: boolean;
  fullPlanningSource?: string | undefined;
}): Record<string, unknown> {
  const { output, ticketId, proposedTicket, inputPayload, developerOnly, fullPlanningSource } =
    params;
  const visibility = developerOnly ? { visibility: "developer" } : {};
  if (output.kind === "question") {
    return { message: output.message, question: output.question, ...visibility };
  }
  if (output.kind === "requirement") {
    return {
      ticketId,
      ticket: proposedTicket ?? output.ticket,
      requirement: output.requirement,
      base: inputPayload?.["ticketContext"] ?? null,
      ...(fullPlanningSource ? { fullPlanning: true, sourceCommit: fullPlanningSource } : {}),
      ...visibility,
    };
  }
  return visibility;
}

export async function persistProjectOutput(
  transaction: DatabaseTransaction,
  turn: AgentTurnRecord,
  output: ProjectAgentOutput,
  developerOnly = false,
  technical?: { base: TechnicalPlanningBase; renders: (string | null)[] },
  fullPlanningSource?: string,
  broadcastPhraser?: BroadcastPhraser,
) {
  const { command, authority } = turn;
  if (authority.mode === "build" || !command.conversationId)
    throw new Error("Project turn required");
  const current = await lockConversation(transaction, command.conversationId, command.contextId);
  if (
    !current ||
    current.mode !== authority.mode ||
    current.version !== authority.conversationVersion
  )
    throw new CommandError(
      "conflict",
      "The conversation authority changed before the Agent response",
    );
  if (output.kind === "requirement" && current.mode !== "plan")
    throw new Error("Requirement proposals need Plan mode");
  if (output.kind === "technical-design") {
    await persistTechnicalDesignOutput({ transaction, turn, current, output, technical });
    return;
  }
  const db = drizzleTransaction(transaction);
  const [input] = await db
    .select({ payload: conversationEntry.payload })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, current.id),
        eq(sql<string>`${conversationEntry.payload}->>'commandId'`, command.commandId),
      ),
    )
    .orderBy(desc(conversationEntry.ordinal))
    .limit(1);
  const contextPatch = command.contextId ? { contextId: command.contextId } : {};
  if (output.kind === "epic") {
    if (current.mode !== "plan") throw new Error("Epic proposals require planning authority");
    await appendConversationEntry(transaction, current.id, {
      kind: "requirement",
      actor: "project-agent",
      mode: current.mode,
      body: output.message,
      payload: {
        epicProposal: output.proposal,
        base: input?.payload["ticketContext"] ?? null,
        ...(developerOnly ? { visibility: "developer" } : {}),
      },
      citations: output.citations,
      inReplyToEntryId: null,
      requirementRevisionId: null,
      ...contextPatch,
    });
    return;
  }
  if (output.kind === "round") {
    const question = output.questions[0];
    if (!question) throw new Error("An Interview Round needs a question");
    const created = await appendConversationEntry(transaction, current.id, {
      kind: "question",
      actor: "project-agent",
      mode: current.mode,
      body: question.prompt,
      payload: {
        ...(developerOnly ? { visibility: "developer" } : {}),
        message: output.message,
        question,
        roundId: command.commandId,
        roundQuestions: output.questions,
        roundIndex: 0,
      },
      citations: output.citations,
      inReplyToEntryId: null,
      requirementRevisionId: null,
      ...contextPatch,
    });
    await broadcastNeedsReplyIfTicket(
      transaction,
      command.projectId,
      current.ticketId,
      created.id,
      question.prompt,
      broadcastPhraser,
    );
    return;
  }
  const proposedTicket = await resolveProposedTicket({
    db,
    output,
    current,
    projectId: command.projectId,
    inputPayload: input?.payload,
  });
  // A model response is a proposal, never authority to replace an authored document.
  const entryKind =
    output.kind === "question"
      ? "question"
      : output.kind === "requirement"
        ? "requirement"
        : "agent-message";
  const created = await appendConversationEntry(transaction, current.id, {
    kind: entryKind,
    actor: "project-agent",
    mode: current.mode,
    body: output.kind === "question" ? output.question.prompt : output.message,
    payload: buildStandardEntryPayload({
      output,
      ticketId: current.ticketId,
      proposedTicket,
      inputPayload: input?.payload,
      developerOnly,
      fullPlanningSource,
    }),
    citations: output.citations,
    inReplyToEntryId: null,
    requirementRevisionId: null,
    ...contextPatch,
  });
  if (output.kind === "question") {
    await broadcastNeedsReplyIfTicket(
      transaction,
      command.projectId,
      current.ticketId,
      created.id,
      output.question.prompt,
      broadcastPhraser,
    );
  }
}
