import { createHash, timingSafeEqual } from "node:crypto";
import {
  and,
  asc,
  eq,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurnInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { agentTurn, ticket, ticketConversation } from "#db/schema";
import {
  type AgentTurnAuthority,
  type AgentTurnCommand,
  agentTurnAuthorityInput,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
} from "#domain/agent-execution";
import type { AgentTurnState } from "#domain/conversation";
import { mentionedPeople } from "#domain/ticket";
import { freezeAttachmentContextIn } from "../../planning/attachments/api";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { quarantineExpiredProjectTurn } from "../../platform/installation/maintenance";
import {
  type BlobRef,
  isBlobRef,
  objectStorageConfigured,
  readTextBlob,
  storeJsonBlob,
  storeTextBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { lockConversation } from "../conversations/api";

type AgentTurnRecord = {
  id: string;
  commandId: string;
  command: AgentTurnCommand;
  authority: AgentTurnAuthority;
  state: AgentTurnState;
  ownerToken: string | null;
  ownerExpiresAt: string | null;
  outcomeSummary: string | null;
};

type Database = ReturnType<typeof createDatabase>;
type TurnRow = typeof agentTurn.$inferSelect;
type TurnLeaseCondition =
  | { kind: "live"; ownerToken: string }
  | { kind: "expired-owner"; ownerToken: string }
  | { kind: "claimable" };

export const LIVE_TURN_STATES: AgentTurnState[] = ["pending", "dispatching", "running"];
export const DISPATCHED_TURN_STATES: AgentTurnState[] = ["dispatching", "running"];
const RECOVERABLE_TURN_STATES: AgentTurnState[] = ["dispatching", "running"];

export function toTurnRecord(row: TurnRow): AgentTurnRecord {
  return {
    id: row.id,
    commandId: row.commandId,
    command: row.input as AgentTurnCommand,
    authority: row.authority as AgentTurnAuthority,
    state: row.state,
    ownerToken: row.ownerToken,
    ownerExpiresAt: row.ownerExpiresAt?.toISOString() ?? null,
    outcomeSummary: row.outcomeSummary,
  };
}

function fingerprintCommand(command: AgentTurnCommand) {
  const { commandId: _commandId, ...payload } = command;
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function deterministicUuidV5(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function timingSafeEqualString(candidate: string | null, expected: string): boolean {
  if (candidate === null) return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function leaseDuration(milliseconds: number) {
  if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 60_000) {
    throw new Error("Agent ownership lease must be between 1 and 60000 milliseconds");
  }
  return milliseconds;
}

const leaseExpirySql = (ms: number) =>
  expression`clock_timestamp() + ${ms} * interval '1 millisecond'`;

function assertOutcomeSummary(summary: string) {
  if (summary.length > 2_000) throw new Error("Agent outcome summary is too large");
}

function turnLeasePredicate(
  id: string,
  states: AgentTurnState | AgentTurnState[],
  lease: TurnLeaseCondition,
): SQL | undefined {
  const statePredicate = Array.isArray(states)
    ? inArray(agentTurn.state, states)
    : eq(agentTurn.state, states);
  if (lease.kind === "live") {
    return and(
      eq(agentTurn.id, id),
      statePredicate,
      eq(agentTurn.ownerToken, lease.ownerToken),
      gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
    );
  }
  if (lease.kind === "expired-owner") {
    return and(
      eq(agentTurn.id, id),
      statePredicate,
      eq(agentTurn.ownerToken, lease.ownerToken),
      lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
    );
  }
  return and(
    eq(agentTurn.id, id),
    statePredicate,
    or(isNull(agentTurn.ownerToken), lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`)),
  );
}

export function startLeaseRenewal(options: {
  renew: () => Promise<unknown>;
  intervalMS?: number;
  shouldSkip?: () => boolean;
  onError?: (cause: unknown) => void;
  unref?: boolean;
}): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (options.shouldSkip?.() || pending) return;
    pending = Promise.resolve()
      .then(() => options.renew())
      .then(
        () => {},
        (cause) => {
          options.onError?.(cause);
        },
      )
      .finally(() => {
        pending = undefined;
      });
  }, options.intervalMS ?? 10_000);
  if (options.unref) timer.unref?.();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

export async function currentAuthorityIn(
  sql: DatabaseTransaction,
  record: AgentTurnRecord,
  _lockedChangeID?: string | null,
) {
  const { command, authority } = record;
  const isBuild = authority.mode === "build";
  if (isBuild !== "changeId" in command) return false;
  try {
    await projectAuthorityIn(sql, command.createdBy, command.projectId);
  } catch (cause) {
    if (cause instanceof CommandError) return false;
    throw cause;
  }
  const db = drizzleTransaction(sql);
  if (!isBuild) {
    if (command.ticketId) {
      const [tk] = await db
        .select({
          invalid: expression<boolean>`${ticket.trashedAt} IS NOT NULL OR ${ticket.convertedToEpicId} IS NOT NULL`,
        })
        .from(ticket)
        .where(eq(ticket.id, command.ticketId));
      if (!tk || tk.invalid) return false;
    }
    const current = command.conversationId
      ? await lockConversation(sql, command.conversationId, command.contextId)
      : undefined;
    return current?.mode === authority.mode && current.version === authority.conversationVersion;
  }
  const buildCmd = command as Extract<AgentTurnCommand, { changeId: string }>;
  const [approved] = await sql<Array<{ id: string }>>`
    SELECT ch.id FROM kabiro.change ch
    JOIN kabiro.ticket tk ON tk.id = ch.ticket_id
      AND tk.approved_requirement_revision_id = ch.approved_requirement_revision_id
    WHERE ch.id = ${buildCmd.changeId} AND ch.project_id = ${buildCmd.projectId}
      AND ch.state IN ('starting', 'active') AND NOT ch.session_stop_pending
      AND tk.id = ${buildCmd.ticketId} AND tk.trashed_at IS NULL
      AND tk.approved_requirement_revision_id = ${authority.requirementRevisionId}`;
  if (!approved) return false;
  const conversations = await db
    .select({
      id: ticketConversation.id,
      mode: ticketConversation.mode,
      version: ticketConversation.version,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.ticketId, buildCmd.ticketId));
  if (buildCmd.conversationId === null) {
    return conversations.length === 0 && authority.conversationVersion === null;
  }
  return (
    conversations[0]?.id === buildCmd.conversationId &&
    conversations[0].mode === "build" &&
    conversations[0].version === authority.conversationVersion
  );
}

async function validateTurnExecutionIn(
  _database: Database,
  sql: DatabaseTransaction,
  id: string,
  ownerToken: string,
  forward?: (sql: DatabaseTransaction) => Promise<void>,
) {
  const [row] = await drizzleTransaction(sql)
    .select()
    .from(agentTurn)
    .where(turnLeasePredicate(id, LIVE_TURN_STATES, { kind: "live", ownerToken }));
  if (!row || !(await currentAuthorityIn(sql, toTurnRecord(row)))) return false;
  await forward?.(sql);
  return true;
}

export async function offloadTurnMetaBlobs(database: Database, turnId: string): Promise<void> {
  if (!objectStorageConfigured()) return;
  const [row] = await database.db
    .select({ meta: agentTurn.meta })
    .from(agentTurn)
    .where(eq(agentTurn.id, turnId));
  if (!row) return;
  const { meta } = row;
  const patches: SQL[] = [];
  if (
    typeof meta.codingPromptText === "string" &&
    !meta.codingPromptText.startsWith("s3blob:v1:")
  ) {
    const encoded = await storeTextBlob("turn-intents", await readTextBlob(meta.codingPromptText));
    if (encoded !== meta.codingPromptText) {
      patches.push(expression`jsonb_build_object('codingPromptText', to_jsonb(${encoded}::text))`);
    }
  }
  if (
    meta.attachmentContexts &&
    typeof meta.attachmentContexts === "object" &&
    !Array.isArray(meta.attachmentContexts) &&
    !isBlobRef(meta.attachmentContexts) &&
    Object.keys(meta.attachmentContexts).length > 0
  ) {
    const encoded: BlobRef | Record<string, unknown> = await storeJsonBlob(
      "turn-attachments",
      meta.attachmentContexts,
    );
    if (isBlobRef(encoded)) {
      patches.push(
        expression`CASE WHEN ${agentTurn.meta}->'attachmentContexts' = ${JSON.stringify(meta.attachmentContexts)}::jsonb THEN jsonb_build_object('attachmentContexts', ${JSON.stringify(encoded)}::jsonb) ELSE '{}'::jsonb END`,
      );
    }
  }
  if (patches.length === 0) return;
  const nextMeta = patches.reduce(
    (acc, patch) => expression`${acc} || (${patch})`,
    expression`${agentTurn.meta}`,
  );
  await database.db.update(agentTurn).set({ meta: nextMeta }).where(eq(agentTurn.id, turnId));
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
      meta: expression`jsonb_set(${agentTurn.meta}, '{loadedSkillRevisionIds}', ${existing} || COALESCE((SELECT jsonb_agg(to_jsonb(id) ORDER BY ord) FROM jsonb_array_elements_text(${encoded}::jsonb) WITH ORDINALITY AS incoming(id, ord) WHERE NOT (${existing} ? incoming.id)), '[]'::jsonb), true)`,
    })
    .where(
      and(
        eq(agentTurn.id, turnID),
        expression`NOT (${existing} ?& ARRAY(SELECT jsonb_array_elements_text(${encoded}::jsonb)))`,
      ),
    );
}

type AgentTurnAdmissionResult = { turn: AgentTurnRecord; replayed: boolean };

export async function replayAdmittedCommandIn(
  tx: DatabaseTransaction,
  turns: {
    getByCommand(commandID: string, tx: DatabaseTransaction): Promise<AgentTurnRecord | null>;
    admitIn(
      tx: DatabaseTransaction,
      command: AgentTurnCommand,
      authority: AgentTurnRecord["authority"],
    ): Promise<AgentTurnAdmissionResult>;
  },
  commandID: string,
  userID: string,
  options: {
    matches: (previous: AgentTurnRecord) => boolean;
    buildCommand: (previous: AgentTurnRecord) => unknown;
    requireDevelopmentAuthority?: boolean;
    authorizeBeforeMatch?: boolean;
  },
): Promise<AgentTurnAdmissionResult | null> {
  const previous = await turns.getByCommand(commandID, tx);
  if (!previous) return null;
  const authorize = () =>
    options.requireDevelopmentAuthority
      ? projectDevelopmentAuthorityIn(tx, userID, previous.command.projectId)
      : projectAuthorityIn(tx, userID, previous.command.projectId);
  if (options.authorizeBeforeMatch) await authorize();
  if (!options.matches(previous)) {
    throw new CommandError(
      "conflict",
      "The Agent command identity was reused with different input",
    );
  }
  const command = agentTurnCommandInput.parse(options.buildCommand(previous));
  if (!options.authorizeBeforeMatch) await authorize();
  return turns.admitIn(tx, command, previous.authority);
}

export async function admitWithOffload(
  database: Database,
  admit: (tx: DatabaseTransaction) => Promise<AgentTurnAdmissionResult>,
  transaction?: DatabaseTransaction,
): Promise<AgentTurnAdmissionResult> {
  if (transaction) return admit(transaction);
  const result = await database.client.begin(admit);
  if (!result.replayed) await offloadTurnMetaBlobs(database, result.turn.id);
  return result;
}

export function createAgentTurnAuthority(database: Database) {
  const validateExecutionIn = (
    sql: DatabaseTransaction,
    id: string,
    ownerToken: string,
    forward?: (sql: DatabaseTransaction) => Promise<void>,
  ) => validateTurnExecutionIn(database, sql, id, ownerToken, forward);

  return {
    async get(id: string) {
      const [row] = await database.db.select().from(agentTurn).where(eq(agentTurn.id, id));
      return row ? toTurnRecord(row) : null;
    },
    validateExecutionIn,
    validateExecution: (
      id: string,
      ownerToken: string,
      forward?: (sql: DatabaseTransaction) => Promise<void>,
    ) => database.client.begin((sql) => validateExecutionIn(sql, id, ownerToken, forward)),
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
        meta: expression`jsonb_set(${agentTurn.meta}, '{admittedMcp}', COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) || ${JSON.stringify(admitted)}::jsonb, true)`,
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

function replayAdmittedTurn(row: typeof agentTurn.$inferSelect, digest: string) {
  if ((row.meta.inputDigest ?? null) !== digest) {
    throw new CommandError(
      "conflict",
      "The Agent command identity was reused with different input",
    );
  }
  return { turn: toTurnRecord(row), replayed: true };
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
  const digest = fingerprintCommand(command);
  const db = drizzleTransaction(transaction);
  const [existing] = await db
    .select()
    .from(agentTurn)
    .where(eq(agentTurn.commandId, command.commandId));
  if (existing) return replayAdmittedTurn(existing, digest);
  const [active] = await db
    .select()
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.projectId, command.projectId),
        expression`${agentTurn.ticketId} IS NOT DISTINCT FROM ${command.ticketId}::uuid`,
        command.ticketId !== null ? undefined : eq(agentTurn.createdBy, command.createdBy),
        expression`(CASE WHEN ${agentTurn.changeId} IS NULL THEN ${agentTurn.input}->>'contextId' ELSE NULL END)
        IS NOT DISTINCT FROM ${!("changeId" in command) ? (command.contextId ?? null) : null}::text`,
        inArray(agentTurn.state, LIVE_TURN_STATES),
      ),
    );
  if (active) {
    if (active.commandId === command.commandId) return replayAdmittedTurn(active, digest);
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
      mentionedUserIds: mentionedPeople(
        "text" in command && typeof command.text === "string" ? command.text : "",
      ),
      meta: { inputDigest: digest },
    })
    .onConflictDoNothing()
    .returning();
  if (!inserted) {
    const [replayed] = await db
      .select()
      .from(agentTurn)
      .where(eq(agentTurn.commandId, command.commandId));
    if (replayed) return replayAdmittedTurn(replayed, digest);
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

const settledFields = (state: "completed" | "failed" | "stopped", summary: string) => ({
  state,
  outcomeSummary: summary,
  ownerToken: null,
  ownerExpiresAt: null,
  updatedAt: expression`now()`,
});

export function createAgentTurnStore(database: Database, mcpBinding?: TurnMcpBinding) {
  const admitIn = (
    tx: DatabaseTransaction,
    cmd: AgentTurnCommand,
    auth: z.input<typeof agentTurnAuthorityInput>,
    persist?: (tx: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
  ) => admitTurnIn(database, tx, cmd, auth, persist, mcpBinding);

  const validateExecutionIn = (
    sql: DatabaseTransaction,
    id: string,
    ownerToken: string,
    forward?: (sql: DatabaseTransaction) => Promise<void>,
  ) => validateTurnExecutionIn(database, sql, id, ownerToken, forward);

  const observeCommit = (
    id: string,
    persist: (sql: DatabaseTransaction, current: boolean) => Promise<void>,
  ) =>
    database.client.begin(async (sql) => {
      const [row] = await drizzleTransaction(sql)
        .select()
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.id, id),
            isNotNull(agentTurn.changeId),
            eq(agentTurn.state, "completed"),
          ),
        );
      if (!row) return false;
      const current = await currentAuthorityIn(sql, toTurnRecord(row));
      await persist(sql, current);
      return current;
    });

  function withAuthorizedTurnLease<T>(
    id: string,
    states: Parameters<typeof turnLeasePredicate>[1],
    ownerToken: string,
    fallback: T,
    run: (ctx: {
      sql: DatabaseTransaction;
      db: ReturnType<typeof drizzleTransaction>;
      owned: typeof agentTurn.$inferSelect;
      predicate: ReturnType<typeof turnLeasePredicate>;
    }) => Promise<T>,
  ): Promise<T> {
    return database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const predicate = turnLeasePredicate(id, states, { kind: "live", ownerToken });
      const [owned] = await db.select().from(agentTurn).where(predicate);
      if (!owned || !(await currentAuthorityIn(sql, toTurnRecord(owned)))) return fallback;
      return run({ sql, db, owned, predicate });
    });
  }

  return {
    admitIn,
    admit: (
      command: AgentTurnCommand,
      authority: z.input<typeof agentTurnAuthorityInput>,
      persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
    ) => admitWithOffload(database, (tx) => admitIn(tx, command, authority, persistInput)),

    async getByCommand(commandID: string, transaction?: DatabaseTransaction) {
      const [row] = await drizzleTransaction(transaction ?? database.client)
        .select()
        .from(agentTurn)
        .where(eq(agentTurn.commandId, commandID));
      return row ? toTurnRecord(row) : null;
    },

    async get(id: string) {
      const [row] = await database.db.select().from(agentTurn).where(eq(agentTurn.id, id));
      return row ? toTurnRecord(row) : null;
    },

    async claimPending(id: string, milliseconds = 30_000) {
      const [row] = await database.db
        .update(agentTurn)
        .set({
          ownerToken: crypto.randomUUID(),
          ownerExpiresAt: leaseExpirySql(leaseDuration(milliseconds)),
          updatedAt: expression`now()`,
        })
        .where(turnLeasePredicate(id, "pending", { kind: "claimable" }))
        .returning();
      return row ? toTurnRecord(row) : null;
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

    beginDispatch: (id: string, ownerToken: string) =>
      withAuthorizedTurnLease(id, "pending", ownerToken, null, async ({ sql, db, predicate }) => {
        const [updated] = await db
          .update(agentTurn)
          .set({ state: "dispatching", updatedAt: expression`now()` })
          .where(predicate)
          .returning();
        if (updated) await notifyInvalidation(sql, agentTurnInvalidationEvents(updated));
        return updated ? toTurnRecord(updated) : null;
      }),

    validateExecutionIn,
    validateExecution: (
      id: string,
      ownerToken: string,
      forward?: (sql: DatabaseTransaction) => Promise<void>,
    ) => database.client.begin((sql) => validateExecutionIn(sql, id, ownerToken, forward)),

    async claimExternalRecovery(id: string, milliseconds = 30_000) {
      const [row] = await database.db
        .update(agentTurn)
        .set({
          state: "running",
          ownerToken: crypto.randomUUID(),
          ownerExpiresAt: leaseExpirySql(leaseDuration(milliseconds)),
          updatedAt: expression`now()`,
        })
        .where(
          and(
            isNotNull(agentTurn.changeId),
            turnLeasePredicate(id, RECOVERABLE_TURN_STATES, { kind: "claimable" }),
          ),
        )
        .returning();
      if (row) await notifyInvalidation(database.db, agentTurnInvalidationEvents(row));
      return row ? toTurnRecord(row) : null;
    },

    validateCommit: (id: string, forward: (sql: DatabaseTransaction) => Promise<void>) =>
      observeCommit(id, async (sql, current) => {
        if (current) await forward(sql);
      }),
    observeCommit,
    quarantineExpiredProject: (id: string) => quarantineExpiredProjectTurn(database, id),

    renew: (id: string, ownerToken: string, milliseconds = 30_000) => {
      const duration = leaseDuration(milliseconds);
      return withAuthorizedTurnLease(
        id,
        LIVE_TURN_STATES,
        ownerToken,
        false,
        async ({ db, predicate }) => {
          const rows = await db
            .update(agentTurn)
            .set({ ownerExpiresAt: leaseExpirySql(duration), updatedAt: expression`now()` })
            .where(predicate)
            .returning({ id: agentTurn.id });
          return rows.length === 1;
        },
      );
    },

    async failPending(
      id: string,
      ownerToken: string,
      summary: string,
      onFailed?: (transaction: DatabaseTransaction) => Promise<void>,
    ) {
      assertOutcomeSummary(summary);
      const predicate = turnLeasePredicate(id, "pending", { kind: "live", ownerToken });
      const runFail = async (executor: Database["client"] | DatabaseTransaction) => {
        const [row] = await drizzleTransaction(executor)
          .update(agentTurn)
          .set(settledFields("failed", summary))
          .where(predicate)
          .returning();
        if (!row) return false;
        if (onFailed) await onFailed(executor as DatabaseTransaction);
        await notifyInvalidation(executor, agentTurnInvalidationEvents(row));
        return true;
      };
      return onFailed ? database.client.begin((tx) => runFail(tx)) : runFail(database.client);
    },

    failUnboundStartup(id: string, ownerToken: string, summary: string) {
      assertOutcomeSummary(summary);
      return database.client.begin(async (sql) => {
        const [owned] = await drizzleTransaction(sql)
          .select()
          .from(agentTurn)
          .where(turnLeasePredicate(id, "pending", { kind: "expired-owner", ownerToken }));
        if (!owned) return false;
        const record = toTurnRecord(owned);
        if (
          record.authority.mode !== "build" ||
          !("changeId" in record.command) ||
          !(await currentAuthorityIn(sql, record))
        ) {
          return false;
        }
        const failed = await sql<{ id: string }[]>`UPDATE kabiro.agent_turn turn
          SET state='failed',outcome_summary=${summary},owner_token=NULL,owner_expires_at=NULL,updated_at=now()
          WHERE turn.id=${id} AND turn.change_id=${record.command.changeId}
            AND turn.state='pending' AND turn.owner_token=${ownerToken}
            AND turn.owner_expires_at<=clock_timestamp()
            AND turn.coding_prompt_id IS NOT NULL AND turn.coding_runtime_attempt_id IS NULL
            AND EXISTS(SELECT 1 FROM kabiro.change c
              WHERE c.id=turn.change_id AND c.session_active_turn_id IS DISTINCT FROM turn.id AND NOT c.session_stop_pending)
          RETURNING turn.id`;
        if (failed.length === 1) await notifyInvalidation(sql, agentTurnInvalidationEvents(owned));
        return failed.length === 1;
      });
    },

    markRunning: (
      id: string,
      ownerToken: string,
      persistOutcome: (sql: DatabaseTransaction) => Promise<void>,
    ) =>
      withAuthorizedTurnLease(
        id,
        "dispatching",
        ownerToken,
        false,
        async ({ sql, db, owned, predicate }) => {
          const [updated] = await db
            .update(agentTurn)
            .set({ state: "running", updatedAt: expression`now()` })
            .where(predicate)
            .returning({ id: agentTurn.id });
          if (!updated) return false;
          await persistOutcome(sql);
          await notifyInvalidation(sql, agentTurnInvalidationEvents(owned));
          return true;
        },
      ),

    async settle(
      id: string,
      ownerToken: string,
      state: "completed" | "failed" | "stopped",
      summary: string,
      persistOutcome?: (transaction: DatabaseTransaction) => Promise<void>,
      onSettled?: (transaction: DatabaseTransaction) => Promise<void>,
    ) {
      assertOutcomeSummary(summary);
      if (persistOutcome && state !== "completed") {
        throw new Error("Only a completed Agent turn may publish product effects");
      }
      const AUTHORITY_LOST = Symbol("authority-lost");
      try {
        return await database.client.begin(async (transaction) => {
          const db = drizzleTransaction(transaction);
          const liveDispatched = turnLeasePredicate(id, DISPATCHED_TURN_STATES, {
            kind: "live",
            ownerToken,
          });
          const [owned] = await db
            .update(agentTurn)
            .set(settledFields(state, summary))
            .where(liveDispatched)
            .returning();
          if (!owned) return false;
          if (persistOutcome && !(await currentAuthorityIn(transaction, toTurnRecord(owned)))) {
            throw AUTHORITY_LOST;
          }
          await persistOutcome?.(transaction);
          await onSettled?.(transaction);
          await notifyInvalidation(transaction, agentTurnInvalidationEvents(owned));
          return true;
        });
      } catch (cause) {
        if (cause === AUTHORITY_LOST) return false;
        throw cause;
      }
    },
  };
}
