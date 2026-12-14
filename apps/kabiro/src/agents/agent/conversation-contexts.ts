import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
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
      const conv = alias(ticketConversation, "conversation");
      const [conversation] = await db
        .select({ id: conv.id, contextID: conv.activeCodingContextId })
        .from(conv)
        .innerJoin(change, eq(change.ticketId, conv.ticketId))
        .where(and(eq(change.id, changeID), eq(conv.mode, "build")))
        .for("update", { of: conv });
      if (!conversation) {
        throw new CommandError("conflict", "Open this Ticket's Coding conversation first.");
      }
      const previous = await contextCommandIn(sql, {
        conversationID: conversation.id,
        commandID,
        createdBy: userID,
        kind: "coding",
        changeID,
        previousContextID: expectedContextID,
      });
      if (previous) return previous;
      if (!locked.available || conversation.contextID !== expectedContextID) {
        throw new CommandError(
          "conflict",
          "The shared Coding context changed. Keep your draft and reload.",
        );
      }
      const [settled] = await sql<Array<ArchivedSessionFields & { nativeID: string | null }>>`
        SELECT session.opencode_session_id AS "opencodeSessionID",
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
            ORDER BY turn.created_at DESC,turn.id DESC LIMIT 1) IS NOT DISTINCT FROM ${transcript.turn?.id ?? null}
        FOR UPDATE`;
      if (!settled) {
        throw new CommandError(
          "conflict",
          "Finish Coding or use Stop and wait for confirmation before starting a new conversation.",
        );
      }
      const archivedPayload = {
        session: {
          opencodeSessionID: settled.opencodeSessionID,
          runtimeAttemptID: settled.runtimeAttemptID,
          activeTurnID: settled.activeTurnID,
          confirmed: settled.confirmed,
        },
        transcript: storedTranscript,
      };
      if (conversation.contextID) {
        await archiveContextIn(sql, conversation.id, conversation.contextID, archivedPayload);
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
          archive: archivedPayload,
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
      await notifyChangeById(sql, changeID);
      return id;
    });
  };
}
