import { createHash, timingSafeEqual } from "node:crypto";
import { and, asc, eq, sql as expression, inArray, isNotNull, ne } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurnInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { agentTurn } from "#db/schema";
import {
  type AgentTurnAuthority,
  type AgentTurnCommand,
  agentTurnAuthorityInput,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
} from "#domain/agent-execution";
import type { AgentTurnState, NonTicketConversationSpace } from "#domain/conversation";
import { formatUuidV5 } from "#domain/schema-primitives";
import { mentionedPeople } from "#domain/ticket";
import { freezeAttachmentContextIn } from "../../planning/attachments/api";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
  projectAuthorityIn,
} from "../../platform/access/authority";
import { quarantineExpiredProjectTurn } from "../../platform/installation/maintenance";
import { CommandError } from "../../shared/command-error";

type AgentTurnRecord = {
  id: string;
  commandId: string;
  command: AgentTurnCommand;
  authority: AgentTurnAuthority;
  state: AgentTurnState;
  outcomeSummary: string | null;
};

type Database = ReturnType<typeof createDatabase>;
type TurnRow = typeof agentTurn.$inferSelect;

export const LIVE_TURN_STATES: AgentTurnState[] = ["pending", "dispatching", "running"];
export const DISPATCHED_TURN_STATES: AgentTurnState[] = ["dispatching", "running"];

function toTurnRecord(row: TurnRow): AgentTurnRecord {
  return {
    id: row.id,
    commandId: row.commandId,
    command: row.input as AgentTurnCommand,
    authority: row.authority as AgentTurnAuthority,
    state: row.state,
    outcomeSummary: row.outcomeSummary,
  };
}

export const deterministicUuidV5 = (seed: string): string =>
  formatUuidV5(createHash("sha256").update(seed).digest());

