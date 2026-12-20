import { timingSafeEqual } from "node:crypto";
import {
  and,
  asc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
} from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { agentTurnInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { agentTurn, authUser, projectMembership } from "#db/schema";
import {
  type AgentTurnAuthority,
  type AgentTurnCommand,
  type AgentTurnRecord,
  agentTurnAuthorityInput,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
} from "#domain/agent-execution";
import type { AgentTurnState } from "#domain/conversation";
import { deterministicUuid } from "#domain/digests";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
} from "../../platform/access/authority";
import { quarantineExpiredProjectTurn } from "../../platform/installation/maintenance";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;

export const LIVE_TURN_STATES: AgentTurnState[] = ["pending", "dispatching", "running"];
export const DISPATCHED_TURN_STATES: AgentTurnState[] = ["dispatching", "running"];

const turnRecordFields = {
  id: agentTurn.id,
  commandId: agentTurn.commandId,
  projectId: agentTurn.projectId,
  ticketId: agentTurn.ticketId,
  conversationId: agentTurn.conversationId,
  changeId: agentTurn.changeId,
  createdBy: agentTurn.createdBy,
  input: agentTurn.input,
  authority: agentTurn.authority,
  state: agentTurn.state,
  outcomeSummary: agentTurn.outcomeSummary,
};

type SelectedTurnRow = Pick<
  typeof agentTurn.$inferSelect,
  | "id"
  | "commandId"
  | "projectId"
  | "ticketId"
  | "conversationId"
  | "changeId"
  | "createdBy"
  | "input"
  | "authority"
  | "state"
  | "outcomeSummary"
>;

const toTurnRecord = (row: SelectedTurnRow): AgentTurnRecord => ({
  id: row.id,
  commandId: row.commandId,
  command: row.input as AgentTurnCommand,
  authority: row.authority as AgentTurnAuthority,
  state: row.state,
  outcomeSummary: row.outcomeSummary,
});

export const deterministicUuidV5 = (seed: string): string => deterministicUuid(seed);

export function timingSafeEqualString(candidate: string | null, expected: string): boolean {
  if (candidate === null) return false;
  const [left, right] = [Buffer.from(candidate), Buffer.from(expected)];
  return left.length === right.length && timingSafeEqual(left, right);
}

const turnInStates = (id: string, states: AgentTurnState | AgentTurnState[]) =>
  and(
    eq(agentTurn.id, id),
    Array.isArray(states) ? inArray(agentTurn.state, states) : eq(agentTurn.state, states),
  );

const settledFields = (state: "completed" | "failed" | "stopped", summary: string) => {
  if (summary.length > 2_000) throw new Error("Agent outcome summary is too large");
  return { state, outcomeSummary: summary, updatedAt: expression`now()` };
};

export type CommandScopeExpectation = { projectId: string; createdBy: string };

export function assertSameCommandScope(
  existing: AgentTurnCommand,
  expected: CommandScopeExpectation,
): void {
  if (existing.projectId !== expected.projectId || existing.createdBy !== expected.createdBy)
    throw new CommandError(
      "conflict",
      "The Agent command identity was reused with different input",
    );
}

export function createAgentTurnAuthority(database: Database) {
  return {
    async get(id: string) {
      const [row] = await database.db
        .select(turnRecordFields)
        .from(agentTurn)
        .where(eq(agentTurn.id, id));
      return row ? toTurnRecord(row) : null;
    },
    async validateExecution(id: string, forward?: (tx: DbExecutor) => Promise<void>) {
      const [row] = await database.db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .innerJoin(authUser, eq(authUser.id, agentTurn.createdBy))
        .where(
          and(
            turnInStates(id, LIVE_TURN_STATES),
            isNull(authUser.disabledAt),
            or(
              isNotNull(authUser.administratorSince),
              exists(
                database.db
                  .select({ userId: projectMembership.userId })
                  .from(projectMembership)
                  .where(
                    and(
                      eq(projectMembership.projectId, agentTurn.projectId),
                      eq(projectMembership.userId, agentTurn.createdBy),
                    ),
                  ),
              ),
            ),
          ),
        );
      if (!row) return false;
      await forward?.(database.db);
      return true;
    },
  };
}

