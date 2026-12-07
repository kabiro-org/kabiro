import { and, eq, sql as expression, gt, inArray, isNull } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { agentTurn, conversationEntry, epic, ticket } from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import type { AgentTurnRecord } from "../agent/turn-record";
import { createAgentTurnAuthority } from "../turn-authority/api";
import { CommandError } from "../command-error";
import { appendConversationEntry } from "../conversations/api";
import {
  type ActionCitation,
  canCreateKabiroTicket,
  type DrizzleDB,
  deterministicUUID,
  escapeMarkdown,
  inputDigest,
  kabiroAssignEpicInput,
  kabiroCreateEpicInput,
  kabiroCreateTicketInput,
  kabiroOpenViewInput,
  kabiroUpdateTicketInput,
  type SqlTransaction,
} from "./kabiro-schemas";

export async function findActionReceipt<T>(
  db: DrizzleDB,
  conversationID: string,
  turnID: string,
  key: string,
  digest: string,
  conflictMessage: string,
): Promise<T | undefined> {
  const [previous] = await db
    .select({
      payload: expression<{
        kabiroAction: { digest: string; result: T };
      }>`${conversationEntry.payload}`,
    })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationID),
        eq(expression<string>`${conversationEntry.payload}#>>'{kabiroAction,turnId}'`, turnID),
        eq(expression<string>`${conversationEntry.payload}#>>'{kabiroAction,key}'`, key),
      ),
    )
    .limit(1);
  if (!previous) return undefined;
  if (previous.payload.kabiroAction.digest !== digest)
    throw new CommandError("conflict", conflictMessage);
  return previous.payload.kabiroAction.result;
}

export type ActionReceiptEntry = {
  kind: string;
  key: string;
  digest: string;
  body: string;
  result: unknown;
  citations: ActionCitation[];
};

export async function appendActionReceipt(
  sql: SqlTransaction,
  turn: AgentTurnRecord,
  conversationID: string,
  entry: ActionReceiptEntry,
) {
  await appendConversationEntry(sql, conversationID, {
    kind: "agent-message",
    actor: "system",
    mode: "plan",
    body: entry.body,
    payload: {
      kabiroAction: {
        kind: entry.kind,
        turnId: turn.id,
        key: entry.key,
        digest: entry.digest,
        result: entry.result,
      },
    },
    citations: entry.citations,
    inReplyToEntryId: null,
    requirementRevisionId: null,
    ...(turn.command.contextId ? { contextId: turn.command.contextId } : {}),
  });
}

async function assertTurnLive(db: DrizzleDB, turnID: string, ownerToken: string) {
  const [live] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.id, turnID),
        eq(agentTurn.ownerToken, ownerToken),
        gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        inArray(agentTurn.state, ["dispatching", "running"]),
      ),
    );
  if (!live) throw new CommandError("forbidden", "Kabiro action ownership expired before commit.");
}

function createIdempotentChatAction<Input extends { key: string }, Outcome>(
  database: ReturnType<typeof createDatabase>,
  config: {
    schema: z.ZodType<Input>;
    kind: string;
    forbiddenMessage: string;
    conflictMessage: string;
    verifyLiveBeforeCommit?: boolean;
    execute(context: {
      db: ReturnType<typeof drizzleTransaction>;
      turn: AgentTurnRecord;
      input: Input;
    }): Promise<{
      outcome: Outcome;
      body: string;
      citations: ActionCitation[];
    }>;
  },
) {
  const turns = createAgentTurnAuthority(database);
  return async (turnID: string, ownerToken: string, value: unknown, signal: AbortSignal) => {
    const input = config.schema.parse(value);
    signal.throwIfAborted();
    const turn = await turns.get(turnID);
    if (!turn || !canCreateKabiroTicket(turn) || !turn.command.conversationId)
      throw new CommandError("forbidden", config.forbiddenMessage);
    const conversationID = turn.command.conversationId;
    const digest = inputDigest(input);
    let outcome: Outcome | undefined;
    const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
      signal.throwIfAborted();
      const db = drizzleTransaction(sql);
      const cached = await findActionReceipt<Outcome>(
        db,
        conversationID,
        turnID,
        input.key,
        digest,
        config.conflictMessage,
      );
      if (cached !== undefined) {
        outcome = cached;
        return;
      }
      const executed = await config.execute({ db, turn, input });
      outcome = executed.outcome;
      await appendActionReceipt(sql, turn, conversationID, {
        kind: config.kind,
        key: input.key,
        digest,
        body: executed.body,
        result: executed.outcome,
        citations: executed.citations,
      });
      if (config.verifyLiveBeforeCommit !== false) {
        signal.throwIfAborted();
        await assertTurnLive(db, turnID, ownerToken);
      }
    });
    if (!allowed || outcome === undefined)
      throw new CommandError("forbidden", "Kabiro action no longer owns this conversation.");
    return outcome;
  };
}

