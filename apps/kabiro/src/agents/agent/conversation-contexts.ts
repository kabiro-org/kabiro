import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { change, ticketConversation } from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeWriterIn } from "../../platform/access/change-writer";
import { CommandError } from "../../shared/command-error";
import {
  activateCodingContextIn,
  archiveContextIn,
  contextCommandIn,
  ensureConversationIn,
  insertContextIn,
  prepareContextTranscript,
} from "../conversations/api";

/** Rotates only conversational context. Source, Sandbox and approved scope stay unchanged. */
export function createCodingContexts(database: ReturnType<typeof createDatabase>) {
  return async (
    changeID: string,
    userID: string,
    commandID: string,
    expectedContextID: string | null,
    transcript: { turn?: { id: string } | null; [key: string]: unknown },
  ) => {
    const storedTranscript = await prepareContextTranscript(transcript);
    return database.client.begin(async (sql) => {
      const writer = await lockChangeWriterIn(sql, changeID);
      const db = drizzleTransaction(sql);
      await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
      const [currentChange] = await db
        .select({ ticketID: change.ticketId })
        .from(change)
        .where(eq(change.id, changeID));
      if (!currentChange) throw new CommandError("not-found", "Change not found");
      await ensureConversationIn(sql, writer.projectID, currentChange.ticketID, userID);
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
      if (
        !writer.available ||
        conversation.contextID !== expectedContextID ||
        writer.state === "handoff" ||
        (writer.state === "human" && writer.userID !== userID)
      )
        throw new CommandError(
          "conflict",
          "The shared Coding or editing context changed. Keep your draft and check its current owner.",
        );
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
        AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation WHERE change_id=${changeID} AND state NOT IN ('succeeded','failed'))
        AND NOT EXISTS(SELECT 1 FROM kabiro.candidate_review WHERE change_id=${changeID} AND state IN ('pending','running'))
        AND (SELECT turn.id::text FROM kabiro.agent_turn turn WHERE turn.change_id=${changeID}
          AND turn.input->>'contextId' IS NOT DISTINCT FROM ${expectedContextID}
          ORDER BY turn.created_at DESC,turn.id DESC LIMIT 1) IS NOT DISTINCT FROM ${transcript.turn?.id ?? null}
      FOR UPDATE`;
      if (!settled)
        throw new CommandError(
          "conflict",
          "Finish Coding or use Stop and wait for confirmation before starting a new conversation.",
        );
      if (conversation.contextID) {
        await archiveContextIn(sql, conversation.id, conversation.contextID, {
          session: settled.session,
          transcript: storedTranscript,
        });
      } else {
        await insertContextIn(sql, {
          id: crypto.randomUUID(),
          conversationID: conversation.id,
          commandID: crypto.randomUUID(),
          kind: "coding",
          title: "Original Coding conversation",
          createdBy: userID,
          changeID,
          nativeSessionID: settled.nativeID,
          original: true,
          archive: { session: settled.session, transcript: storedTranscript },
          mode: "build",
        });
      }
      const id = crypto.randomUUID();
      const nativeID = `ses_kabiro_${id.replaceAll("-", "")}`;
      await insertContextIn(sql, {
        id,
        conversationID: conversation.id,
        commandID,
        kind: "coding",
        title: "New Coding conversation",
        createdBy: userID,
        changeID,
        nativeSessionID: nativeID,
        previousContextID: expectedContextID,
        mode: "build",
      });
      await activateCodingContextIn(sql, conversation.id, id);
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
        .where(eq(change.id, changeID));
      return id;
    });
  };
}
