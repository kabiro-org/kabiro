import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { change, ticketConversation } from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { readChangeScopeIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import {
  activateCodingContextIn,
  contextCommandIn,
  ensureConversationIn,
  insertContextIn,
} from "../conversations/api";
import { asRecord } from "../models/inference-contracts";
import { parseRetainedMessages, upsertCodingContextArchiveIn } from "./session-archive";

type SettledContextRow = {
  opencodeSessionID: string | null;
  runtimeAttemptID: string | null;
  activeTurnID: string | null;
  confirmed: boolean;
  nativeID: string | null;
};

export function createCodingContexts(database: ReturnType<typeof createDatabase>) {
  return (
    changeID: string,
    userID: string,
    commandID: string,
    expectedContextID: string | null,
    transcript: { turn?: { id: string } | null; [key: string]: unknown },
  ) =>
    database.db.transaction(async (tx) => {
      const locked = await readChangeScopeIn(tx, changeID);
      await projectDevelopmentAuthorityIn(tx, userID, locked.projectID);
      const [currentChange] = await tx
        .select({ ticketID: change.ticketId })
        .from(change)
        .where(eq(change.id, changeID));
      if (!currentChange) throw new CommandError("not-found", "Change not found");
      await ensureConversationIn(tx, locked.projectID, currentChange.ticketID, userID);
      const conv = alias(ticketConversation, "conversation");
      const [conversation] = await tx
        .select({ id: conv.id, contextID: conv.activeCodingContextId })
        .from(conv)
        .innerJoin(change, eq(change.ticketId, conv.ticketId))
        .where(and(eq(change.id, changeID), eq(conv.mode, "build")));
      if (!conversation)
        throw new CommandError("conflict", "Open this Ticket's Coding conversation first.");
      const previous = await contextCommandIn(tx, {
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
      const [settled] = await tx.execute<SettledContextRow>(query`
        SELECT session.opencode_session_id AS "opencodeSessionID",
          session.session_runtime_attempt_id AS "runtimeAttemptID",
          session.session_active_turn_id AS "activeTurnID",
          (session.session_state = 'committed' OR EXISTS(
            SELECT 1 FROM kabiro.agent_turn t
            WHERE t.change_id = session.id
              AND t.coding_session_id IS NOT NULL
              AND t.state IN ('dispatching', 'running', 'completed', 'stopped')
              AND (t.input->>'contextId') IS NOT DISTINCT FROM ${expectedContextID}::text
          )) AS confirmed,
          COALESCE(
            (SELECT t.coding_session_id FROM kabiro.agent_turn t
             WHERE t.change_id = session.id
               AND t.coding_session_id IS NOT NULL
               AND (t.authority->'review') IS NULL
               AND (t.input->>'contextId') IS NOT DISTINCT FROM ${expectedContextID}::text
             ORDER BY t.created_at DESC, t.id DESC LIMIT 1),
            session.opencode_session_id
          ) AS "nativeID"
        FROM kabiro.change session
        WHERE session.id=${changeID} AND session.session_state IN ('committed','stopped')
          AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE change_id=${changeID} AND state IN ('pending','dispatching','running'))
          AND NOT EXISTS(SELECT 1 FROM kabiro.candidate_review WHERE change_id=${changeID} AND state IN ('pending','running'))
          AND (SELECT turn.id::text FROM kabiro.agent_turn turn WHERE turn.change_id=${changeID}
            AND turn.input->>'contextId' IS NOT DISTINCT FROM ${expectedContextID}
            ORDER BY turn.created_at DESC,turn.id DESC LIMIT 1) IS NOT DISTINCT FROM ${transcript.turn?.id ?? null}`);
      if (!settled)
        throw new CommandError(
          "conflict",
          "Finish Coding or use Stop and wait for confirmation before starting a new conversation.",
        );
      await upsertCodingContextArchiveIn(tx, {
        conversationID: conversation.id,
        contextID: conversation.contextID,
        changeID,
        createdBy: userID,
        nativeSessionID: settled.nativeID,
        session: {
          opencodeSessionID: settled.opencodeSessionID,
          runtimeAttemptID: settled.runtimeAttemptID,
          activeTurnID: settled.activeTurnID,
          confirmed: settled.confirmed,
        },
        transcript,
        mergeExisting: (existing) => {
          if (transcript["messagesAvailable"] === true) return transcript;
          const saved = asRecord(existing);
          const messages = saved ? parseRetainedMessages(saved) : [];
          return saved && (messages.length > 0 || saved["messagesAvailable"] === true)
            ? { ...transcript, messages, messagesAvailable: true }
            : transcript;
        },
      });
      const id = crypto.randomUUID();
      const nativeID = `ses_kabiro_${id.replaceAll("-", "")}`;
      await insertContextIn(tx, {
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
      await activateCodingContextIn(tx, conversation.id, id);
      await tx
        .update(change)
        .set({
          sessionState: "stopped",
          opencodeSessionId: nativeID,
          sessionActiveTurnId: null,
          sessionUpdatedAt: query`now()`,
          meta: query`${change.meta} || jsonb_build_object('sessionLastError', NULL::text)`,
        })
        .where(eq(change.id, changeID));
      await notifyChangeById(tx, changeID);
      return id;
    });
}
