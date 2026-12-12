import { and, eq, sql as expression } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, ticket, ticketConversation } from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import { monitoringChangeAuthorityIn } from "../../integrations/monitoring/authority";
import { lockChangeIn } from "../../platform/access/api";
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
  // The immutable linkage selects a lock, never execution authority. Lock Change
  // before Turn so renewal and validation follow the canonical lock order.
  if (scope?.changeID) await lockChangeIn(sql, scope.changeID);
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
      AND COALESCE(change.integration_base_sha, change.base_sha)=review.base_sha
      AND verification.state='succeeded'
      AND (verification.meta->>'runnerId') IS NULL
      AND (verification.runtime_attempt_id IS NULL OR EXISTS(
        SELECT 1 FROM kabiro.runtime_attempt execution
        WHERE execution.id=verification.runtime_attempt_id AND execution.state='stopped'
          AND execution.deleted_at IS NOT NULL
      ))
      AND review.state IN ('pending','running')
      AND review.commit_sha=change.head_sha`;
  return Boolean(candidate);
}

async function hasBlockingStopIn(sql: DatabaseTransaction, changeID: string) {
  const stopping = await sql<Array<{ id: string }>>`
    SELECT change.id FROM kabiro.change change
      WHERE change.id = ${changeID} AND change.session_stop_pending`;
  return Boolean(stopping[0]);
}

async function validateBuildAuthorityIn(
  sql: DatabaseTransaction,
  record: AgentTurnRecord,
  command: BuildTurnCommand,
  authority: BuildTurnAuthority,
) {
  const db = drizzleTransaction(sql);
  const locked = await db
    .select({ id: change.id })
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
  if (!locked[0]) return false;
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
  if (await hasBlockingStopIn(sql, command.changeId)) return false;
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
  _renewingPreparation = false,
) {
  const scope = classifyTurnScope(record);
  const { command, authority } = record;
  const db = drizzleTransaction(sql);
  if (scope?.kind === "build") {
    await lockChangeIn(sql, scope.command.changeId);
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
  return validateBuildAuthorityIn(sql, record, scope.command, scope.authority);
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