export type TurnMcpBinding = {
  admitMcpIn?: (
    database: Database,
    tx: DbExecutor,
    turnId: string,
    projectId: string,
    userId: string,
    role: "build" | "planning",
    personal?: boolean,
  ) => Promise<void>;
  inputTicketAssignmentsIn?: (
    database: Database,
    tx: DbExecutor,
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
  tx: DbExecutor,
  record: AgentTurnRecord,
  mcpBinding?: TurnMcpBinding,
) {
  const { command, authority } = record;
  if (authority.mode === "build" && authority.review) return;
  const [initial] =
    authority.mode === "build" && "changeId" in command
      ? await tx
          .select({
            admittedMcp: expression<Record<
              string,
              Record<string, unknown>
            > | null>`${agentTurn.meta}->'admittedMcp'`,
          })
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
    const entries = Object.entries(initial.admittedMcp ?? {});
    if (entries.length) {
      const copied = Object.fromEntries(entries.map(([k, v]) => [k, { ...v, turnId: record.id }]));
      await tx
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
          tx,
          command.ticketId,
          command.projectId,
          command.createdBy,
        )
      : [];
  if (inputSources.length) {
    const admitted = Object.fromEntries(
      inputSources.map((s) => [s.connectionId, { ...s, turnId: record.id, required: true }]),
    );
    await tx
      .update(agentTurn)
      .set({
        meta: expression`jsonb_set(${agentTurn.meta}, '{admittedMcp}', COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) || ${JSON.stringify(admitted)}::text::jsonb, true)`,
      })
      .where(eq(agentTurn.id, record.id));
  }
  await binding?.admitMcpIn?.(
    database,
    tx,
    record.id,
    command.projectId,
    command.createdBy,
    authority.mode === "build" ? "build" : "planning",
    true,
  );
}

export function createAgentTurnStore(database: Database, mcpBinding?: TurnMcpBinding) {
  const admitIn = async (
    tx: DbExecutor,
    rawCommand: AgentTurnCommand,
    rawAuthority: z.input<typeof agentTurnAuthorityInput>,
    persistInput?: (tx: DbExecutor, record: AgentTurnRecord) => Promise<void>,
  ) => {
    const command = agentTurnCommandInput.parse(rawCommand);
    const authority = agentTurnAuthorityInput.parse(rawAuthority);
    assertAgentTurnAuthority(command, authority);
    const replay = async () => {
      const [row] = await tx
        .select(turnRecordFields)
        .from(agentTurn)
        .where(eq(agentTurn.commandId, command.commandId));
      if (!row) return null;
      const record = toTurnRecord(row);
      assertSameCommandScope(record.command, command);
      return { turn: record, replayed: true as const };
    };
    const existing = await replay();
    if (existing) return existing;
    await assertInstallationAdmittingIn(tx);
    if (command.ticketId !== null) await assertUntrashedTicketIn(tx, command.ticketId);
    const [inserted] = await tx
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
        meta: {},
      })
      .onConflictDoNothing()
      .returning(turnRecordFields);
    if (!inserted) {
      const replayed = await replay();
      if (replayed) return replayed;
      throw new CommandError(
        "conflict",
        "An active or unresolved Agent turn already owns this conversation",
      );
    }
    const record = toTurnRecord(inserted);
    await bindAdmittedTurnMcpIn(database, tx, record, mcpBinding);
    await persistInput?.(tx, record);
    await notifyInvalidation(tx, agentTurnInvalidationEvents(inserted));
    return { turn: record, replayed: false };
  };

  const transition = async (
    where: ReturnType<typeof and>,
    set: Parameters<ReturnType<typeof database.db.update<typeof agentTurn>>["set"]>[0],
    inTx?: (tx: DbExecutor) => Promise<void>,
  ) => {
    if (!inTx) {
      const [row] = await database.db
        .update(agentTurn)
        .set(set)
        .where(where)
        .returning(turnRecordFields);
      if (row) await notifyInvalidation(database.db, agentTurnInvalidationEvents(row));
      return row ? toTurnRecord(row) : null;
    }
    return database.db.transaction(async (tx) => {
      const [row] = await tx.update(agentTurn).set(set).where(where).returning(turnRecordFields);
      if (!row) return null;
      await inTx(tx);
      await notifyInvalidation(tx, agentTurnInvalidationEvents(row));
      return toTurnRecord(row);
    });
  };

  return {
    ...createAgentTurnAuthority(database),
    admitIn,
    admit: (
      command: AgentTurnCommand,
      authority: z.input<typeof agentTurnAuthorityInput>,
      persistInput?: (tx: DbExecutor, record: AgentTurnRecord) => Promise<void>,
    ) => database.db.transaction((tx) => admitIn(tx, command, authority, persistInput)),
    async getByCommand(commandID: string, tx?: DbExecutor) {
      const [row] = await (tx ?? database.db)
        .select(turnRecordFields)
        .from(agentTurn)
        .where(eq(agentTurn.commandId, commandID));
      return row ? toTurnRecord(row) : null;
    },
    async getPending(id: string) {
      const [row] = await database.db
        .select(turnRecordFields)
        .from(agentTurn)
        .where(turnInStates(id, "pending"));
      return row ? toTurnRecord(row) : null;
    },
    beginDispatch: (id: string) =>
      transition(turnInStates(id, "pending"), {
        state: "dispatching",
        updatedAt: expression`now()`,
      }),
    claimExternalRecovery: (id: string) =>
      transition(and(isNotNull(agentTurn.changeId), turnInStates(id, DISPATCHED_TURN_STATES)), {
        state: "running",
        updatedAt: expression`now()`,
      }),
    observeCommit: (id: string, persist: (tx: DbExecutor) => Promise<void>) =>
      database.db.transaction(async (tx) => {
        const [row] = await tx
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
        await persist(tx);
        return true;
      }),
    quarantineExpiredProject: (id: string) => quarantineExpiredProjectTurn(database, id),
    failPending: async (
      id: string,
      summary: string,
      onFailed?: (tx: DbExecutor) => Promise<void>,
    ) =>
      Boolean(
        await transition(
          turnInStates(id, "pending"),
          settledFields("failed", summary),
          async (tx) => {
            await onFailed?.(tx);
          },
        ),
      ),
    markRunning: async (id: string, persistOutcome: (tx: DbExecutor) => Promise<void>) =>
      Boolean(
        await transition(
          turnInStates(id, "dispatching"),
          { state: "running", updatedAt: expression`now()` },
          persistOutcome,
        ),
      ),
    async settle(
      id: string,
      state: "completed" | "failed" | "stopped",
      summary: string,
      persistOutcome?: (tx: DbExecutor) => Promise<void>,
      onSettled?: (tx: DbExecutor) => Promise<void>,
    ) {
      if (persistOutcome && state !== "completed")
        throw new Error("Only a completed Agent turn may publish product effects");
      return Boolean(
        await transition(
          turnInStates(id, DISPATCHED_TURN_STATES),
          settledFields(state, summary),
          async (tx) => {
            await persistOutcome?.(tx);
            await onSettled?.(tx);
          },
        ),
      );
    },
  };
}
