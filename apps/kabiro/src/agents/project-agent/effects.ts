import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationEntry, ticket } from "#db/schema";
import type { ProjectAgentOutput } from "#domain/conversation/conversation";
import type { TechnicalPlanningBase } from "#domain/requirement/technical-design";
import { saveTechnicalDesignIn } from "../../planning/technical-design/api";
import { CommandError } from "../../shared/command-error";
import type { AgentTurnRecord } from "../agent/turn-record";
import {
  appendConversationEntry,
  type BroadcastPhraser,
  broadcastWorkerGateIn,
  lockConversation,
} from "../conversations/api";

async function resolveProposedTicket(
  db: ReturnType<typeof drizzleTransaction>,
  output: ProjectAgentOutput,
  current: NonNullable<Awaited<ReturnType<typeof lockConversation>>>,
  projectId: string,
  inputPayload: Record<string, unknown> | undefined,
) {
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

function buildStandardPayload(
  output: Exclude<ProjectAgentOutput, { kind: "technical-design" | "epic" | "round" }>,
  ticketId: string | null,
  proposedTicket: Extract<ProjectAgentOutput, { kind: "requirement" }>["ticket"] | null,
  inputPayload: Record<string, unknown> | undefined,
  visibility: Record<string, string>,
  fullPlanningSource?: string,
): Record<string, unknown> {
  if (output.kind === "question")
    return { message: output.message, question: output.question, ...visibility };
  if (output.kind === "requirement")
    return {
      ticketId,
      ticket: proposedTicket ?? output.ticket,
      requirement: output.requirement,
      base: inputPayload?.["ticketContext"] ?? null,
      ...(fullPlanningSource ? { fullPlanning: true, sourceCommit: fullPlanningSource } : {}),
      ...visibility,
    };
  return visibility;
}

export async function persistProjectOutput(
  transaction: DatabaseTransaction,
  turn: AgentTurnRecord,
  output: ProjectAgentOutput,
  developerOnly = false,
  technical?: {
    base: TechnicalPlanningBase;
    renders: (string | null)[];
    preparedRenders?: (string | null)[];
  },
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

  const appendAgentEntry = (
    kind: "agent-message" | "question" | "requirement",
    body: string,
    payload: Record<string, unknown>,
    mode: "plan" | "build" = current.mode,
  ) =>
    appendConversationEntry(transaction, current.id, {
      kind,
      actor: "project-agent",
      mode: mode as "plan",
      body,
      payload,
      citations: output.citations,
      inReplyToEntryId: null,
      requirementRevisionId: null,
      ...(command.contextId ? { contextId: command.contextId } : {}),
    });

  if (output.kind === "technical-design") {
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
      preparedRenders: technical.preparedRenders,
      turnID: turn.id,
    });
    await appendAgentEntry(
      "agent-message",
      technical.renders.some((render) => render === null)
        ? `${output.message}\n\nAn optional architecture diagram could not be rendered. Its source is retained in the Technical design.`
        : output.message,
      { visibility: "developer", technicalDesignRevisionId: turn.id },
      "plan",
    );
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
  const visibility = developerOnly ? { visibility: "developer" } : {};

  if (output.kind === "epic") {
    if (current.mode !== "plan") throw new Error("Epic proposals require planning authority");
    await appendAgentEntry("requirement", output.message, {
      epicProposal: output.proposal,
      base: input?.payload["ticketContext"] ?? null,
      ...visibility,
    });
    return;
  }

  const broadcastNeedsReply = (entryId: string, prompt: string) =>
    current.ticketId
      ? broadcastWorkerGateIn(
          transaction,
          {
            projectId: command.projectId,
            ticketId: current.ticketId,
            gate: "needs-reply",
            gateKey: `needs-reply:${current.ticketId}:${entryId}`,
            summary: prompt,
          },
          broadcastPhraser,
        )
      : undefined;

  if (output.kind === "round") {
    const question = output.questions[0];
    if (!question) throw new Error("An Interview Round needs a question");
    const created = await appendAgentEntry("question", question.prompt, {
      ...visibility,
      message: output.message,
      question,
      roundId: command.commandId,
      roundQuestions: output.questions,
      roundIndex: 0,
    });
    await broadcastNeedsReply(created.id, question.prompt);
    return;
  }

  const proposedTicket = await resolveProposedTicket(
    db,
    output,
    current,
    command.projectId,
    input?.payload,
  );
  // A model response is a proposal, never authority to replace an authored document.
  const entryKind =
    output.kind === "question"
      ? "question"
      : output.kind === "requirement"
        ? "requirement"
        : "agent-message";
  const created = await appendAgentEntry(
    entryKind,
    output.kind === "question" ? output.question.prompt : output.message,
    buildStandardPayload(
      output,
      current.ticketId,
      proposedTicket,
      input?.payload,
      visibility,
      fullPlanningSource,
    ),
  );
  if (output.kind === "question") await broadcastNeedsReply(created.id, output.question.prompt);
}
