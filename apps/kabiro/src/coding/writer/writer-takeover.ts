import { and, eq, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { auditEvent, change, monitoringIncident } from "#db/schema";
import { forgeUsername } from "#forge/access";
import { lockChangeWriterIn } from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  awaitRuntimeStopped,
  fenceAgentForTakeover,
  isAgentSessionSettledIn,
} from "./writer-fencing";
import {
  beginWriterHandoff,
  CHANGE_EDITING_DECISION_KIND,
  changeEditingDecisionDedupeKey,
  type HumanTransfer,
  readWriterView,
  recordEditingDecision,
  type WriterContext,
  type WriterTransactionDB,
  type WriterView,
  withExclusiveWriter,
} from "./writer-state";

type LockedChangeWriter = Awaited<ReturnType<typeof lockChangeWriterIn>>;

async function findEditingDecisionIn(db: WriterTransactionDB, commandID: string) {
  const [decision] = await db
    .select({
      actorID: auditEvent.actorId,
      epoch: query<string>`${auditEvent.payload}->>'fromEpoch'`,
      changeID: auditEvent.scopeId,
      kind: query<string>`${auditEvent.payload}->>'kind'`,
      targetUserID: query<string | null>`${auditEvent.payload}->>'targetUserId'`,
    })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.kind, CHANGE_EDITING_DECISION_KIND),
        eq(auditEvent.dedupeKey, changeEditingDecisionDedupeKey(commandID)),
      ),
    );
  return decision;
}

async function completeWriterHandoffIn(
  db: WriterTransactionDB,
  changeID: string,
  state: "human" | "unassigned",
  userID?: string,
) {
  await db
    .update(change)
    .set({
      writerState: state,
      writerEpoch: query`${change.writerEpoch}+1`,
      ...(userID !== undefined ? { writerUserId: userID } : {}),
      writerRequestedBy: null,
      meta: query`${change.meta} || jsonb_build_object(
        'writerRequestId', NULL::text,
        'writerFenceRequired', false
      )`,
      writerUpdatedAt: query`now()`,
    })
    .where(eq(change.id, changeID));
}

async function hasActiveDevelopmentAuthorityIn(
  sql: DatabaseTransaction,
  userID: string | null,
  projectID: string,
  missingMessage: string,
) {
  try {
    if (!userID) throw new Error(missingMessage);
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
    return true;
  } catch (cause) {
    if (!(cause instanceof CommandError)) throw cause;
    return false;
  }
}

async function verifyContinuingHumanTransferIn(
  db: WriterTransactionDB,
  changeID: string,
  userID: string,
  commandID: string,
  humanTransfer: HumanTransfer,
) {
  const decision = await findEditingDecisionIn(db, commandID);
  if (
    !decision ||
    decision.changeID !== changeID ||
    decision.actorID !== userID ||
    decision.targetUserID !== userID ||
    decision.epoch !== String(humanTransfer.epoch) ||
    decision.kind !== "idle-takeover"
  )
    throw new CommandError("conflict", "The editing decision changed input.");
}

function authorizeHumanTransfer(
  activity: WriterContext["activity"],
  changeID: string,
  writer: LockedChangeWriter,
  humanTransfer: HumanTransfer | undefined,
) {
  if (!humanTransfer || writer.epoch !== String(humanTransfer.epoch) || !writer.userID)
    return false;
  return activity.snapshot(changeID, writer.userID, writer.epoch).idle;
}

async function validateHumanWriterTakeoverIn(
  sql: DatabaseTransaction,
  db: WriterTransactionDB,
  activity: WriterContext["activity"],
  changeID: string,
  userID: string,
  commandID: string,
  writer: LockedChangeWriter,
  humanTransfer: HumanTransfer | undefined,
) {
  const authorizedTransfer = authorizeHumanTransfer(activity, changeID, writer, humanTransfer);
  if (humanTransfer && !authorizedTransfer)
    throw new CommandError("conflict", "The writer is active or changed.");
  if (authorizedTransfer) {
    await recordEditingDecision(db, {
      commandID,
      changeID,
      actorID: userID,
      kind: "idle-takeover",
      fromEpoch: Number(writer.epoch),
      targetUserID: userID,
    });
  }
  const holderActive = await hasActiveDevelopmentAuthorityIn(
    sql,
    writer.userID,
    writer.projectID,
    "Human writer identity is unavailable",
  );
  if (!holderActive) {
    // Revoked writers cannot strand retained Project work indefinitely.
    await db
      .update(change)
      .set({ writerState: "unassigned", writerUserId: null })
      .where(eq(change.id, changeID));
  }
  const [current] = await db
    .select({ changeID: change.id })
    .from(change)
    .where(and(eq(change.id, changeID), eq(change.writerState, "human")));
  if (current && !authorizedTransfer)
    throw new CommandError("conflict", "Another developer is editing this implementation");
}