export function timingSafeEqualString(candidate: string | null, expected: string): boolean {
  if (candidate === null) return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

const stateWhere = (states: AgentTurnState | AgentTurnState[]) =>
  Array.isArray(states) ? inArray(agentTurn.state, states) : eq(agentTurn.state, states);

const turnInStates = (id: string, states: AgentTurnState | AgentTurnState[]) =>
  and(eq(agentTurn.id, id), stateWhere(states));

const settledFields = (state: "completed" | "failed" | "stopped", summary: string) => {
  if (summary.length > 2_000) throw new Error("Agent outcome summary is too large");
  return {
    state,
    outcomeSummary: summary,
    updatedAt: expression`now()`,
  };
};

export type CommandScopeExpectation = {
  projectId: string;
  createdBy: string;
  kind: AgentTurnCommand["kind"];
  ticketId: string | null;
  conversationId?: string | null | undefined;
  changeId?: string | undefined;
  reviewId?: string | undefined;
  space?: NonTicketConversationSpace | undefined;
  contextId?: string | null | undefined;
  questionEntryId?: string | undefined;
  text?: string | undefined;
};

const COMMAND_REUSE_CONFLICT = "The Agent command identity was reused with different input";

const commandSpace = (ticketId: string | null, space?: NonTicketConversationSpace) =>
  ticketId ? "project" : (space ?? "project");

function sameCommandTarget(existing: AgentTurnCommand, expected: CommandScopeExpectation): boolean {
  if ("changeId" in existing) {
    if (existing.changeId !== expected.changeId) return false;
    return existing.kind !== "change-review" || existing.reviewId === expected.reviewId;
  }
  if (
    commandSpace(existing.ticketId, existing.space) !==
    commandSpace(expected.ticketId, expected.space)
  ) {
    return false;
  }
  return (
    existing.kind !== "project-answer" || existing.questionEntryId === expected.questionEntryId
  );
}

export function assertSameCommandScope(
  existing: AgentTurnCommand,
  expected: CommandScopeExpectation,
  options?: { checkContextId?: boolean },
): void {
  const sameBase =
    existing.projectId === expected.projectId &&
    existing.createdBy === expected.createdBy &&
    existing.kind === expected.kind &&
    existing.ticketId === expected.ticketId;
  const sameConversation =
    expected.conversationId === undefined || existing.conversationId === expected.conversationId;
  const sameContext =
    !(options?.checkContextId ?? true) ||
    (existing.contextId ?? null) === (expected.contextId ?? null);
  const sameText =
    !("text" in existing) || expected.text === undefined || existing.text === expected.text;
  if (
    !sameBase ||
    !sameConversation ||
    !sameContext ||
    !sameText ||
    !sameCommandTarget(existing, expected)
  ) {
    throw new CommandError("conflict", COMMAND_REUSE_CONFLICT);
  }
}

export async function appendLoadedSkillRevisionIdsIn(
  sql: DatabaseTransaction,
  turnID: string,
  revisionIDs: readonly string[],
) {
  const uniqueIDs = [...new Set(revisionIDs)];
  if (!uniqueIDs.length) return;
  const encoded = JSON.stringify(uniqueIDs);
  const existing = expression`COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb)`;
  await drizzleTransaction(sql)
    .update(agentTurn)
    .set({
      meta: expression`jsonb_set(${agentTurn.meta}, '{loadedSkillRevisionIds}', ${existing} || COALESCE((SELECT jsonb_agg(to_jsonb(id) ORDER BY ord) FROM jsonb_array_elements_text(${encoded}::text::jsonb) WITH ORDINALITY AS incoming(id, ord) WHERE NOT (${existing} ? incoming.id)), '[]'::jsonb), true)`,
    })
    .where(
      and(
        eq(agentTurn.id, turnID),
        expression`NOT (${existing} ?& ARRAY(SELECT jsonb_array_elements_text(${encoded}::text::jsonb)))`,
      ),
    );
}

async function checkTurnExecutionIn(
  sql: DatabaseTransaction,
  id: string,
  forward?: (sql: DatabaseTransaction) => Promise<void>,
) {
  const [row] = await drizzleTransaction(sql)
    .select({ createdBy: agentTurn.createdBy, projectId: agentTurn.projectId })
    .from(agentTurn)
    .where(turnInStates(id, LIVE_TURN_STATES));
  if (!row) return false;
  try {
    await projectAuthorityIn(sql, row.createdBy, row.projectId);
  } catch (cause) {
    if (cause instanceof CommandError) return false;
    throw cause;
  }
  await forward?.(sql);
  return true;
}

export function createAgentTurnAuthority(database: Database) {
  return {
    async get(id: string) {
      const [row] = await database.db.select().from(agentTurn).where(eq(agentTurn.id, id));
      return row ? toTurnRecord(row) : null;
    },
    validateExecutionIn: checkTurnExecutionIn,
    validateExecution: (id: string, forward?: (sql: DatabaseTransaction) => Promise<void>) =>
      database.client.begin((sql) => checkTurnExecutionIn(sql, id, forward)),
  };
}

export type TurnMcpBinding = {
  admitMcpIn?: (
    database: Database,
    transaction: DatabaseTransaction,
    turnId: string,
    projectId: string,
    userId: string,
    role: "build" | "planning",
    personal?: boolean,
  ) => Promise<void>;
  inputTicketAssignmentsIn?: (
    database: Database,
    transaction: DatabaseTransaction,
    ticketId: string,
    projectId: string,
    userId: string,
  ) => Promise<readonly { connectionId: string; [key: string]: unknown }[]>;
};

let defaultTurnMcpBinding: TurnMcpBinding | undefined;

export function configureDefaultTurnMcpBinding(binding: TurnMcpBinding | undefined) {
  defaultTurnMcpBinding = binding;
}

async function bindAdmittedTurnMcpIn(
  database: Database,
  transaction: DatabaseTransaction,
  record: AgentTurnRecord,
  mcpBinding?: TurnMcpBinding,
) {
  const { command, authority } = record;
  if (authority.mode === "build" && authority.review) return;
  const db = drizzleTransaction(transaction);
  const [initial] =
    authority.mode === "build" && "changeId" in command
      ? await db
          .select({ meta: agentTurn.meta })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.changeId, command.changeId),
              ne(agentTurn.id, record.id),
              expression`${agentTurn.input}->>'kind' <> 'change-review'`,
            ),
          )
          .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
          .limit(1)
      : [];
  if (initial) {
    const entries = Object.entries(initial.meta.admittedMcp ?? {});
    if (entries.length) {
      const copied = Object.fromEntries(entries.map(([k, v]) => [k, { ...v, turnId: record.id }]));
      await db
        .update(agentTurn)
        .set({
          meta: expression`${agentTurn.meta} || jsonb_build_object('admittedMcp', ${JSON.stringify(copied)}::text::jsonb)`,
        })
        .where(eq(agentTurn.id, record.id));
    }
    return;
  }
  const binding = mcpBinding ?? defaultTurnMcpBinding;
  const inputSources =
    authority.mode === "build" && command.ticketId && binding?.inputTicketAssignmentsIn
      ? await binding.inputTicketAssignmentsIn(
          database,
          transaction,
          command.ticketId,
          command.projectId,
          command.createdBy,
        )
      : [];
  if (inputSources.length) {
    const admitted = Object.fromEntries(
      inputSources.map((s) => [s.connectionId, { ...s, turnId: record.id, required: true }]),
    );
    await db
      .update(agentTurn)
      .set({
        meta: expression`jsonb_set(${agentTurn.meta}, '{admittedMcp}', COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) || ${JSON.stringify(admitted)}::text::jsonb, true)`,
      })
      .where(eq(agentTurn.id, record.id));
  }
  await binding?.admitMcpIn?.(
    database,
    transaction,
    record.id,
    command.projectId,
    command.createdBy,
    authority.mode === "build" ? "build" : "planning",
    true,
  );
}

