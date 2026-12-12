import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { change, ticketConversation } from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import {
  activateCodingContextIn,
  archiveContextIn,
  contextCommandIn,
  ensureConversationIn,
  insertContextIn,
  prepareContextArchive,
} from "../conversations/api";

function selectSessionSnapshot(sql: ReturnType<typeof createDatabase>["client"], changeID: string) {
  return sql<{ session: unknown }[]>`
    SELECT jsonb_build_object(
      'change_id', session.id,
      'runtime_attempt_id', session.session_runtime_attempt_id,
      'opencode_session_id', session.opencode_session_id,
      'state', session.session_state,
      'active_inbox_id', session.meta->>'sessionActiveInboxId',
      'last_error', session.meta->>'sessionLastError',
      'created_by', session.session_created_by,
      'created_at', session.meta->>'sessionCreatedAt',
      'updated_at', session.session_updated_at,
      'active_turn_id', session.session_active_turn_id,
      'stop_pending', session.session_stop_pending,
      'stop_dispatched', COALESCE((session.meta->>'sessionStopDispatched')::boolean, false),
      'stop_id', session.meta->>'sessionStopId',
      'stop_turn_id', session.meta->>'sessionStopTurnId',
      'native_session_confirmed_at', session.meta->>'sessionNativeSessionConfirmedAt',
      'implementation_session_id', session.meta->>'sessionImplementationSessionId',
      'implementation_session_confirmed_at', session.meta->>'sessionImplementationSessionConfirmedAt'
    ) AS session
    FROM kabiro.change session
    WHERE session.id=${changeID}`;
}

async function selectLockedSettledSessionIn(
  sql: DatabaseTransaction,
  changeID: string,
  expectedContextID: string | null,
  turnID: string | null,
) {
  const [settled] = await sql<{ session: unknown; nativeID: string | null }[]>`
    SELECT jsonb_build_object(
        'change_id', session.id,
        'runtime_attempt_id', session.session_runtime_attempt_id,
        'opencode_session_id', session.opencode_session_id,
        'state', session.session_state,
        'active_inbox_id', session.meta->>'sessionActiveInboxId',
        'last_error', session.meta->>'sessionLastError',
        'created_by', session.session_created_by,
        'created_at', session.meta->>'sessionCreatedAt',
        'updated_at', session.session_updated_at,
        'active_turn_id', session.session_active_turn_id,
        'stop_pending', session.session_stop_pending,
        'stop_dispatched', COALESCE((session.meta->>'sessionStopDispatched')::boolean, false),
        'stop_id', session.meta->>'sessionStopId',
        'stop_turn_id', session.meta->>'sessionStopTurnId',
        'native_session_confirmed_at', session.meta->>'sessionNativeSessionConfirmedAt',
        'implementation_session_id', session.meta->>'sessionImplementationSessionId',
        'implementation_session_confirmed_at', session.meta->>'sessionImplementationSessionConfirmedAt'
      ) AS session,
      COALESCE(session.meta->>'sessionImplementationSessionId',session.opencode_session_id) AS "nativeID"
    FROM kabiro.change session
    WHERE session.id=${changeID} AND session.session_state IN ('committed','stopped') AND NOT session.session_stop_pending
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE change_id=${changeID} AND state IN ('pending','dispatching','running','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.candidate_review WHERE change_id=${changeID} AND state IN ('pending','running'))
      AND (SELECT turn.id::text FROM kabiro.agent_turn turn WHERE turn.change_id=${changeID}
        AND turn.input->>'contextId' IS NOT DISTINCT FROM ${expectedContextID}
        ORDER BY turn.created_at DESC,turn.id DESC LIMIT 1) IS NOT DISTINCT FROM ${turnID}
    FOR UPDATE`;
  return settled;
}

async function persistRotatedContextIn(
  sql: DatabaseTransaction,
  params: {
    conversationID: string;
    existingContextID: string | null;
    changeID: string;
    userID: string;
    commandID: string;
    expectedContextID: string | null;
    nativeID: string | null;
    archivedPayload: { session: unknown; transcript: unknown };
  },
) {
  const db = drizzleTransaction(sql);
  if (params.existingContextID) {
    await archiveContextIn(
      sql,
      params.conversationID,
      params.existingContextID,
      params.archivedPayload,
    );
  } else {
    await insertContextIn(sql, {
      id: crypto.randomUUID(),
      conversationID: params.conversationID,
      commandID: crypto.randomUUID(),
      kind: "coding",
      title: "Original Coding conversation",
      createdBy: params.userID,
      changeID: params.changeID,
      nativeSessionID: params.nativeID,
      original: true,
      archive: params.archivedPayload,
      mode: "build",
    });
  }
  const id = crypto.randomUUID();
  const nativeID = `ses_kabiro_${id.replaceAll("-", "")}`;
  await insertContextIn(sql, {
    id,
    conversationID: params.conversationID,
    commandID: params.commandID,
    kind: "coding",
    title: "New Coding conversation",
    createdBy: params.userID,
    changeID: params.changeID,
    nativeSessionID: nativeID,
    previousContextID: params.expectedContextID,
    mode: "build",
  });
  await activateCodingContextIn(sql, params.conversationID, id);
  await db
    .update(change)
    .set({
      sessionState: "stopped",
      opencodeSessionId: nativeID,
      sessionActiveTurnId: null,
      sessionUpdatedAt: query`now()`,
      meta: query`${change.meta} || jsonb_build_object(
        'sessionNativeSessionConfirmedAt', NULL::text,
        'sessionImplementationSessionId', ${nativeID}::text,
        'sessionImplementationSessionConfirmedAt', NULL::text,
        'sessionActiveInboxId', NULL::text,
        'sessionLastError', NULL::text,
        'sessionStopId', NULL::text,
        'sessionStopTurnId', NULL::text,
        'sessionStopDispatched', false
      )`,
    })
    .where(eq(change.id, params.changeID));
  await notifyChangeById(sql, params.changeID);
  return id;
}

