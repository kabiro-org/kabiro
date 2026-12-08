import { and, eq, sql as expression } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, ticket, ticketConversation } from "#db/schema";
import type { AgentTurnRecord } from "#domain/conversation/agent-turn";
import { lockChangeWriterIn } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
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
import { monitoringChangeAuthorityIn } from "../../integrations/monitoring/authority";
import {
  type BuildTurnAuthority,
  type BuildTurnCommand,
  classifyTurnScope,
  type Database,
} from "./turn-store-types";

export async function lockTurnChangeIn(sql: DatabaseTransaction, id: string) {
  const [scope] = await drizzleTransaction(sql)
    .select({ changeID: agentTurn.changeId })
    .from(agentTurn)
    .where(eq(agentTurn.id, id));
  // The immutable linkage selects a lock, never execution authority. Writer
  // transitions already hold Change before Turn; renewal and validation must
  // follow that order too. The owned row and current authority are read below
  // after this wait, including a fresh lease-expiry check.
  if (scope?.changeID) await lockChangeWriterIn(sql, scope.changeID);
}

async function validateReviewAuthorityIn(
  sql: DatabaseTransaction,
  turnID: string,
  changeID: string,
  review: NonNullable<BuildTurnAuthority["review"]>,
) {
  const [candidate] = await sql`
    SELECT review.id FROM kabiro.candidate_review review
    JOIN kabiro.verification verification ON verification.id=review.verification_id
    JOIN kabiro.change change ON change.id=review.change_id
    WHERE review.id=${review.reviewId} AND review.turn_id=${turnID}
      AND review.change_id=${changeID} AND review.verification_id=${review.verificationId}
      AND review.commit_sha=${review.commitSha} AND review.base_sha=${review.baseSha}
      AND COALESCE((SELECT meta->>'integrationBaseSha' FROM kabiro.change_commit_operation
        WHERE change_id=change.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1),change.base_sha)=review.base_sha
      AND verification.state='succeeded'
      AND (verification.meta->>'runnerId') IS NULL
      AND (verification.runtime_attempt_id IS NULL OR EXISTS(
        SELECT 1 FROM kabiro.runtime_attempt execution
        WHERE execution.id=verification.runtime_attempt_id AND execution.state='stopped'
          AND execution.deleted_at IS NOT NULL
      ))
      AND review.state IN ('pending','running')
      AND review.commit_sha=(SELECT commit_sha FROM kabiro.change_commit_operation
        WHERE change_id=change.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1)`;
  return Boolean(candidate);
}

async function hasBlockingStopIn(
  sql: DatabaseTransaction,
  changeID: string,
  record: AgentTurnRecord,
  renewingPreparation: boolean,
) {
  const stopping = await sql<Array<{ id: string }>>`
    SELECT change.id FROM kabiro.change change
      WHERE change.id = ${changeID} AND change.session_stop_pending
        AND NOT (${renewingPreparation && record.state === "pending"}
          AND (change.meta->>'sessionStopTurnId')::uuid IS DISTINCT FROM ${record.id}::uuid
          AND change.runtime_attempt_id = change.session_runtime_attempt_id
          AND (change.meta->>'writerTurnId')::uuid = ${record.id}::uuid
          AND change.writer_state = 'agent-preparing'
          AND COALESCE((change.meta->>'writerFenceRequired')::boolean, false)
          AND change.writer_fence_attempt_id = change.session_runtime_attempt_id
          AND EXISTS(
            SELECT 1 FROM kabiro.runtime_attempt attempt
            JOIN kabiro.agent_turn turn ON turn.id = (change.meta->>'writerTurnId')::uuid
              AND turn.change_id = change.id AND turn.coding_prompt_id IS NOT NULL
              AND turn.coding_runtime_attempt_id IS NULL
            WHERE attempt.id = change.session_runtime_attempt_id
              AND attempt.change_id = change.id))`;
  return Boolean(stopping[0]);
}

