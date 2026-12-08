import { and, eq, inArray, isNotNull, ne, notInArray, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  developmentWorkspace,
  runtimeAttempt,
  ticket,
  workspaceSharedDocument,
} from "#db/schema";
import { CommandError } from "../../shared/command-error";
import { projectDevelopmentAuthorityIn } from "./authority";
import { workspaceAuthorityIn } from "./workspace";
import { writerActivity } from "./writer-activity";

export async function lockChangeWriterIn(sql: DatabaseTransaction, changeID: string) {
  // Admission already orders Change before membership. Source and handoff use
  // the same order, including when a save waits for an admitted Agent turn.
  const db = drizzleTransaction(sql);
  const lockedChange = alias(change, "change");
  const lockedTicket = alias(ticket, "ticket");
  const [locked] = await db
    .select({
      projectID: lockedChange.projectId,
      available: query<boolean>`${lockedChange.state} IN ('starting','active','failed') AND ${lockedChange.cancelRequestedAt} IS NULL AND ${lockedTicket.trashedAt} IS NULL`,
      state: lockedChange.writerState,
      epoch: query<string>`${lockedChange.writerEpoch}::text`,
      userID: lockedChange.writerUserId,
      turnID: query<string | null>`${lockedChange.meta}->>'writerTurnId'`,
      fenceAttemptID: lockedChange.writerFenceAttemptId,
      fenceRequired: query<boolean>`COALESCE((${lockedChange.meta}->>'writerFenceRequired')::boolean, false)`,
      requestedBy: lockedChange.writerRequestedBy,
      requestID: query<string | null>`${lockedChange.meta}->>'writerRequestId'`,
      handoffKind: query<
        "takeover" | "release"
      >`COALESCE(${lockedChange.meta}->>'writerHandoffKind', 'takeover')`,
    })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });
  if (!locked) throw new CommandError("not-found", "Change not found");
  return locked;
}

