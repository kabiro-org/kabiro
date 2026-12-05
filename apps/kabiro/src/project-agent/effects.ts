import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { ProjectAgentOutput } from "#domain/conversation/conversation";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationEntry, ticket } from "#db/schema";
import type { TechnicalPlanningBase } from "#domain/requirement/technical-design";
import type { AgentTurnRecord } from "../agent/turn-record";
import { CommandError } from "../command-error";
import {
  appendConversationEntry,
  broadcastWorkerGateIn,
  lockConversation,
} from "../conversations/api";
import { saveTechnicalDesignIn } from "../technical-design/api";

export async function persistProjectOutput(
  transaction: DatabaseTransaction,
  turn: AgentTurnRecord,
  output: ProjectAgentOutput,
  developerOnly = false,
  technical?: { base: TechnicalPlanningBase; renders: (string | null)[] },
  fullPlanningSource?: string,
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
  let proposedTicket = output.kind === "requirement" ? output.ticket : null;
  if (proposedTicket && current.ticketId) {
    const base = z
      .object({ id: z.uuid(), version: z.number().int().positive() })
      .safeParse(input?.payload["ticketContext"]);
    if (base.success && base.data.id === current.ticketId) {
      const [request] = await db
        .select({ description: ticket.description })
        .from(ticket)
        .where(
          and(
            eq(ticket.id, current.ticketId),
            eq(ticket.projectId, command.projectId),
            eq(ticket.version, base.data.version),
          ),
        );
      // The summary and criteria are advisory. Keep authored Request details,
      // including diagnostics/attachments the model may omit, for confirmation
      // and the technical continuation. Read the full exact base, not its
      // potentially truncated model snapshot. Human edits remain authoritative.
      if (request?.description.trim())
        proposedTicket = { ...proposedTicket, description: request.description };
    }
  }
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
      ...(command.contextId ? { contextId: command.contextId } : {}),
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
      ...(command.contextId ? { contextId: command.contextId } : {}),
    });
    if (current.ticketId) {
      await broadcastWorkerGateIn(transaction, {
        projectId: command.projectId,
        ticketId: current.ticketId,
        gate: "needs-reply",
        gateKey: `needs-reply:${current.ticketId}:${created.id}`,
        summary: question.prompt,
      });
    }
    return;
  }
  // A model response is a proposal, never authority to replace an authored document.
  const created = await appendConversationEntry(transaction, current.id, {
    kind:
      output.kind === "question"
        ? "question"
        : output.kind === "requirement"
          ? "requirement"
          : "agent-message",
    actor: "project-agent",
    mode: current.mode,
    body: output.kind === "question" ? output.question.prompt : output.message,
    payload:
      output.kind === "question"
        ? {
            message: output.message,
            question: output.question,
            ...(developerOnly ? { visibility: "developer" } : {}),
          }
        : output.kind === "requirement"
          ? {
              ticketId: current.ticketId,
              ticket: proposedTicket ?? output.ticket,
              requirement: output.requirement,
              base: input?.payload["ticketContext"] ?? null,
              ...(fullPlanningSource
                ? { fullPlanning: true, sourceCommit: fullPlanningSource }
                : {}),
              ...(developerOnly ? { visibility: "developer" } : {}),
            }
          : developerOnly
            ? { visibility: "developer" }
            : {},
    citations: output.citations,
    inReplyToEntryId: null,
    requirementRevisionId: null,
    ...(command.contextId ? { contextId: command.contextId } : {}),
  });
  if (output.kind === "question" && current.ticketId) {
    await broadcastWorkerGateIn(transaction, {
      projectId: command.projectId,
      ticketId: current.ticketId,
      gate: "needs-reply",
      gateKey: `needs-reply:${current.ticketId}:${created.id}`,
      summary: output.question.prompt,
    });
  }
}
