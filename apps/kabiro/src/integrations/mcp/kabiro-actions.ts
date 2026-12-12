import { createHash } from "node:crypto";
import { and, eq, sql as expression, gt, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { agentTurn, conversationEntry, epic, ticket } from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import type { AgentTurnRecord } from "../../agents/agent/turn-record";
import { appendConversationEntry } from "../../agents/conversations/api";
import type { projectReadInput, projectSearchInput } from "../../agents/orchestrator/api";
import { createAgentTurnAuthority } from "../../agents/turn-authority/api";
import { CommandError } from "../../shared/command-error";

const actionKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export const kabiroCreateTicketInput = z.strictObject({
  key: actionKey,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).default(""),
  stage: z.enum(["ideas", "requirements"]).default("requirements"),
});

export const kabiroCreateEpicInput = z.strictObject({
  key: actionKey,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).default(""),
  parentId: z.uuid().nullable().optional(),
});

export const kabiroAssignEpicInput = z.strictObject({
  key: actionKey,
  ticketId: z.uuid(),
  epicId: z.uuid().nullable(),
});

export const kabiroUpdateTicketInput = z
  .strictObject({
    key: actionKey,
    ticketId: z.uuid(),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(10_000).optional(),
    stage: z.enum(["ideas", "requirements"]).optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined || value.description !== undefined || value.stage !== undefined,
    { message: "Provide at least one field to update (title, description, or stage)." },
  );

export const kabiroOpenViewInput = z.strictObject({
  key: actionKey,
  target: z.enum(["board", "ticket", "epic", "wiki", "ide", "preview", "settings"]),
  id: z.uuid().optional(),
  split: z.boolean().optional(),
});

export const kabiroWorkerStatusInput = z.strictObject({
  ticketId: z.uuid(),
});

export const kabiroRouteToWorkerInput = z.strictObject({
  key: actionKey,
  ticketId: z.uuid(),
  instruction: z.string().trim().min(1).max(4_000),
});

export const kabiroStopWorkerInput = z.strictObject({
  key: actionKey,
  ticketId: z.uuid(),
  reason: z.string().trim().max(300).optional(),
});

export type ActionCitation = {
  source: "ticket" | "epic";
  id: string;
  label: string;
  reference: number;
};

type DrizzleDB = ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>;

export type KabiroMCPInput = {
  database: ReturnType<typeof createDatabase>;
  turn: AgentTurnRecord;
  ownerToken: string;
  signal: AbortSignal;
  authorize(): Promise<void>;
  canDevelop?: () => Promise<boolean>;
  requireDevelopment?: () => Promise<void>;
  coordinator?: {
    promptWorker(
      changeID: string,
      text: string,
      userID: string,
      commandID: string,
    ): Promise<unknown>;
    stopWorker(changeID: string): Promise<unknown>;
  };
  search(args: z.infer<typeof projectSearchInput>): Promise<unknown>;
  read(args: z.infer<typeof projectReadInput>): Promise<unknown>;
  created?(id: string): void;
  observedTicket?(id: string): void;
};

export const idempotentWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function deterministicUUID(seed: string) {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function escapeMarkdown(text: string) {
  return text.replace(/[\\`*_{}[\]<>]/g, "\\$&");
}

export function inputDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function canCreateKabiroTicket(turn: AgentTurnRecord) {
  return (
    turn.authority.mode === "plan" &&
    turn.command.kind === "project-message" &&
    turn.command.ticketId === null &&
    !turn.command.intent
  );
}

export function jsonToolResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

export async function loadProjectTicket(
  db: DrizzleDB,
  projectId: string,
  ticketId: string,
  notFoundMessage = "Ticket not found in this Project.",
) {
  const [row] = await db
    .select({
      id: ticket.id,
      title: ticket.title,
      description: ticket.description,
      state: ticket.state,
      updatedAt: expression<string>`${ticket.updatedAt}::text`,
    })
    .from(ticket)
    .where(and(eq(ticket.id, ticketId), eq(ticket.projectId, projectId), isNull(ticket.trashedAt)))
    .limit(1);
  if (!row) throw new CommandError("not-found", notFoundMessage);
  return row;
}

async function loadProjectEpic(
  db: DrizzleDB,
  projectId: string,
  epicId: string,
  notFoundMessage = "Epic not found in this Project.",
) {
  const [row] = await db
    .select({ id: epic.id, title: epic.title })
    .from(epic)
    .where(and(eq(epic.id, epicId), eq(epic.projectId, projectId)))
    .limit(1);
  if (!row) throw new CommandError("not-found", notFoundMessage);
  return row;
}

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
  sql: DatabaseTransaction,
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
      if (parentId)
        await loadProjectEpic(
          db,
          turn.command.projectId,
          parentId,
          "Parent Epic not found in this Project.",
        );
      const id = deterministicUUID(`kabiro-epic:${turn.id}:${input.key}`);
      await db.insert(epic).values({
        id,
        projectId: turn.command.projectId,
        parentId,
        title: input.title,
        description: input.description,
        createdBy: turn.command.createdBy,
      });
      await notifyInvalidation(db, { projectId: turn.command.projectId, scope: "planning" });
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
      const targetTicket = await loadProjectTicket(db, turn.command.projectId, input.ticketId);
      const epicTitle = input.epicId
        ? (await loadProjectEpic(db, turn.command.projectId, input.epicId)).title
        : null;
      await db
        .update(ticket)
        .set({
          epicId: input.epicId,
          version: expression`${ticket.version} + 1`,
          updatedAt: expression`now()`,
        })
        .where(and(eq(ticket.id, targetTicket.id), eq(ticket.projectId, turn.command.projectId)));
      await notifyInvalidation(
        db,
        ticketInvalidationEvents({
          projectId: turn.command.projectId,
          ticketId: targetTicket.id,
          planning: true,
          conversation: true,
        }),
      );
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
      const targetTicket = await loadProjectTicket(db, turn.command.projectId, input.ticketId);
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
      await notifyInvalidation(
        db,
        ticketInvalidationEvents({
          projectId: turn.command.projectId,
          ticketId: targetTicket.id,
          planning: true,
          conversation: true,
        }),
      );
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
        await loadProjectTicket(db, turn.command.projectId, input.id);
      } else if (input.target === "epic") {
        if (!input.id) throw new CommandError("invalid", "Opening an Epic requires its id.");
        await loadProjectEpic(db, turn.command.projectId, input.id);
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
