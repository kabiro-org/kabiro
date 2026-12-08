import {
  and,
  asc,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
} from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change } from "#db/schema";
import {
  type AgentTurnCommand,
  agentTurnAuthorityInput,
  agentTurnBoundary,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
} from "#domain/conversation/agent-turn";
import { createMCPLibrary } from "../../integrations/mcp/library-service";
import {
  inputTicketAssignmentsIn,
  monitoringChangeAuthorityIn,
} from "../../integrations/monitoring/authority";
import { freezeAttachmentContextIn } from "../../planning/attachments/api";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
} from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  assertOutcomeSummary,
  currentAuthorityIn,
  type Database,
  DISPATCHED_TURN_STATES,
  fingerprintCommand,
  LIVE_TURN_STATES,
  leaseDuration,
  leaseExpirySql,
  lockTurnChangeIn,
  offloadTurnMetaBlobs,
  RECOVERABLE_TURN_STATES,
  toTurnRecord,
  turnLeasePredicate,
  validateTurnExecutionIn,
} from "../turn-authority/api";
import type { AgentTurnRecord } from "./turn-record";

export { offloadTurnMetaBlobs };

async function bindAdmittedTurnMcpIn(
  database: Database,
  transaction: DatabaseTransaction,
  record: AgentTurnRecord,
  monitoring: Awaited<ReturnType<typeof monitoringChangeAuthorityIn>> | null,
) {
  const { command, authority } = record;
  if (authority.mode === "build" && authority.review) return;
  const db = drizzleTransaction(transaction);
  const [initial] =
    authority.mode === "build" && "changeId" in command
      ? await db
          .select({ id: agentTurn.id, meta: agentTurn.meta })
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
          meta: expression`${agentTurn.meta} || jsonb_build_object('admittedMcp', ${JSON.stringify(copied)}::jsonb)`,
        })
        .where(eq(agentTurn.id, record.id));
    }
    return;
  }
  const inputSources =
    monitoring?.assignments ??
    (authority.mode === "build" && command.ticketId
      ? await inputTicketAssignmentsIn(
          database,
          transaction,
          command.ticketId,
          command.projectId,
          command.createdBy,
        )
      : []);
  if (inputSources.length) {
    const admitted = Object.fromEntries(
      inputSources.map((source) => [
        source.connectionId,
        {
          turnId: record.id,
          connectionId: source.connectionId,
          credentialEpoch: source.credentialEpoch,
          revisionId: source.revisionId,
          policyVersion: source.policyVersion,
          tools: source.tools,
          required: true,
        },
      ]),
    );
    await db
      .update(agentTurn)
      .set({
        meta: expression`jsonb_set(${agentTurn.meta}, '{admittedMcp}', COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) || ${JSON.stringify(admitted)}::jsonb, true)`,
      })
      .where(eq(agentTurn.id, record.id));
  }
  await createMCPLibrary(database).admitIn(
    transaction,
    record.id,
    command.projectId,
    command.createdBy,
    authority.mode === "build" ? "build" : "planning",
    !monitoring,
  );
}

