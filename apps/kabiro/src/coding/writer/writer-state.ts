import { and, eq, inArray, isNull, or, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction, withAdvisoryLock } from "#db/client";
import {
  agentTurn,
  auditEvent,
  authUser,
  change,
  developmentWorkspace,
  runtimeAttempt,
} from "#db/schema";
import {
  lockChangeWriterIn,
  type SourceRoleFence,
  type WriterActivity,
} from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import type { PendingWriterHandoff } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";

export const CHANGE_EDITING_DECISION_KIND = "access.change_editing_decision";
export const changeEditingDecisionDedupeKey = (commandID: string) =>
  `${CHANGE_EDITING_DECISION_KIND}:${commandID}`;

export const ACTIVE_AGENT_TURN_STATES: ("pending" | "dispatching" | "running" | "uncertain")[] = [
  "pending",
  "dispatching",
  "running",
  "uncertain",
];
export const SETTLED_COMMIT_STATES: ("succeeded" | "failed")[] = ["succeeded", "failed"];

export type WriterDatabase = ReturnType<typeof createDatabase>;
export type WriterTransactionDB = ReturnType<typeof drizzleTransaction>;

export type WriterView = {
  state: string;
  epoch: number;
  canWrite: boolean;
  stopPending: boolean;
  yours: boolean;
  commandID: string | null;
  actor: {
    kind: "human" | "agent";
    user: { id: string; name: string } | null;
    delegated: boolean;
    workState: string | null;
  } | null;
  requester: { id: string; name: string } | null;
  presence: {
    idle: boolean;
    secondsSinceEdit: number | null;
    connected: boolean;
  } | null;
  handoffKind: "takeover" | "release";
};

export type WriterRuntimeBoundary = {
  startPersisted?(changeID: string, userID: string): Promise<unknown>;
  stop(attemptID: string, handoff?: PendingWriterHandoff): Promise<unknown>;
  get(attemptID: string): Promise<Pick<RuntimeAttemptView, "state" | "native"> | null>;
};

export type ChangeWriterControllerOptions = {
  database: WriterDatabase;
  runtime: WriterRuntimeBoundary;
  stopAgent(changeID: string): Promise<unknown>;
  protect(changeID: string, writers: readonly string[]): Promise<void>;
  fenceSource?(
    changeID: string,
    epoch: string,
    writable: boolean,
    commission?: SourceRoleFence,
  ): Promise<void>;
  agentUsername: string;
  stopDeadlineMs?: number;
  activity?: WriterActivity;
};

export type WriterContext = ChangeWriterControllerOptions & {
  activity: WriterActivity;
};

export type HumanTransfer = {
  epoch: number;
};

export async function withExclusiveWriter<T>(
  database: WriterDatabase,
  changeID: string,
  work: () => Promise<T>,
): Promise<T> {
  return withAdvisoryLock(database, `change-writer-operation:${changeID}`, () => work());
}

async function hasCollaborativeWorkspace(db: WriterTransactionDB, changeID: string) {
  const [shared] = await db
    .select({ id: developmentWorkspace.id })
    .from(developmentWorkspace)
    .where(
      and(eq(developmentWorkspace.changeId, changeID), developmentWorkspace.collaborationEnabled),
    );
  return Boolean(shared);
}

export async function recordEditingDecision(
  db: WriterTransactionDB,
  input: {
    commandID: string;
    changeID: string;
    actorID: string;
    kind: "release" | "takeover" | "idle-takeover";
    fromEpoch: number;
    targetUserID: string | null;
  },
) {
  await db.insert(auditEvent).values({
    id: input.commandID,
    kind: CHANGE_EDITING_DECISION_KIND,
    scopeType: "change",
    scopeId: input.changeID,
    dedupeKey: changeEditingDecisionDedupeKey(input.commandID),
    actorId: input.actorID,
    payload: {
      changeId: input.changeID,
      kind: input.kind,
      fromEpoch: input.fromEpoch,
      toEpoch: input.fromEpoch + 1,
      targetUserId: input.targetUserID,
    },
  });
}

export async function beginWriterHandoff(
  db: WriterTransactionDB,
  changeID: string,
  handoffKind: "release" | "takeover",
  userID: string,
  commandID: string,
) {
  await db
    .update(change)
    .set({
      writerState: "handoff",
      writerEpoch: query`${change.writerEpoch}+1`,
      writerUserId: null,
      writerRequestedBy: userID,
      writerFenceAttemptId: query`${change.runtimeAttemptId}`,
      writerUpdatedAt: query`now()`,
      meta: query`${change.meta} || jsonb_build_object(
        'writerHandoffKind', ${handoffKind}::text,
        'writerTurnId', NULL::text,
        'writerRequestId', ${commandID}::text,
        'writerFenceRequired', true
      )`,
    })
    .where(eq(change.id, changeID));
}

function buildWriterActorView(
  writerState: WriterView["state"],
  actor: { id: string; name: string; delegated: boolean; workState: string | null } | undefined,
): WriterView["actor"] {
  if (!["human", "agent", "agent-preparing"].includes(writerState)) return null;
  return {
    kind: writerState === "human" ? "human" : "agent",
    user: actor ? { id: actor.id, name: actor.name } : null,
    delegated: actor?.delegated ?? false,
    workState: actor?.workState ?? null,
  };
}