export function createKabiroTicketCommand(database: ReturnType<typeof createDatabase>) {
  return createIdempotentChatAction(database, {
    schema: kabiroCreateTicketInput,
    kind: "create-ticket",
    forbiddenMessage: "Ticket creation requires an active personal Project chat.",
    conflictMessage: "This action key already created a different Ticket.",
    async execute({ db, turn, input }) {
      const outcome = await createPlanningTicketIn(db, turn.command.createdBy, {
        id: deterministicUUID(`kabiro-ticket:${turn.id}:${input.key}`),
        projectId: turn.command.projectId,
        title: input.title,
        description: input.description,
        state: input.stage === "ideas" ? "inbox" : "ready",
      });
      return {
        outcome,
        body: `Created **${escapeMarkdown(input.title)}** in ${input.stage === "ideas" ? "Ideas" : "Requirements"}.[^1]`,
        citations: [{ source: "ticket", id: outcome.id, label: outcome.title, reference: 1 }],
      };
    },
  });
}

export function createKabiroEpicCommand(database: ReturnType<typeof createDatabase>) {
  return createIdempotentChatAction(database, {
    schema: kabiroCreateEpicInput,
    kind: "create-epic",
    forbiddenMessage: "Epic creation requires an active personal Project chat.",
    conflictMessage: "This action key already created a different Epic.",
    async execute({ db, turn, input }) {
      const parentId = input.parentId ?? null;
      if (parentId) {
        const [parentRow] = await db
          .select({ id: epic.id })
          .from(epic)
          .where(and(eq(epic.id, parentId), eq(epic.projectId, turn.command.projectId)))
          .limit(1);
        if (!parentRow)
          throw new CommandError("not-found", "Parent Epic not found in this Project.");
      }
      const id = deterministicUUID(`kabiro-epic:${turn.id}:${input.key}`);
      await db.insert(epic).values({
        id,
        projectId: turn.command.projectId,
        parentId,
        title: input.title,
        description: input.description,
        createdBy: turn.command.createdBy,
      });
      return {
        outcome: { id, projectId: turn.command.projectId, title: input.title, parentId },
        body: `Created Epic **${escapeMarkdown(input.title)}**.[^1]`,
        citations: [{ source: "epic", id, label: input.title, reference: 1 }],
      };
    },
  });
}

export function assignKabiroEpicCommand(database: ReturnType<typeof createDatabase>) {
  return createIdempotentChatAction(database, {
    schema: kabiroAssignEpicInput,
    kind: "assign-epic",
    forbiddenMessage: "Epic assignment requires an active personal Project chat.",
    conflictMessage: "This action key already assigned a different Epic.",
    async execute({ db, turn, input }) {
      const [targetTicket] = await db
        .select({ id: ticket.id, title: ticket.title })
        .from(ticket)
        .where(
          and(
            eq(ticket.id, input.ticketId),
            eq(ticket.projectId, turn.command.projectId),
            isNull(ticket.trashedAt),
          ),
        )
        .limit(1);
      if (!targetTicket) throw new CommandError("not-found", "Ticket not found in this Project.");
      let epicTitle: string | null = null;
      if (input.epicId) {
        const [targetEpic] = await db
          .select({ id: epic.id, title: epic.title })
          .from(epic)
          .where(and(eq(epic.id, input.epicId), eq(epic.projectId, turn.command.projectId)))
          .limit(1);
        if (!targetEpic) throw new CommandError("not-found", "Epic not found in this Project.");
        epicTitle = targetEpic.title;
      }
      await db
        .update(ticket)
        .set({
          epicId: input.epicId,
          version: expression`${ticket.version} + 1`,
          updatedAt: expression`now()`,
        })
        .where(and(eq(ticket.id, targetTicket.id), eq(ticket.projectId, turn.command.projectId)));
      return {
        outcome: {
          ticketId: targetTicket.id,
          title: targetTicket.title,
          epicId: input.epicId,
          epicTitle,
        },
        body: epicTitle
          ? `Assigned **${escapeMarkdown(targetTicket.title)}** to Epic **${escapeMarkdown(epicTitle)}**.[^1]`
          : `Removed **${escapeMarkdown(targetTicket.title)}** from its Epic.[^1]`,
        citations: [
          { source: "ticket", id: targetTicket.id, label: targetTicket.title, reference: 1 },
        ],
      };
    },
  });
}