async function validateBuildAuthorityIn(
  sql: DatabaseTransaction,
  record: AgentTurnRecord,
  command: BuildTurnCommand,
  authority: BuildTurnAuthority,
  renewingPreparation: boolean,
) {
  const db = drizzleTransaction(sql);
  const locked = await db
    .select({
      id: change.id,
      state: change.writerState,
      turnID: expression<string | null>`${change.meta}->>'writerTurnId'`,
    })
    .from(change)
    .innerJoin(ticket, eq(ticket.id, change.ticketId))
    .where(
      and(
        eq(change.id, command.changeId),
        eq(change.ticketId, command.ticketId),
        eq(change.projectId, command.projectId),
      ),
    )
    .for("update");
  const writer = locked[0];
  if (!writer) return false;
  if (
    ["human", "handoff"].includes(writer.state) ||
    (["agent", "agent-preparing"].includes(writer.state) && writer.turnID !== record.id)
  ) {
    return false;
  }
  // This fresh read occurs after any lock wait; approval/revision reads from an
  // earlier statement's snapshot cannot authorize newly changed Requirements.
  const approved = await sql<Array<{ id: string }>>`
    SELECT change.id FROM kabiro.change change
      JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
        AND ticket.requirement_approval_id = change.requirement_approval_id
      WHERE change.id = ${command.changeId} AND change.state IN ('starting', 'active')
        AND ticket.id = ${command.ticketId} AND ticket.trashed_at IS NULL
        AND ticket.approved_requirement_revision_id = ${authority.requirementRevisionId}
        AND ticket.approved_requirement_revision_id = (SELECT id FROM kabiro.requirement_revision
          WHERE ticket_id = ${command.ticketId} ORDER BY ordinal DESC LIMIT 1)`;
  if (!approved[0]) return false;
  if (
    authority.review &&
    !(await validateReviewAuthorityIn(sql, record.id, command.changeId, authority.review))
  ) {
    return false;
  }
  if (await hasBlockingStopIn(sql, command.changeId, record, renewingPreparation)) return false;
  const conversations = await db
    .select({
      id: ticketConversation.id,
      mode: ticketConversation.mode,
      version: ticketConversation.version,
      contextID: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.ticketId, command.ticketId))
    .for("update");
  if (command.conversationId === null) {
    return conversations.length === 0 && authority.conversationVersion === null;
  }
  return (
    conversations[0]?.id === command.conversationId &&
    (conversations[0].contextID ?? undefined) === command.contextId &&
    conversations[0].mode === "build" &&
    conversations[0].version === authority.conversationVersion
  );
}

export async function currentAuthorityIn(
  database: Database,
  sql: DatabaseTransaction,
  record: AgentTurnRecord,
  renewingPreparation = false,
) {
  const scope = classifyTurnScope(record);
  const { command, authority } = record;
  const db = drizzleTransaction(sql);
  if (scope?.kind === "build") {
    // Writer transitions take Change before membership. Agent validation must
    // keep this order rather than deadlocking a concurrent human save/handoff.
    await lockChangeWriterIn(sql, scope.command.changeId);
  } else if (command.ticketId) {
    const [currentTicket] = await db
      .select({
        trashed: expression<boolean>`${ticket.trashedAt} IS NOT NULL OR ${ticket.convertedToEpicId} IS NOT NULL`,
      })
      .from(ticket)
      .where(eq(ticket.id, command.ticketId))
      .for("share");
    if (!currentTicket || currentTicket.trashed) return false;
  }
  try {
    await projectAuthorityIn(sql, command.createdBy, command.projectId);
    if (scope?.kind === "build" && scope.authority.monitoringIncidentId) {
      const delegated = await monitoringChangeAuthorityIn(
        database,
        sql,
        scope.command.changeId,
        scope.authority.monitoringIncidentId,
      );
      if (delegated.userId !== command.createdBy) return false;
    }
  } catch (cause) {
    if (cause instanceof CommandError) return false;
    throw cause;
  }
  if (!scope) return false;
  if (scope.kind === "project") {
    const current = scope.command.conversationId
      ? await lockConversation(sql, scope.command.conversationId, scope.command.contextId)
      : undefined;
    return current?.mode === authority.mode && current.version === authority.conversationVersion;
  }
  return validateBuildAuthorityIn(sql, record, scope.command, scope.authority, renewingPreparation);
}