export async function claimAgentWriterIn(
  sql: DatabaseTransaction,
  changeID: string,
  turnID: string,
  commissionerID: string,
) {
  const writer = await lockChangeWriterIn(sql, changeID);
  const db = drizzleTransaction(sql);
  const [sharedDraft] = await db
    .select({ path: workspaceSharedDocument.path })
    .from(workspaceSharedDocument)
    .innerJoin(
      developmentWorkspace,
      eq(developmentWorkspace.id, workspaceSharedDocument.workspaceId),
    )
    .where(
      and(
        eq(developmentWorkspace.changeId, changeID),
        ne(workspaceSharedDocument.syncState, "clean"),
      ),
    )
    .limit(1);
  if (sharedDraft)
    throw new CommandError(
      "conflict",
      "Save or resolve shared editor buffers before commissioning background Coding.",
    );
  const [integration] = await db
    .select({ id: changeCommitOperation.id })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, changeID),
        eq(changeCommitOperation.source, "integration"),
        notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
      ),
    )
    .limit(1);
  if (integration)
    throw new CommandError(
      "conflict",
      "Wait for the retained integration outcome before starting another Agent turn.",
    );
  if (writer.state === "human" && writer.userID !== commissionerID) {
    let activeHolder = true;
    try {
      if (!writer.userID)
        throw new CommandError("conflict", "Human writer identity is unavailable");
      await projectDevelopmentAuthorityIn(sql, writer.userID, writer.projectID);
    } catch (cause) {
      if (!(cause instanceof CommandError) || !["forbidden", "not-found"].includes(cause.code))
        throw cause;
      activeHolder = false;
    }
    if (activeHolder)
      throw new CommandError(
        "conflict",
        "Another developer holds editing. Wait for release before commissioning Coding. Your draft is unchanged.",
      );
  }
  let fencePrevious = writer.state === "human";
  if (writer.state === "handoff")
    throw new CommandError("conflict", "Wait for editing takeover before starting the Agent");
  if (["agent", "agent-preparing"].includes(writer.state) && writer.turnID !== turnID) {
    const [settled] = await sql<{ requiresFence: boolean | null }[]>`SELECT previous.id,
        ((session.session_state='failed' AND previous.state='failed')
          OR (session.session_state IS NOT NULL AND previous.coding_runtime_attempt_id IS NULL
            AND previous.state IN ('failed','stopped'))
          OR (session.session_state='waiting' AND previous.state='completed')) AS "requiresFence"
        FROM kabiro.agent_turn previous
        JOIN kabiro.change session ON session.id=previous.change_id
        WHERE previous.id=${writer.turnID} AND previous.change_id=${changeID}
          AND ((NOT session.session_stop_pending AND (session.session_state IN ('committed','stopped')
          OR (session.session_state='failed' AND session.session_active_turn_id=${writer.turnID}
            AND previous.state='failed')
          OR (session.session_state='waiting' AND session.session_active_turn_id=previous.id
            AND previous.state='completed' AND session.session_runtime_attempt_id=previous.coding_runtime_attempt_id
            AND session.opencode_session_id=previous.coding_session_id
            AND EXISTS(SELECT 1 FROM kabiro.change_commit_operation operation
              WHERE operation.id=previous.id AND operation.change_id=${changeID}
                AND operation.source='agent' AND operation.runtime_attempt_id=previous.coding_runtime_attempt_id
                AND operation.state='failed' AND operation.commit_sha IS NULL AND operation.completed_at IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation operation
              WHERE operation.change_id=${changeID} AND operation.state NOT IN ('succeeded','failed')))))
          OR (previous.state IN ('failed','stopped')
            AND previous.coding_prompt_id IS NOT NULL AND previous.coding_runtime_attempt_id IS NULL
            AND (session.session_state IS NULL OR NOT session.session_stop_pending)))
          AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE change_id=${changeID} AND id<>${turnID} AND state IN ('pending','dispatching','running','uncertain'))`;
    // Known failures and completed empty turns can still own hooks or background
    // processes. A completed no-change commit permits another explicit prompt,
    // but its previous runtime must be fully fenced before the next writer grant.
    // Uncertain work and unconfirmed Stop remain ineligible.
    const [previous] = writer.turnID
      ? await db
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.id, writer.turnID),
              inArray(agentTurn.state, ["completed", "stopped", "failed"]),
            ),
          )
      : [];
    if (!settled || !previous)
      throw new CommandError("conflict", "The previous Agent writer has not been safely released");
    fencePrevious ||= Boolean(settled.requiresFence);
  }
  await db
    .update(change)
    .set({
      writerState: "agent-preparing",
      writerUserId: null,
      writerFenceAttemptId: query`CASE WHEN COALESCE((${change.meta}->>'writerFenceRequired')::boolean, false) THEN ${change.writerFenceAttemptId}
      ELSE ${change.runtimeAttemptId} END`,
      writerRequestedBy: null,
      writerEpoch: query`${change.writerEpoch}+1`,
      writerUpdatedAt: query`now()`,
      meta: query`${change.meta} || jsonb_build_object(
        'writerTurnId', ${turnID}::text,
        'writerFenceRequired', COALESCE((${change.meta}->>'writerFenceRequired')::boolean, false) OR ${fencePrevious}::boolean,
        'writerRequestId', NULL::text,
        'writerHandoffKind', 'takeover'::text
      )`,
    })
    .where(eq(change.id, changeID));
}

export async function workspaceWriteAuthorityIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
) {
  const [workspace] = await drizzleTransaction(sql)
    .select({
      projectID: developmentWorkspace.projectId,
      kind: developmentWorkspace.kind,
      ownerID: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace) throw new CommandError("not-found", "Workspace not found");
  const writer = workspace.changeID ? await lockChangeWriterIn(sql, workspace.changeID) : null;
  const access = await workspaceAuthorityIn(sql, workspaceID, userID, true);
  if (
    writer &&
    (!writer.available ||
      writer.state !== "human" ||
      (!access.collaborative && writer.userID !== userID))
  )
    throw new CommandError(
      "conflict",
      "This Workspace is observation-only. Take over editing before changing files or running commands.",
    );
  if (writer && workspace.changeID)
    writerActivity.observe(workspace.changeID, userID, writer.epoch, "edit");
  return { ...workspace, writerEpoch: writer?.epoch, accessVersion: access.accessVersion };
}

export async function runtimeWriteAuthorityIn(
  sql: DatabaseTransaction,
  attemptID: string,
  userID: string,
) {
  const [attempt] = await drizzleTransaction(sql)
    .select({ workspaceID: runtimeAttempt.workspaceId })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.state, "ready"),
        isNotNull(runtimeAttempt.workspaceId),
      ),
    );
  if (!attempt?.workspaceID)
    throw new CommandError("conflict", "Runtime writing authority is unavailable");
  return workspaceWriteAuthorityIn(sql, attempt.workspaceID, userID);
}