async function admitTurnIn(
  database: Database,
  transaction: DatabaseTransaction,
  rawCommand: AgentTurnCommand,
  rawAuthority: z.input<typeof agentTurnAuthorityInput>,
  persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
) {
  const command = agentTurnCommandInput.parse(rawCommand);
  const authority = agentTurnAuthorityInput.parse(rawAuthority);
  assertAgentTurnAuthority(command, authority);
  const monitoring =
    authority.mode === "build" && authority.monitoringIncidentId && "changeId" in command
      ? await monitoringChangeAuthorityIn(
          database,
          transaction,
          command.changeId,
          authority.monitoringIncidentId,
        )
      : null;
  if (
    monitoring &&
    (monitoring.userId !== command.createdBy || monitoring.projectId !== command.projectId)
  ) {
    throw new CommandError("forbidden", "Autofix must use its recorded Project delegation");
  }
  const digest = fingerprintCommand(command);
  await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-command:${command.commandId}`}, 0))`;
  const db = drizzleTransaction(transaction);
  const [existing] = await db
    .select()
    .from(agentTurn)
    .where(eq(agentTurn.commandId, command.commandId));
  if (existing) {
    if ((existing.meta.inputDigest ?? null) !== digest) {
      throw new CommandError(
        "conflict",
        "The Agent command identity was reused with different input",
      );
    }
    return { turn: toTurnRecord(existing), replayed: true };
  }
  await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${agentTurnBoundary(command)}, 0))`;
  const [active] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.projectId, command.projectId),
        expression`${agentTurn.ticketId} IS NOT DISTINCT FROM ${command.ticketId}::uuid`,
        command.ticketId !== null ? undefined : eq(agentTurn.createdBy, command.createdBy),
        expression`(CASE WHEN ${agentTurn.changeId} IS NULL THEN ${agentTurn.input}->>'contextId' ELSE NULL END)
        IS NOT DISTINCT FROM ${!("changeId" in command) ? (command.contextId ?? null) : null}::text`,
        or(
          inArray(agentTurn.state, LIVE_TURN_STATES),
          and(isNotNull(agentTurn.changeId), eq(agentTurn.state, "uncertain")),
        ),
      ),
    );
  if (active) {
    throw new CommandError(
      "conflict",
      "An active or unresolved Agent turn already owns this conversation",
    );
  }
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
      meta: { inputDigest: digest },
    })
    .returning();
  if (!inserted) throw new Error("Agent Turn admission was not recorded");
  const record = toTurnRecord(inserted);
  await bindAdmittedTurnMcpIn(database, transaction, record, monitoring);
  await persistInput?.(transaction, record);
  await freezeAttachmentContextIn(transaction, record);
  return { turn: record, replayed: false };
}

const settledFields = (
  state: "completed" | "failed" | "stopped" | "uncertain",
  summary: string,
) => ({
  state,
  outcomeSummary: summary,
  ownerToken: null,
  ownerExpiresAt: null,
  updatedAt: expression`now()`,
});

export function createAgentTurnStore(database: Database) {
  const admitIn = (
    transaction: DatabaseTransaction,
    rawCommand: AgentTurnCommand,
    rawAuthority: z.input<typeof agentTurnAuthorityInput>,
    persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
  ) => admitTurnIn(database, transaction, rawCommand, rawAuthority, persistInput);

  const validateExecutionIn = (
    sql: DatabaseTransaction,
    id: string,
    ownerToken: string,
    forward?: (sql: DatabaseTransaction) => Promise<void>,
  ) => validateTurnExecutionIn(database, sql, id, ownerToken, forward);

  // An already dispatched push may finish after authority is revoked. Retain
  // its observed result, but publish to the current Session only if permitted.
  const observeCommit = (
    id: string,
    persist: (sql: DatabaseTransaction, current: boolean) => Promise<void>,
  ) =>
    database.client.begin(async (sql) => {
      await lockTurnChangeIn(sql, id);
      const rows = await drizzleTransaction(sql)
        .select()
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.id, id),
            isNotNull(agentTurn.changeId),
            eq(agentTurn.state, "completed"),
          ),
        )
        .for("update");
      if (!rows[0]) return false;
      const current = await currentAuthorityIn(database, sql, toTurnRecord(rows[0]));
      await persist(sql, current);
      return current;
    });

  return {
    admitIn,

    admit: async (
      command: AgentTurnCommand,
      authority: z.input<typeof agentTurnAuthorityInput>,
      persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
    ) => {
      const result = await database.client.begin((tx) =>
        admitIn(tx, command, authority, persistInput),
      );
      if (!result.replayed) await offloadTurnMetaBlobs(database, result.turn.id);
      return result;
    },

    async getByCommand(commandID: string, transaction?: DatabaseTransaction) {
      const rows = await drizzleTransaction(transaction ?? database.client)
        .select()
        .from(agentTurn)
        .where(eq(agentTurn.commandId, commandID));
      return rows[0] ? toTurnRecord(rows[0]) : null;
    },

    async get(id: string) {
      const rows = await database.db.select().from(agentTurn).where(eq(agentTurn.id, id));
      return rows[0] ? toTurnRecord(rows[0]) : null;
    },

    async claimPending(id: string, milliseconds = 30_000) {
      const duration = leaseDuration(milliseconds);
      const rows = await database.db
        .update(agentTurn)
        .set({
          ownerToken: crypto.randomUUID(),
          ownerExpiresAt: leaseExpirySql(duration),
          updatedAt: expression`now()`,
        })
        .where(turnLeasePredicate(id, "pending", { kind: "claimable" }))
        .returning();
      return rows[0] ? toTurnRecord(rows[0]) : null;
    },

    async releasePending(id: string, ownerToken: string) {
      await database.db
        .update(agentTurn)
        .set({ ownerToken: null, ownerExpiresAt: null, updatedAt: expression`now()` })
        .where(
          and(
            eq(agentTurn.id, id),
            eq(agentTurn.state, "pending"),
            eq(agentTurn.ownerToken, ownerToken),
          ),
        );
    },

    failRevokedPendingPreparation(id: string, ownerToken: string, summary: string) {
      assertOutcomeSummary(summary);
      return database.client.begin(async (sql) => {
        await lockTurnChangeIn(sql, id);
        const db = drizzleTransaction(sql);
        const livePending = turnLeasePredicate(id, "pending", { kind: "live", ownerToken });
        const [owned] = await db.select().from(agentTurn).where(livePending).for("update");
        if (!owned) return false;
        const record = toTurnRecord(owned);
        if (
          record.authority.mode !== "build" ||
          !("changeId" in record.command) ||
          (await currentAuthorityIn(database, sql, record, true))
        )
          return false;
        // A Source/predecessor fence can legitimately wait. Record only revoked
        // admission authority, and let every published Stop settle its own Turn.
        const failed = await db
          .update(agentTurn)
          .set(settledFields("failed", summary))
          .where(
            and(
              livePending,
              notExists(
                db
                  .select({ id: change.id })
                  .from(change)
                  .where(
                    and(
                      eq(change.id, record.command.changeId),
                      eq(change.sessionStopPending, true),
                    ),
                  ),
              ),
            ),
          )
          .returning({ id: agentTurn.id });
        return failed.length === 1;
      });
    },

    beginDispatch(id: string, ownerToken: string) {
      return database.client.begin(async (sql) => {
        await lockTurnChangeIn(sql, id);
        const db = drizzleTransaction(sql);
        const livePending = turnLeasePredicate(id, "pending", { kind: "live", ownerToken });
        const owned = await db.select().from(agentTurn).where(livePending).for("update");
        if (!owned[0] || !(await currentAuthorityIn(database, sql, toTurnRecord(owned[0]))))
          return null;
        const rows = await db
          .update(agentTurn)
          .set({ state: "dispatching", updatedAt: expression`now()` })
          .where(livePending)
          .returning();
        return rows[0] ? toTurnRecord(rows[0]) : null;
      });
    },

    validateExecutionIn,

    validateExecution: (
      id: string,
      ownerToken: string,
      forward?: (sql: DatabaseTransaction) => Promise<void>,
    ) => database.client.begin((sql) => validateExecutionIn(sql, id, ownerToken, forward)),

    async claimExternalRecovery(id: string, milliseconds = 30_000) {
      const duration = leaseDuration(milliseconds);
      // Recovery may observe an external operation, but never acquires permission
      // to repeat it. A still-live owner and terminal decisions remain untouched.
      const rows = await database.db
        .update(agentTurn)
        .set({
          state: "running",
          ownerToken: crypto.randomUUID(),
          ownerExpiresAt: leaseExpirySql(duration),
          updatedAt: expression`now()`,
        })
        .where(
          and(
            isNotNull(agentTurn.changeId),
            turnLeasePredicate(id, RECOVERABLE_TURN_STATES, { kind: "claimable" }),
          ),
        )
        .returning();
      return rows[0] ? toTurnRecord(rows[0]) : null;
    },

    validateCommit: (id: string, forward: (sql: DatabaseTransaction) => Promise<void>) =>
      observeCommit(id, async (sql, current) => {
        if (current) await forward(sql);
      }),

    observeCommit,

    async quarantineExpiredProject(id: string) {
      // The provider has no recoverable operation identity. Lease loss permits
      // recording uncertainty, never submitting the admitted input again.
      const rows = await database.db
        .update(agentTurn)
        .set(
          settledFields(
            "uncertain",
            "The provider outcome was lost after dispatch. Retry requires a new explicit attempt.",
          ),
        )
        .where(
          and(
            isNull(agentTurn.changeId),
            turnLeasePredicate(id, DISPATCHED_TURN_STATES, { kind: "claimable" }),
          ),
        )
        .returning({ id: agentTurn.id });
      return rows.length === 1;
    },

    renew(id: string, ownerToken: string, milliseconds = 30_000) {
      const duration = leaseDuration(milliseconds);
      return database.client.begin(async (sql) => {
        await lockTurnChangeIn(sql, id);
        const db = drizzleTransaction(sql);
        const [owned] = await db
          .select()
          .from(agentTurn)
          .where(and(eq(agentTurn.id, id), eq(agentTurn.ownerToken, ownerToken)))
          .for("update");
        // Renew only the current pending preparation while its previous input
        // settles. Ordinary execution validation still rejects that Stop.
        if (!owned || !(await currentAuthorityIn(database, sql, toTurnRecord(owned), true)))
          return false;
        const rows = await db
          .update(agentTurn)
          .set({ ownerExpiresAt: leaseExpirySql(duration), updatedAt: expression`now()` })
          .where(turnLeasePredicate(id, LIVE_TURN_STATES, { kind: "live", ownerToken }))
          .returning({ id: agentTurn.id });
        return rows.length === 1;
      });
    },

    async failPending(id: string, ownerToken: string, summary: string) {
      assertOutcomeSummary(summary);
      const rows = await database.db
        .update(agentTurn)
        .set(settledFields("failed", summary))
        .where(turnLeasePredicate(id, "pending", { kind: "live", ownerToken }))
        .returning({ id: agentTurn.id });
      return rows.length === 1;
    },

    // Only the worker whose runtime startup has rejected may record this
    // never-bound input's failure after lease loss. This grants no execution
    // authority, renews no lease and cannot settle another owner's preparation.
    failUnboundStartup(id: string, ownerToken: string, summary: string) {
      assertOutcomeSummary(summary);
      return database.client.begin(async (sql) => {
        await lockTurnChangeIn(sql, id);
        const [owned] = await drizzleTransaction(sql)
          .select()
          .from(agentTurn)
          .where(turnLeasePredicate(id, "pending", { kind: "expired-owner", ownerToken }))
          .for("update");
        if (!owned) return false;
        const record = toTurnRecord(owned);
        if (
          record.authority.mode !== "build" ||
          !("changeId" in record.command) ||
          !(await currentAuthorityIn(database, sql, record))
        )
          return false;
        // Authority may wait on Change/Stop. A fresh statement after those
        // locks must still prove that no intent or Session was bound.
        const failed = await sql<{ id: string }[]>`UPDATE kabiro.agent_turn turn
          SET state='failed',outcome_summary=${summary},owner_token=NULL,owner_expires_at=NULL,updated_at=now()
          WHERE turn.id=${id} AND turn.change_id=${record.command.changeId}
            AND turn.state='pending' AND turn.owner_token=${ownerToken}
            AND turn.owner_expires_at<=clock_timestamp()
            AND turn.coding_prompt_id IS NOT NULL
            AND turn.coding_runtime_attempt_id IS NULL
            AND EXISTS(SELECT 1 FROM kabiro.change c
              WHERE c.id=turn.change_id AND (c.meta->>'writerTurnId')::uuid=turn.id
                AND c.writer_state='agent' AND NOT COALESCE((c.meta->>'writerFenceRequired')::boolean, false)
                AND c.session_active_turn_id IS DISTINCT FROM turn.id
                AND NOT c.session_stop_pending)
          RETURNING turn.id`;
        return failed.length === 1;
      });
    },

    markRunning(
      id: string,
      ownerToken: string,
      persistOutcome: (sql: DatabaseTransaction) => Promise<void>,
    ) {
      return database.client.begin(async (sql) => {
        await lockTurnChangeIn(sql, id);
        const db = drizzleTransaction(sql);
        const liveDispatching = turnLeasePredicate(id, "dispatching", { kind: "live", ownerToken });
        const admitted = await db.select().from(agentTurn).where(liveDispatching).for("update");
        if (!admitted[0] || !(await currentAuthorityIn(database, sql, toTurnRecord(admitted[0]))))
          return false;
        const rows = await db
          .update(agentTurn)
          .set({ state: "running", updatedAt: expression`now()` })
          .where(liveDispatching)
          .returning({ id: agentTurn.id });
        if (!rows[0]) return false;
        await persistOutcome(sql);
        const owned = await db
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(turnLeasePredicate(id, "running", { kind: "live", ownerToken }));
        if (!owned[0])
          throw new CommandError("conflict", "Agent ownership expired while recording dispatch");
        return true;
      });
    },

    settle(
      id: string,
      ownerToken: string,
      state: "completed" | "failed" | "stopped" | "uncertain",
      summary: string,
      persistOutcome?: (transaction: DatabaseTransaction) => Promise<void>,
    ) {
      assertOutcomeSummary(summary);
      if (persistOutcome && state !== "completed") {
        throw new Error("Only a completed Agent turn may publish product effects");
      }
      return database.client.begin(async (transaction) => {
        if (persistOutcome) await lockTurnChangeIn(transaction, id);
        const db = drizzleTransaction(transaction);
        const liveDispatched = turnLeasePredicate(id, DISPATCHED_TURN_STATES, {
          kind: "live",
          ownerToken,
        });
        const owned = await db.select().from(agentTurn).where(liveDispatched).for("update");
        if (!owned[0]) return false;
        if (
          persistOutcome &&
          !(await currentAuthorityIn(database, transaction, toTurnRecord(owned[0])))
        )
          return false;
        await persistOutcome?.(transaction);
        const settled = await db
          .update(agentTurn)
          .set(settledFields(state, summary))
          .where(liveDispatched)
          .returning({ id: agentTurn.id });
        if (!settled[0]) {
          // Throwing rolls back effects if ownership expired while the transaction ran.
          throw new CommandError("conflict", "Agent turn ownership expired before settlement");
        }
        return true;
      });
    },
  };
}
