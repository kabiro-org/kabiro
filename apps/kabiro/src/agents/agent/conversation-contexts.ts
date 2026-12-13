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
import type { ArchivedSessionFields } from "./session-archive";

async function selectLockedSettledSessionIn(
  sql: DatabaseTransaction,
  changeID: string,
  expectedContextID: string | null,
  turnID: string | null,
) {
  const [settled] = await sql<Array<ArchivedSessionFields & { nativeID: string | null }>>`
    SELECT
      session.opencode_session_id AS "opencodeSessionID",
      session.session_runtime_attempt_id AS "runtimeAttemptID",
      session.session_active_turn_id AS "activeTurnID",
      ((session.meta->>'sessionNativeSessionConfirmedAt') IS NOT NULL
        OR (session.meta->>'sessionImplementationSessionConfirmedAt') IS NOT NULL) AS confirmed,
      COALESCE(session.meta->>'sessionImplementationSessionId', session.opencode_session_id) AS "nativeID"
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
    archivedPayload: { session: ArchivedSessionFields; transcript: unknown };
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

/** Rotates only conversational context. Source, Sandbox and approved scope stay unchanged. */
export function createCodingContexts(database: ReturnType<typeof createDatabase>) {
  return async (
    changeID: string,
    userID: string,
    commandID: string,
    expectedContextID: string | null,
    transcript: { turn?: { id: string } | null; [key: string]: unknown },
  ) => {
    const { transcript: storedTranscript } = await prepareContextArchive({ transcript });
    return database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, changeID);
      const db = drizzleTransaction(sql);
      await projectDevelopmentAuthorityIn(sql, userID, locked.projectID);
      const [currentChange] = await db
        .select({ ticketID: change.ticketId })
        .from(change)
        .where(eq(change.id, changeID));
      if (!currentChange) throw new CommandError("not-found", "Change not found");
      await ensureConversationIn(sql, locked.projectID, currentChange.ticketID, userID);
      const selectedConversation = alias(ticketConversation, "conversation");
      const [conversation] = await db
        .select({
          id: selectedConversation.id,
          contextID: selectedConversation.activeCodingContextId,
        })
        .from(selectedConversation)
        .innerJoin(change, eq(change.ticketId, selectedConversation.ticketId))
        .where(and(eq(change.id, changeID), eq(selectedConversation.mode, "build")))
        .for("update", { of: selectedConversation });
      if (!conversation)
        throw new CommandError("conflict", "Open this Ticket's Coding conversation first.");
      const previous = await contextCommandIn(sql, {
        conversationID: conversation.id,
        commandID,
        createdBy: userID,
        kind: "coding",
        changeID,
        previousContextID: expectedContextID,
      });
      if (previous) return previous;
      if (!locked.available || conversation.contextID !== expectedContextID)
        throw new CommandError(
          "conflict",
          "The shared Coding context changed. Keep your draft and reload.",
        );
      const settled = await selectLockedSettledSessionIn(
        sql,
        changeID,
        expectedContextID,
        transcript.turn?.id ?? null,
      );
      if (!settled)
        throw new CommandError(
          "conflict",
          "Finish Coding or use Stop and wait for confirmation before starting a new conversation.",
        );
      return persistRotatedContextIn(sql, {
        conversationID: conversation.id,
        existingContextID: conversation.contextID,
        changeID,
        userID,
        commandID,
        expectedContextID,
        nativeID: settled.nativeID,
        archivedPayload: {
          session: {
            opencodeSessionID: settled.opencodeSessionID,
            runtimeAttemptID: settled.runtimeAttemptID,
            activeTurnID: settled.activeTurnID,
            confirmed: settled.confirmed,
          },
          transcript: storedTranscript,
        },
      });
    });
  };
}