async function resolveExistingHandoffIn(
  sql: DatabaseTransaction,
  db: WriterTransactionDB,
  changeID: string,
  userID: string,
  commandID: string,
  writer: LockedChangeWriter,
  continuing: boolean,
) {
  if (continuing) return writer;
  const requesterActive = await hasActiveDevelopmentAuthorityIn(
    sql,
    writer.requestedBy,
    writer.projectID,
    "Takeover identity is unavailable",
  );
  if (!requesterActive) {
    await recordEditingDecision(db, {
      commandID,
      changeID,
      actorID: userID,
      kind: "takeover",
      fromEpoch: Number(writer.epoch),
      targetUserID: userID,
    });
    await db
      .update(change)
      .set({
        writerRequestedBy: userID,
        meta: query`${change.meta} || jsonb_build_object(
          'writerRequestId', ${commandID}::text,
          'writerHandoffKind', 'takeover'::text
        )`,
        writerEpoch: query`${change.writerEpoch}+1`,
        writerUpdatedAt: query`now()`,
      })
      .where(eq(change.id, changeID));
    return lockChangeWriterIn(sql, changeID);
  }
  throw new CommandError("conflict", "An editing takeover is already in progress");
}

function assertTakeoverPreconditions(
  writer: LockedChangeWriter,
  continuing: boolean,
  humanTransfer: HumanTransfer | undefined,
  observedEpoch: number | undefined,
) {
  if (observedEpoch !== undefined && writer.epoch !== String(observedEpoch) && !continuing)
    throw new CommandError(
      "conflict",
      "The writer changed. Check the current editing status before taking over.",
    );
  if (humanTransfer && writer.state !== "human" && !continuing)
    throw new CommandError(
      "conflict",
      "Idle takeover applies only to the observed human writer. Agent and unconfirmed work must use explicit Stop.",
    );
}

async function intendTakeoverIn(
  context: WriterContext,
  changeID: string,
  userID: string,
  commandID: string,
  completedEpoch?: string,
  humanTransfer?: HumanTransfer,
  observedEpoch?: number,
) {
  const { database, activity } = context;
  return database.client.begin(async (sql) => {
    const writer = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
    const db = drizzleTransaction(sql);
    const continuing =
      writer.state === "handoff" &&
      writer.handoffKind === "takeover" &&
      writer.requestedBy === userID &&
      writer.requestID === commandID;
    assertTakeoverPreconditions(writer, continuing, humanTransfer, observedEpoch);
    if (humanTransfer && continuing)
      await verifyContinuingHumanTransferIn(db, changeID, userID, commandID, humanTransfer);
    if (completedEpoch) {
      const settled = await isAgentSessionSettledIn(db, changeID);
      if (writer.state !== "agent" || writer.epoch !== completedEpoch || !settled) return null;
    }
    if (!writer.available)
      throw new CommandError("conflict", "This implementation is no longer active");
    if (writer.state === "human") {
      if (writer.userID === userID) return null;
      await validateHumanWriterTakeoverIn(
        sql,
        db,
        activity,
        changeID,
        userID,
        commandID,
        writer,
        humanTransfer,
      );
    }
    if (writer.state === "handoff")
      return resolveExistingHandoffIn(sql, db, changeID, userID, commandID, writer, continuing);
    await db
      .update(monitoringIncident)
      .set({
        state: "blocked",
        reason: "A developer took over source editing. Automatic Delivery is disabled.",
        settledAt: query`now()`,
      })
      .from(change)
      .where(
        and(
          eq(change.id, changeID),
          eq(monitoringIncident.ticketId, change.ticketId),
          eq(monitoringIncident.state, "implementing"),
        ),
      );
    if (!humanTransfer) {
      await recordEditingDecision(db, {
        commandID,
        changeID,
        actorID: userID,
        kind: "takeover",
        fromEpoch: Number(writer.epoch),
        targetUserID: userID,
      });
    }
    await beginWriterHandoff(db, changeID, "takeover", userID, commandID);
    return lockChangeWriterIn(sql, changeID);
  });
}