async function admitTurnIn(
  database: Database,
  transaction: DatabaseTransaction,
  rawCommand: AgentTurnCommand,
  rawAuthority: z.input<typeof agentTurnAuthorityInput>,
  persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
  mcpBinding?: TurnMcpBinding,
) {
  const command = agentTurnCommandInput.parse(rawCommand);
  const authority = agentTurnAuthorityInput.parse(rawAuthority);
  assertAgentTurnAuthority(command, authority);
  const db = drizzleTransaction(transaction);
  const replay = async () => {
    const [row] = await db
      .select()
      .from(agentTurn)
      .where(eq(agentTurn.commandId, command.commandId));
    if (!row) return null;
    const record = toTurnRecord(row);
    assertSameCommandScope(record.command, command);
    return { turn: record, replayed: true as const };
  };
  const existing = await replay();
  if (existing) return existing;
  await assertInstallationAdmittingIn(db);
  if (command.ticketId !== null) await assertUntrashedTicketIn(db, command.ticketId);
  const [inserted] = await db
    .insert(agentTurn)
    .values({
      id: crypto.randomUUID(),
      commandId: command.commandId,
      projectId: command.projectId,
      ticketId: command.ticketId,
      conversationId: command.conversationId,
      changeId: "changeId" in command ? command.changeId : null,
      createdBy: command.createdBy,
      input: command,
      authority,
      mentionedUserIds: mentionedPeople(
        "text" in command && typeof command.text === "string" ? command.text : "",
      ),
      meta: {},
    })
    .onConflictDoNothing()
    .returning();
  if (!inserted) {
    const replayed = await replay();
    if (replayed) return replayed;
    throw new CommandError(
      "conflict",
      "An active or unresolved Agent turn already owns this conversation",
    );
  }
  const record = toTurnRecord(inserted);
  await bindAdmittedTurnMcpIn(database, transaction, record, mcpBinding);
  await persistInput?.(transaction, record);
  await freezeAttachmentContextIn(transaction, record);
  await notifyInvalidation(transaction, agentTurnInvalidationEvents(inserted));
  return { turn: record, replayed: false };
}