export function updateKabiroTicketCommand(database: ReturnType<typeof createDatabase>) {
  return createIdempotentChatAction(database, {
    schema: kabiroUpdateTicketInput,
    kind: "update-ticket",
    forbiddenMessage: "Ticket updates require an active personal Project chat.",
    conflictMessage: "This action key already updated a different Ticket.",
    async execute({ db, turn, input }) {
      const [targetTicket] = await db
        .select({
          id: ticket.id,
          title: ticket.title,
          description: ticket.description,
          state: ticket.state,
        })
        .from(ticket)
        .where(
          and(
            eq(ticket.id, input.ticketId),
            eq(ticket.projectId, turn.command.projectId),
            isNull(ticket.trashedAt),
          ),
        )
        .limit(1);
      if (!targetTicket) throw new CommandError("not-found", "Ticket not found in this Project.");
      if (targetTicket.state !== "inbox" && targetTicket.state !== "ready")
        throw new CommandError(
          "conflict",
          "Only planning Tickets in Ideas or Requirements can be updated directly.",
        );
      const nextTitle = input.title ?? targetTicket.title;
      const nextDescription = input.description ?? targetTicket.description;
      const nextState =
        input.stage === "ideas"
          ? "inbox"
          : input.stage === "requirements"
            ? "ready"
            : targetTicket.state;
      await db
        .update(ticket)
        .set({
          title: nextTitle,
          description: nextDescription,
          state: nextState,
          version: expression`${ticket.version} + 1`,
          updatedAt: expression`now()`,
        })
        .where(and(eq(ticket.id, targetTicket.id), eq(ticket.projectId, turn.command.projectId)));
      return {
        outcome: {
          id: targetTicket.id,
          projectId: turn.command.projectId,
          title: nextTitle,
          state: nextState,
        },
        body: `Updated planning Ticket **${escapeMarkdown(nextTitle)}**.[^1]`,
        citations: [{ source: "ticket", id: targetTicket.id, label: nextTitle, reference: 1 }],
      };
    },
  });
}

export function openKabiroViewCommand(database: ReturnType<typeof createDatabase>) {
  return createIdempotentChatAction(database, {
    schema: kabiroOpenViewInput,
    kind: "open-view",
    forbiddenMessage: "Opening views requires an active personal Project chat.",
    conflictMessage: "This action key already requested a different view.",
    verifyLiveBeforeCommit: false,
    async execute({ db, turn, input }) {
      if (input.target === "ticket") {
        if (!input.id) throw new CommandError("invalid", "Opening a Ticket requires its id.");
        const [targetTicket] = await db
          .select({ id: ticket.id })
          .from(ticket)
          .where(
            and(
              eq(ticket.id, input.id),
              eq(ticket.projectId, turn.command.projectId),
              isNull(ticket.trashedAt),
            ),
          )
          .limit(1);
        if (!targetTicket) throw new CommandError("not-found", "Ticket not found in this Project.");
      } else if (input.target === "epic") {
        if (!input.id) throw new CommandError("invalid", "Opening an Epic requires its id.");
        const [targetEpic] = await db
          .select({ id: epic.id })
          .from(epic)
          .where(and(eq(epic.id, input.id), eq(epic.projectId, turn.command.projectId)))
          .limit(1);
        if (!targetEpic) throw new CommandError("not-found", "Epic not found in this Project.");
      }
      return {
        outcome: {
          target: input.target,
          ...(input.id ? { id: input.id } : {}),
          ...(input.split !== undefined ? { split: input.split } : {}),
        },
        body: `Opening ${input.target}.`,
        citations: [],
      };
    },
  });
}