async function attemptCodingContextRotationIn(
  sql: DatabaseTransaction,
  params: {
    changeID: string;
    userID: string;
    commandID: string;
    expectedContextID: string | null;
    turnID: string | null;
    candidateSerialized: string | null;
    storedSession: unknown;
    storedTranscript: unknown;
  },
) {
  const locked = await lockChangeIn(sql, params.changeID);
  const db = drizzleTransaction(sql);
  await projectDevelopmentAuthorityIn(sql, params.userID, locked.projectID);
  const [currentChange] = await db
    .select({ ticketID: change.ticketId })
    .from(change)
    .where(eq(change.id, params.changeID));
  if (!currentChange) throw new CommandError("not-found", "Change not found");
  await ensureConversationIn(sql, locked.projectID, currentChange.ticketID, params.userID);
  const selectedConversation = alias(ticketConversation, "conversation");
  const [conversation] = await db
    .select({
      id: selectedConversation.id,
      contextID: selectedConversation.activeCodingContextId,
    })
    .from(selectedConversation)
    .innerJoin(change, eq(change.ticketId, selectedConversation.ticketId))
    .where(and(eq(change.id, params.changeID), eq(selectedConversation.mode, "build")))
    .for("update", { of: selectedConversation });
  if (!conversation)
    throw new CommandError("conflict", "Open this Ticket's Coding conversation first.");
  const previous = await contextCommandIn(sql, {
    conversationID: conversation.id,
    commandID: params.commandID,
    createdBy: params.userID,
    kind: "coding",
    changeID: params.changeID,
    previousContextID: params.expectedContextID,
  });
  if (previous) return { retry: false as const, id: previous };
  if (!locked.available || conversation.contextID !== params.expectedContextID)
    throw new CommandError(
      "conflict",
      "The shared Coding context changed. Keep your draft and reload.",
    );
  const settled = await selectLockedSettledSessionIn(
    sql,
    params.changeID,
    params.expectedContextID,
    params.turnID,
  );
  if (!settled)
    throw new CommandError(
      "conflict",
      "Finish Coding or use Stop and wait for confirmation before starting a new conversation.",
    );
  const settledSerialized = JSON.stringify(settled.session);
  if (params.candidateSerialized === null || settledSerialized !== params.candidateSerialized) {
    return { retry: true as const, session: settled.session, serialized: settledSerialized };
  }
  const id = await persistRotatedContextIn(sql, {
    conversationID: conversation.id,
    existingContextID: conversation.contextID,
    changeID: params.changeID,
    userID: params.userID,
    commandID: params.commandID,
    expectedContextID: params.expectedContextID,
    nativeID: settled.nativeID,
    archivedPayload: { session: params.storedSession, transcript: params.storedTranscript },
  });
  return { retry: false as const, id };
}

/** Rotates only conversational context. Source, Sandbox and approved scope stay unchanged. */
export function createCodingContexts(database: ReturnType<typeof createDatabase>) {
  return async (
    changeID: string,
    userID: string,
    commandID: string,
    expectedContextID: string | null,
    transcript: { turn?: { id: string } | null; [key: string]: unknown },
  ) => {
    const [initialPreRead] = await selectSessionSnapshot(database.client, changeID);
    let candidateSession = initialPreRead?.session;
    let candidateSerialized = initialPreRead ? JSON.stringify(initialPreRead.session) : null;
    let storedTranscript: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const preStored = await prepareContextArchive({
        ...(candidateSerialized !== null ? { session: candidateSession } : {}),
        ...(storedTranscript === undefined ? { transcript } : {}),
      });
      if (storedTranscript === undefined) storedTranscript = preStored.transcript;
      const outcome = await database.client.begin((sql) =>
        attemptCodingContextRotationIn(sql, {
          changeID,
          userID,
          commandID,
          expectedContextID,
          turnID: transcript.turn?.id ?? null,
          candidateSerialized,
          storedSession: preStored.session,
          storedTranscript,
        }),
      );
      if (!outcome.retry) return outcome.id;
      candidateSession = outcome.session;
      candidateSerialized = outcome.serialized;
    }
    throw new CommandError(
      "conflict",
      "The shared Coding context changed. Keep your draft and reload.",
    );
  };
}