async function confirmTakeoverIn(
  context: WriterContext,
  changeID: string,
  userID: string,
  commandID: string,
  expectedEpoch: string,
) {
  await context.database.client.begin(async (sql) => {
    const current = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, current.projectID);
    if (
      current.state !== "handoff" ||
      current.epoch !== expectedEpoch ||
      current.requestedBy !== userID ||
      current.requestID !== commandID ||
      !current.available
    )
      throw new CommandError("conflict", "Editing takeover changed before confirmation");
    // Keep the policy lock through external branch confirmation. No new Agent
    // admission or revocation may slip between the grant and publication.
    await context.protect(changeID, [forgeUsername(userID)]);
    // Persist the new human epoch before enabling source writes. The first
    // authorized save confirms it, including after a lost acknowledgement.
    await completeWriterHandoffIn(drizzleTransaction(sql), changeID, "human", userID);
  });
}

export async function takeOverChangeWriter(
  context: WriterContext,
  changeID: string,
  userID: string,
  commandID: string,
  completedEpoch?: string,
  humanTransfer?: HumanTransfer,
  observedEpoch?: number,
): Promise<WriterView> {
  const { database, activity } = context;
  return withExclusiveWriter(database, changeID, async () => {
    const intended = await intendTakeoverIn(
      context,
      changeID,
      userID,
      commandID,
      completedEpoch,
      humanTransfer,
      observedEpoch,
    );
    if (!intended) return readWriterView(database, activity, changeID, userID);
    await context.fenceSource?.(changeID, intended.epoch, false);
    await database.client.begin(async (sql) => {
      const current = await lockChangeWriterIn(sql, changeID);
      if (
        current.state !== "handoff" ||
        current.epoch !== intended.epoch ||
        current.requestID !== commandID
      )
        throw new CommandError("conflict", "Editing takeover changed before fencing");
      await context.protect(changeID, []);
    });
    await fenceAgentForTakeover(context, changeID, intended.fenceAttemptID);
    await confirmTakeoverIn(context, changeID, userID, commandID, intended.epoch);
    return readWriterView(database, activity, changeID, userID);
  });
}

export async function releaseChangeWriter(
  context: WriterContext,
  changeID: string,
  userID: string,
  commandID: string,
  expectedEpoch: number,
): Promise<WriterView> {
  const { database, activity } = context;
  return withExclusiveWriter(database, changeID, async () => {
    const intended = await database.client.begin(async (sql) => {
      const writer = await lockChangeWriterIn(sql, changeID);
      await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
      const db = drizzleTransaction(sql);
      const decision = await findEditingDecisionIn(db, commandID);
      if (
        decision &&
        (decision.actorID !== userID ||
          decision.changeID !== changeID ||
          decision.epoch !== String(expectedEpoch) ||
          decision.kind !== "release")
      )
        throw new CommandError("conflict", "This editing decision identity has different input.");
      if (decision && writer.state !== "handoff") return null;
      if (
        writer.state === "handoff" &&
        writer.handoffKind === "release" &&
        writer.requestedBy === userID &&
        writer.requestID === commandID
      )
        return writer;
      if (
        !writer.available ||
        writer.state !== "human" ||
        writer.userID !== userID ||
        writer.epoch !== String(expectedEpoch)
      )
        throw new CommandError(
          "conflict",
          "The writer changed. Your files have not been discarded.",
        );
      await recordEditingDecision(db, {
        commandID,
        changeID,
        actorID: userID,
        kind: "release",
        fromEpoch: Number(writer.epoch),
        targetUserID: null,
      });
      await beginWriterHandoff(db, changeID, "release", userID, commandID);
      return lockChangeWriterIn(sql, changeID);
    });
    if (!intended) return readWriterView(database, activity, changeID, userID);
    await context.fenceSource?.(changeID, intended.epoch, false);
    await context.protect(changeID, []);
    if (
      !(await awaitRuntimeStopped(context.runtime, context.stopDeadlineMs, intended.fenceAttemptID))
    )
      throw new CommandError(
        "conflict",
        "Release saved. Previous commands have not stopped yet. Check editing status to continue.",
      );
    await database.client.begin(async (sql) => {
      const writer = await lockChangeWriterIn(sql, changeID);
      if (
        writer.state !== "handoff" ||
        writer.epoch !== intended.epoch ||
        writer.handoffKind !== "release" ||
        writer.requestID !== commandID
      )
        throw new CommandError("conflict", "Editing release changed before confirmation.");
      await completeWriterHandoffIn(drizzleTransaction(sql), changeID, "unassigned");
    });
    activity.clear(changeID);
    return readWriterView(database, activity, changeID, userID);
  });
}