export async function readWriterView(
  database: WriterDatabase,
  activity: WriterActivity,
  changeID: string,
  userID: string,
): Promise<WriterView> {
  return database.client.begin(async (sql) => {
    const writer = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
    const db = drizzleTransaction(sql);
    const shared = await hasCollaborativeWorkspace(db, changeID);
    const [actor] = await db
      .select({
        id: authUser.id,
        name: query<string>`left(${authUser.name},160)`,
        delegated: query<boolean>`COALESCE(${agentTurn.authority} ? 'monitoringIncidentId',false)`,
        workState: query<string | null>`${agentTurn.state}::text`,
      })
      .from(authUser)
      .leftJoin(agentTurn, eq(agentTurn.id, query`${writer.turnID}::uuid`))
      .where(eq(authUser.id, query`COALESCE(${writer.userID}::uuid,${agentTurn.createdBy})`));
    const [requester] = writer.requestedBy
      ? await db
          .select({ id: authUser.id, name: query<string>`left(${authUser.name},160)` })
          .from(authUser)
          .where(eq(authUser.id, writer.requestedBy))
      : [];
    const [agent] = await db
      .select({ stopPending: change.sessionStopPending })
      .from(change)
      .where(eq(change.id, changeID));
    const stopPending = agent?.stopPending ?? false;
    const presence =
      writer.state === "human" && writer.userID
        ? activity.snapshot(changeID, writer.userID, writer.epoch)
        : null;
    if (writer.state !== "human") activity.clear(changeID);
    return {
      state: writer.state,
      epoch: Number(writer.epoch),
      canWrite:
        writer.available &&
        !stopPending &&
        writer.state === "human" &&
        (writer.userID === userID || shared),
      stopPending,
      yours: writer.userID === userID || writer.requestedBy === userID,
      commandID: writer.requestedBy === userID ? writer.requestID : null,
      actor: buildWriterActorView(writer.state, actor),
      requester: requester ?? null,
      presence,
      handoffKind: writer.handoffKind,
    };
  });
}

export async function recordWriterActivity(
  database: WriterDatabase,
  activity: WriterActivity,
  changeID: string,
  userID: string,
  expectedEpoch: number,
  kind: "edit" | "heartbeat",
) {
  await database.client.begin(async (sql) => {
    const writer = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
    const shared = await hasCollaborativeWorkspace(drizzleTransaction(sql), changeID);
    if (
      !writer.available ||
      writer.state !== "human" ||
      (writer.userID !== userID && !shared) ||
      writer.epoch !== String(expectedEpoch)
    )
      throw new CommandError(
        "conflict",
        "Editing context changed. Keep your draft and check the current writer.",
      );
    activity.observe(changeID, shared ? (writer.userID ?? userID) : userID, writer.epoch, kind);
  });
}

export async function findPendingViewContinuation(
  database: WriterDatabase,
  changeID: string,
  userID: string,
): Promise<
  | { kind: "takeover"; commandID: string }
  | { kind: "release"; commandID: string; epoch: number }
  | null
> {
  // An open editor keeps observing after Coding settles. That read must not
  // commission a human takeover and silently block exact-commit Verification.
  // Only already recorded human decisions may continue here.
  const [pending] = await database.db
    .select({ commandID: query<string | null>`${change.meta}->>'writerRequestId'` })
    .from(change)
    .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, change.writerFenceAttemptId))
    .where(
      and(
        eq(change.id, changeID),
        eq(change.writerState, "handoff"),
        query`COALESCE(${change.meta}->>'writerHandoffKind', 'takeover') = 'takeover'`,
        eq(change.writerRequestedBy, userID),
        query`(${change.meta}->>'writerRequestId') IS NOT NULL`,
        or(
          isNull(change.writerFenceAttemptId),
          inArray(runtimeAttempt.state, ["stopped", "paused"]),
        ),
      ),
    );
  // Continue only the same person's recorded request. A native paused row
  // merely schedules observation; takeover still rechecks the exact durable
  // native result, permissions, Agent Stop, Source and branch fences.
  if (pending?.commandID) return { kind: "takeover", commandID: pending.commandID };
  const [release] = await database.db
    .select({
      commandID: query<string | null>`${change.meta}->>'writerRequestId'`,
      epoch: query<number>`(${auditEvent.payload}->>'fromEpoch')::bigint::float8`,
    })
    .from(change)
    .innerJoin(
      auditEvent,
      and(
        eq(auditEvent.id, query`(${change.meta}->>'writerRequestId')::uuid`),
        eq(auditEvent.kind, CHANGE_EDITING_DECISION_KIND),
        eq(auditEvent.scopeType, "change"),
        eq(auditEvent.scopeId, query<string>`${change.id}::text`),
        eq(auditEvent.actorId, change.writerRequestedBy),
        eq(query<string>`${auditEvent.payload}->>'kind'`, "release"),
        eq(query`(${auditEvent.payload}->>'fromEpoch')::bigint + 1`, change.writerEpoch),
      ),
    )
    .where(
      and(
        eq(change.id, changeID),
        eq(change.writerState, "handoff"),
        query`(${change.meta}->>'writerHandoffKind') = 'release'`,
        eq(change.writerRequestedBy, userID),
      ),
    );
  // Reconcile the already commissioned release, not a new editing command.
  // The exact decision rechecks authority and all fences after transport loss.
  if (release?.commandID)
    return { kind: "release", commandID: release.commandID, epoch: release.epoch };
  return null;
}
