import { and, eq, sql as expression, gt, inArray, isNotNull, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  type ChangeAgentState,
  change,
  runtimeAttempt,
  ticket,
  ticketConversation,
} from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import type { AgentTurnState } from "#domain/conversation";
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

type TableRef<T extends Parameters<typeof alias>[0]> = T | ReturnType<typeof alias<T, string>>;

export type ActiveBuildTurnOptions = {
  turnID?: string;
  changeID?: string;
  attemptID?: string;
  sessionID?: string;
  promptID?: string;
  ownerToken?: string;
  turnStates?: readonly AgentTurnState[];
  sessionStates: readonly ChangeAgentState[];
  tables?: {
    turn?: TableRef<typeof agentTurn>;
    change?: TableRef<typeof change>;
    attempt?: TableRef<typeof runtimeAttempt>;
  };
};

export function activeBuildTurnPredicate(options: ActiveBuildTurnOptions): SQL | undefined {
  const turn = options.tables?.turn ?? agentTurn;
  const ch = options.tables?.change ?? change;
  const attempt = options.tables?.attempt ?? runtimeAttempt;
  return and(
    eq(ch.id, turn.changeId),
    eq(ch.sessionActiveTurnId, turn.id),
    eq(ch.opencodeSessionId, turn.codingSessionId),
    eq(ch.sessionRuntimeAttemptId, turn.codingRuntimeAttemptId),
    eq(ch.runtimeAttemptId, turn.codingRuntimeAttemptId),
    eq(attempt.id, turn.codingRuntimeAttemptId),
    eq(attempt.state, "ready"),
    isNotNull(turn.codingPromptId),
    eq(ch.sessionStopPending, false),
    inArray(ch.sessionState, [...options.sessionStates]),
    options.turnID ? eq(turn.id, options.turnID) : undefined,
    options.changeID ? eq(turn.changeId, options.changeID) : undefined,
    options.attemptID ? eq(turn.codingRuntimeAttemptId, options.attemptID) : undefined,
    options.sessionID ? eq(turn.codingSessionId, options.sessionID) : undefined,
    options.promptID ? eq(turn.codingPromptId, options.promptID) : undefined,
    options.ownerToken
      ? and(
          eq(turn.ownerToken, options.ownerToken),
          gt(turn.ownerExpiresAt, expression`clock_timestamp()`),
        )
      : undefined,
    options.turnStates ? inArray(turn.state, [...options.turnStates]) : undefined,
  );
}

export async function assertActiveBuildTurnIn(
  sql: DatabaseTransaction,
  options: Omit<ActiveBuildTurnOptions, "tables"> & {
    lock?: "share" | "no-key-update-attempt";
    errorMessage: string;
  },
) {
  const turn = alias(agentTurn, "turn");
  const ch = alias(change, "change");
  const attempt = alias(runtimeAttempt, "attempt");
  const base = drizzleTransaction(sql)
    .select({
      id: turn.id,
      projectID: turn.projectId,
      userID: turn.createdBy,
      attemptGeneration: attempt.generation,
      leaseRemainingMS: expression<number>`EXTRACT(EPOCH FROM (${turn.ownerExpiresAt} - clock_timestamp()))::float8 * 1000`,
    })
    .from(turn)
    .innerJoin(ch, eq(ch.id, turn.changeId))
    .innerJoin(attempt, eq(attempt.id, turn.codingRuntimeAttemptId))
    .where(activeBuildTurnPredicate({ ...options, tables: { turn, change: ch, attempt } }));
  const [row] =
    options.lock === "share"
      ? await base.for("share", { of: [attempt, ch] })
      : options.lock === "no-key-update-attempt"
        ? await base.for("no key update", { of: attempt })
        : await base;
  if (!row) {
    throw new CommandError("conflict", options.errorMessage);
  }
  return row;
}

export async function lockTurnChangeIn(
  sql: DatabaseTransaction,
  id: string,
): Promise<string | null> {
  const [scope] = await drizzleTransaction(sql)
    .select({ changeID: agentTurn.changeId })
    .from(agentTurn)
    .where(eq(agentTurn.id, id));
  // The immutable linkage selects a lock, never execution authority. Lock Change
  // before Turn so renewal and validation follow the canonical lock order.
  if (!scope?.changeID) return null;
  await lockChangeIn(sql, scope.changeID);
  return scope.changeID;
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

async function validateBuildAuthorityIn(
  sql: DatabaseTransaction,
  record: AgentTurnRecord,
  command: BuildTurnCommand,
  authority: BuildTurnAuthority,
) {
  const db = drizzleTransaction(sql);
  // Change and Ticket are already locked FOR UPDATE by lockChangeIn; this fresh
  // read occurs after any lock wait and verifies current approval/revision.
  const approved = await sql<Array<{ id: string }>>`
    SELECT change.id FROM kabiro.change change
      JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
        AND ticket.approved_requirement_revision_id = change.approved_requirement_revision_id
      WHERE change.id = ${command.changeId} AND change.project_id = ${command.projectId}
        AND change.state IN ('starting', 'active')
        AND NOT change.session_stop_pending
        AND ticket.id = ${command.ticketId} AND ticket.trashed_at IS NULL
        AND ticket.approved_requirement_revision_id = ${authority.requirementRevisionId}
        AND ticket.approved_requirement_revision_id = (SELECT id FROM kabiro.ticket_revision
          WHERE ticket_id = ${command.ticketId} AND kind = 'requirement' ORDER BY ordinal DESC LIMIT 1)`;
  if (!approved[0]) return false;
  if (
    authority.review &&
    !(await validateReviewAuthorityIn(sql, record.id, command.changeId, authority.review))
  ) {
    return false;
  }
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
  sql: DatabaseTransaction,
  record: AgentTurnRecord,
  lockedChangeID?: string | null,
) {
  const scope = classifyTurnScope(record);
  const { command, authority } = record;
  const db = drizzleTransaction(sql);
  if (scope?.kind === "build") {
    if (lockedChangeID !== scope.command.changeId) {
      await lockChangeIn(sql, scope.command.changeId);
    }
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

  const patches: SQL[] = [];
  if (storedPromptText !== undefined) {
    patches.push(
      expression`jsonb_build_object('codingPromptText', to_jsonb(${storedPromptText}::text))`,
    );
  }
  if (patchedMcp !== undefined) {
    patches.push(
      expression`jsonb_build_object('admittedMcp', COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) || ${JSON.stringify(patchedMcp)}::jsonb)`,
    );
  }
  if (storedContexts !== undefined && originalContexts !== undefined) {
    patches.push(
      expression`CASE WHEN ${agentTurn.meta}->'attachmentContexts' = ${JSON.stringify(originalContexts)}::jsonb THEN jsonb_build_object('attachmentContexts', ${JSON.stringify(storedContexts)}::jsonb) ELSE '{}'::jsonb END`,
    );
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