export function createAgentTurnStore(database: Database, mcpBinding?: TurnMcpBinding) {
  const claimedPending = new Set<string>();
  const admitIn = (
    tx: DatabaseTransaction,
    cmd: AgentTurnCommand,
    auth: z.input<typeof agentTurnAuthorityInput>,
    persist?: (tx: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
  ) => admitTurnIn(database, tx, cmd, auth, persist, mcpBinding);

  return {
    ...createAgentTurnAuthority(database),
    admitIn,
    admit: (
      command: AgentTurnCommand,
      authority: z.input<typeof agentTurnAuthorityInput>,
      persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
    ) => database.client.begin((tx) => admitIn(tx, command, authority, persistInput)),

    async getByCommand(commandID: string, transaction?: DatabaseTransaction) {
      const [row] = await drizzleTransaction(transaction ?? database.client)
        .select()
        .from(agentTurn)
        .where(eq(agentTurn.commandId, commandID));
      return row ? toTurnRecord(row) : null;
    },

    async claimPending(id: string) {
      if (claimedPending.has(id)) return null;
      claimedPending.add(id);
      const [row] = await database.db.select().from(agentTurn).where(turnInStates(id, "pending"));
      if (!row) {
        claimedPending.delete(id);
        return null;
      }
      return toTurnRecord(row);
    },

    releasePending(id: string) {
      claimedPending.delete(id);
    },

    async beginDispatch(id: string) {
      claimedPending.delete(id);
      const [updated] = await database.db
        .update(agentTurn)
        .set({ state: "dispatching", updatedAt: expression`now()` })
        .where(turnInStates(id, "pending"))
        .returning();
      if (updated) await notifyInvalidation(database.db, agentTurnInvalidationEvents(updated));
      return updated ? toTurnRecord(updated) : null;
    },

    async claimExternalRecovery(id: string) {
      const [row] = await database.db
        .update(agentTurn)
        .set({ state: "running", updatedAt: expression`now()` })
        .where(and(isNotNull(agentTurn.changeId), turnInStates(id, DISPATCHED_TURN_STATES)))
        .returning();
      if (row) await notifyInvalidation(database.db, agentTurnInvalidationEvents(row));
      return row ? toTurnRecord(row) : null;
    },

    observeCommit: (
      id: string,
      persist: (sql: DatabaseTransaction, current: boolean) => Promise<void>,
    ) =>
      database.client.begin(async (sql) => {
        const [row] = await drizzleTransaction(sql)
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.id, id),
              isNotNull(agentTurn.changeId),
              eq(agentTurn.state, "completed"),
            ),
          );
        if (!row) return false;
        await persist(sql, true);
        return true;
      }),

    quarantineExpiredProject: (id: string) => quarantineExpiredProjectTurn(database, id),

    async failPending(
      id: string,
      summary: string,
      onFailed?: (transaction: DatabaseTransaction) => Promise<void>,
    ) {
      claimedPending.delete(id);
      const fields = settledFields("failed", summary);
      return database.client.begin(async (tx) => {
        const [row] = await drizzleTransaction(tx)
          .update(agentTurn)
          .set(fields)
          .where(turnInStates(id, "pending"))
          .returning();
        if (!row) return false;
        await onFailed?.(tx);
        await notifyInvalidation(tx, agentTurnInvalidationEvents(row));
        return true;
      });
    },

    markRunning: (id: string, persistOutcome: (sql: DatabaseTransaction) => Promise<void>) =>
      database.client.begin(async (sql) => {
        const [updated] = await drizzleTransaction(sql)
          .update(agentTurn)
          .set({ state: "running", updatedAt: expression`now()` })
          .where(turnInStates(id, "dispatching"))
          .returning();
        if (!updated) return false;
        await persistOutcome(sql);
        await notifyInvalidation(sql, agentTurnInvalidationEvents(updated));
        return true;
      }),

    async settle(
      id: string,
      state: "completed" | "failed" | "stopped",
      summary: string,
      persistOutcome?: (transaction: DatabaseTransaction) => Promise<void>,
      onSettled?: (transaction: DatabaseTransaction) => Promise<void>,
    ) {
      if (persistOutcome && state !== "completed") {
        throw new Error("Only a completed Agent turn may publish product effects");
      }
      const fields = settledFields(state, summary);
      return database.client.begin(async (transaction) => {
        const [owned] = await drizzleTransaction(transaction)
          .update(agentTurn)
          .set(fields)
          .where(turnInStates(id, DISPATCHED_TURN_STATES))
          .returning();
        if (!owned) return false;
        await persistOutcome?.(transaction);
        await onSettled?.(transaction);
        await notifyInvalidation(transaction, agentTurnInvalidationEvents(owned));
        return true;
      });
    },
  };
}
