import { and, eq, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import {
  agentTurn,
  auditEvent,
  authUser,
  changeAgentSession,
  changeEditingRequest,
  changeWriter,
  runtimeAttempt,
} from "#db/schema";
import type { WriterActivity } from "../access/api";
import { lockChangeWriterIn } from "../access/api";
import { projectDevelopmentAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import {
  CHANGE_EDITING_DECISION_KIND,
  hasCollaborativeWorkspace,
  type WriterDatabase,
  type WriterView,
} from "./writer-decisions";

function readPendingEditingRequestsIn(
  db: ReturnType<typeof drizzleTransaction>,
  changeID: string,
  writerEpoch: number,
  userID: string,
) {
  return db
    .select({
      id: changeEditingRequest.id,
      userID: authUser.id,
      name: query<string>`left(${authUser.name},160)`,
      epoch: changeEditingRequest.writerEpoch,
    })
    .from(changeEditingRequest)
    .innerJoin(authUser, eq(authUser.id, changeEditingRequest.requesterId))
    .where(
      and(
        eq(changeEditingRequest.changeId, changeID),
        eq(changeEditingRequest.writerEpoch, writerEpoch),
        eq(changeEditingRequest.state, "requested"),
        or(eq(changeEditingRequest.ownerId, userID), eq(changeEditingRequest.requesterId, userID)),
      ),
    )
    .orderBy(changeEditingRequest.createdAt, changeEditingRequest.id);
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
      .select({ stopPending: changeAgentSession.stopPending })
      .from(changeAgentSession)
      .where(eq(changeAgentSession.changeId, changeID));
    const stopPending = agent?.stopPending ?? false;
    const presence =
      writer.state === "human" && writer.userID
        ? activity.snapshot(changeID, writer.userID, writer.epoch)
        : null;
    if (writer.state !== "human") activity.clear(changeID);
    const requests =
      writer.state === "human"
        ? await readPendingEditingRequestsIn(db, changeID, Number(writer.epoch), userID)
        : [];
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
      requests: requests.map((request) => ({
        id: request.id,
        requester: { id: request.userID, name: request.name },
        epoch: request.epoch,
      })),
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

export async function requestChangeEditing(
  database: WriterDatabase,
  changeID: string,
  userID: string,
  commandID: string,
  expectedEpoch: number,
) {
  await database.client.begin(async (sql) => {
    const writer = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
    const db = drizzleTransaction(sql);
    const [previous] = await db
      .select({
        changeID: changeEditingRequest.changeId,
        userID: changeEditingRequest.requesterId,
        epoch: changeEditingRequest.writerEpoch,
      })
      .from(changeEditingRequest)
      .where(eq(changeEditingRequest.id, commandID));
    if (previous) {
      if (
        previous.changeID !== changeID ||
        previous.userID !== userID ||
        previous.epoch !== expectedEpoch
      )
        throw new CommandError("conflict", "This editing request identity has different input.");
      return;
    }
    if (
      !writer.available ||
      writer.state !== "human" ||
      writer.userID === userID ||
      writer.epoch !== String(expectedEpoch) ||
      !writer.userID
    )
      throw new CommandError("conflict", "The writer changed. Check the current editing status.");
    await db
      .insert(changeEditingRequest)
      .values({
        id: commandID,
        changeId: changeID,
        requesterId: userID,
        ownerId: writer.userID,
        writerEpoch: expectedEpoch,
        state: "requested",
        createdBy: userID,
      })
      .onConflictDoNothing({
        target: [
          changeEditingRequest.changeId,
          changeEditingRequest.requesterId,
          changeEditingRequest.writerEpoch,
        ],
        where: query`${changeEditingRequest.completedAt} IS NULL`,
      });
  });
}

export async function findEditingRequestRequester(
  database: WriterDatabase,
  changeID: string,
  userID: string,
  requestID: string,
): Promise<string> {
  const [request] = await database.db
    .select({ requesterID: changeEditingRequest.requesterId })
    .from(changeEditingRequest)
    .where(
      and(
        eq(changeEditingRequest.id, requestID),
        eq(changeEditingRequest.changeId, changeID),
        eq(changeEditingRequest.ownerId, userID),
      ),
    );
  if (!request) throw new CommandError("not-found", "Editing request not found.");
  return request.requesterID;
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
    .select({ commandID: changeWriter.requestId })
    .from(changeWriter)
    .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeWriter.fenceAttemptId))
    .where(
      and(
        eq(changeWriter.changeId, changeID),
        eq(changeWriter.state, "handoff"),
        eq(changeWriter.handoffKind, "takeover"),
        eq(changeWriter.requestedBy, userID),
        isNotNull(changeWriter.requestId),
        or(
          isNull(changeWriter.fenceAttemptId),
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
      commandID: changeWriter.requestId,
      epoch: query<number>`(${auditEvent.payload}->>'fromEpoch')::bigint::float8`,
    })
    .from(changeWriter)
    .innerJoin(
      auditEvent,
      and(
        eq(auditEvent.id, changeWriter.requestId),
        eq(auditEvent.kind, CHANGE_EDITING_DECISION_KIND),
        eq(auditEvent.scopeType, "change"),
        eq(auditEvent.scopeId, query<string>`${changeWriter.changeId}::text`),
        eq(auditEvent.actorId, changeWriter.requestedBy),
        eq(query<string>`${auditEvent.payload}->>'kind'`, "release"),
        eq(query`(${auditEvent.payload}->>'fromEpoch')::bigint + 1`, changeWriter.epoch),
      ),
    )
    .where(
      and(
        eq(changeWriter.changeId, changeID),
        eq(changeWriter.state, "handoff"),
        eq(changeWriter.handoffKind, "release"),
        eq(changeWriter.requestedBy, userID),
      ),
    );
  // Reconcile the already commissioned release, not a new editing command.
  // The exact decision rechecks authority and all fences after transport loss.
  if (release?.commandID)
    return { kind: "release", commandID: release.commandID, epoch: release.epoch };
  return null;
}