/**
 * Offloads large turn metadata fields (codingPromptText, admittedMcp tools, attachmentContexts)
 * to S3 after the admission transaction has committed and released all SQL locks.
 */
export async function offloadTurnMetaBlobs(database: Database, turnId: string): Promise<void> {
  if (!objectStorageConfigured()) return;
  const [row] = await database.db
    .select({ meta: agentTurn.meta })
    .from(agentTurn)
    .where(eq(agentTurn.id, turnId));
  if (!row) return;
  const meta = row.meta;

  let storedPromptText: string | undefined;
  if (
    typeof meta.codingPromptText === "string" &&
    !meta.codingPromptText.startsWith("s3blob:v1:")
  ) {
    const plaintext = await readTextBlob(meta.codingPromptText);
    const encoded = await storeTextBlob("turn-intents", plaintext);
    if (encoded !== meta.codingPromptText) storedPromptText = encoded;
  }

  let patchedMcp: Record<string, Record<string, unknown>> | undefined;
  if (meta.admittedMcp && typeof meta.admittedMcp === "object") {
    const entries = await Promise.all(
      Object.entries(meta.admittedMcp).map(async ([connectionId, rawPayload]) => {
        if (
          !rawPayload ||
          typeof rawPayload !== "object" ||
          isBlobRef(rawPayload) ||
          !Array.isArray(rawPayload["tools"])
        ) {
          return null;
        }
        const storedTools = await storeJsonBlob("mcp-assignments", rawPayload["tools"]);
        if (!isBlobRef(storedTools)) return null;
        return [connectionId, { ...rawPayload, tools: storedTools }] as const;
      }),
    );
    const changed = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (changed.length > 0) patchedMcp = Object.fromEntries(changed);
  }

  let storedContexts: BlobRef | undefined;
  let originalContexts: Record<string, unknown> | undefined;
  if (
    meta.attachmentContexts &&
    typeof meta.attachmentContexts === "object" &&
    !Array.isArray(meta.attachmentContexts) &&
    !isBlobRef(meta.attachmentContexts) &&
    Object.keys(meta.attachmentContexts).length > 0
  ) {
    const encoded = await storeJsonBlob("turn-attachments", meta.attachmentContexts);
    if (isBlobRef(encoded)) {
      storedContexts = encoded;
      originalContexts = meta.attachmentContexts;
    }
  }

  if (storedPromptText !== undefined) {
    await database.db
      .update(agentTurn)
      .set({
        meta: expression`jsonb_set(${agentTurn.meta}, '{codingPromptText}', to_jsonb(${storedPromptText}::text), true)`,
      })
      .where(eq(agentTurn.id, turnId));
  }
  if (patchedMcp !== undefined) {
    await database.db
      .update(agentTurn)
      .set({
        meta: expression`jsonb_set(${agentTurn.meta}, '{admittedMcp}', COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) || ${JSON.stringify(patchedMcp)}::jsonb, true)`,
      })
      .where(eq(agentTurn.id, turnId));
  }
  if (storedContexts !== undefined && originalContexts !== undefined) {
    await database.db
      .update(agentTurn)
      .set({
        meta: expression`jsonb_set(${agentTurn.meta}, '{attachmentContexts}', ${JSON.stringify(storedContexts)}::jsonb, true)`,
      })
      .where(
        and(
          eq(agentTurn.id, turnId),
          expression`${agentTurn.meta}->'attachmentContexts' = ${JSON.stringify(originalContexts)}::jsonb`,
        ),
      );
  }
}
