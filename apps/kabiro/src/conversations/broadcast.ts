import { and, eq, isNull, sql } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, conversationEntry, ticket, ticketConversation } from "#db/schema";
import { appendConversationEntry } from "./store";

export type WorkerGateKind = "needs-reply" | "ready-for-review" | "blocked" | "delivered";

export interface WorkerBroadcastPayload {
  readonly ticketId: string;
  readonly gate: WorkerGateKind;
  readonly gateKey: string;
  readonly summary: string;
}

function shortTicketRef(ticketID: string): string {
  const clean = ticketID
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return clean ? `TCK-${clean}` : "TCK";
}

function looksGerman(text: string): boolean {
  return /[äöüßÄÖÜ]|\b(?:und|der|die|das|für|mit|nicht|bitte|oder|eine|einen|einem|auf|bei|über|wird|soll)\b/i.test(
    text,
  );
}

/**
 * Composes a lively, concise Chief-of-Staff message (1-2 short sentences, zero
 * robotic status stamps) in the Ticket's language so the Orchestrator stream
 * reads like a capable staff engineer checking in.
 */
export function composeChiefOfStaffBroadcast(
  gate: WorkerGateKind,
  ref: string,
  title: string,
  summary?: string,
): string {
  const detail = summary?.trim();
  const german = looksGerman(`${title} ${detail ?? ""}`);
  const cleanDetail =
    detail && detail.toLowerCase() !== title.toLowerCase() && detail.length <= 160
      ? detail.replace(/[.!?]+$/, "")
      : undefined;

  if (gate === "needs-reply") {
    if (german) {
      return cleanDetail
        ? `Kurze Rückfrage zu ${title} (${ref}): ${cleanDetail} — magst du kurz antworten?`
        : `Ich brauche kurz deine Entscheidung zu ${title} (${ref}), bevor ich weitergehe.`;
    }
    return cleanDetail
      ? `Quick question on ${title} (${ref}): ${cleanDetail} — mind weighing in?`
      : `Quick question on ${title} (${ref}) before we lock the spec — mind taking a look?`;
  }
  if (gate === "ready-for-review") {
    if (german) {
      return cleanDetail
        ? `${title} (${ref}) steht zur Prüfung bereit — ${cleanDetail}. Schau gern kurz drüber.`
        : `${title} (${ref}) ist durchgebaut und die Checks sind grün — magst du kurz drüberschauen?`;
    }
    return cleanDetail
      ? `${title} (${ref}) is ready for your eye — ${cleanDetail}.`
      : `${title} (${ref}) is built and checks are green — want to take a quick look?`;
  }
  if (gate === "blocked") {
    if (german) {
      return cleanDetail
        ? `${title} (${ref}) hängt gerade: ${cleanDetail}. Soll ich es anders angehen?`
        : `${title} (${ref}) braucht kurz deine Aufmerksamkeit, bevor es weitergeht.`;
    }
    return cleanDetail
      ? `${title} (${ref}) hit a snag: ${cleanDetail}. Want to take a quick look?`
      : `${title} (${ref}) hit a blocker and needs your input before continuing.`;
  }
  if (german) {
    return cleanDetail
      ? `${title} (${ref}) ist live — ${cleanDetail}.`
      : `${title} (${ref}) ist gemerged und live.`;
  }
  return cleanDetail
    ? `${title} (${ref}) is shipped — ${cleanDetail}.`
    : `${title} (${ref}) is merged and live.`;
}

export type BroadcastPhraser = (input: {
  projectId: string;
  userId: string;
  ticketId: string;
  gate: WorkerGateKind;
  ref: string;
  title: string;
  summary?: string | undefined;
  entryIds: readonly string[];
}) => void;

let activePhraser: BroadcastPhraser | undefined;

export function registerBroadcastPhraser(phraser: BroadcastPhraser | undefined): void {
  activePhraser = phraser;
}

/**
 * Persists an idempotent real Orchestrator broadcast message into the project's
 * main Orchestrator conversation(s) when a Ticket worker hits one of the 4 human gates:
 * `needs-reply`, `ready-for-review`, `blocked`, or `delivered`.
 */
export async function broadcastWorkerGateIn(
  transaction: DatabaseTransaction,
  input: {
    projectId: string;
    ticketId: string;
    gate: WorkerGateKind;
    gateKey: string;
    summary?: string | undefined;
    userId?: string | undefined;
  },
): Promise<void> {
  const db = drizzleTransaction(transaction);
  const [ticketRow] = await db
    .select({ title: ticket.title })
    .from(ticket)
    .where(and(eq(ticket.id, input.ticketId), eq(ticket.projectId, input.projectId)))
    .limit(1);
  const title = ticketRow?.title?.trim() || "Ticket";
  const ref = shortTicketRef(input.ticketId);
  const body = composeChiefOfStaffBroadcast(input.gate, ref, title, input.summary);

  // Target existing main Orchestrator conversations for this project (prefer specific user if given,
  // otherwise all existing project orchestrator threads so the active user always sees the update).
  const conversations = await db
    .select({
      id: ticketConversation.id,
      mode: ticketConversation.mode,
      createdBy: ticketConversation.createdBy,
    })
    .from(ticketConversation)
    .where(
      and(
        eq(ticketConversation.projectId, input.projectId),
        isNull(ticketConversation.ticketId),
        eq(ticketConversation.space, "project"),
        ...(input.userId ? [eq(ticketConversation.createdBy, input.userId)] : []),
      ),
    );

  const payload: WorkerBroadcastPayload = {
    ticketId: input.ticketId,
    gate: input.gate,
    gateKey: input.gateKey,
    summary: input.summary?.trim() || title,
  };

  const createdEntryIds: string[] = [];
  for (const conv of conversations) {
    const existing = await db
      .select({ id: conversationEntry.id })
      .from(conversationEntry)
      .where(
        and(
          eq(conversationEntry.conversationId, conv.id),
          eq(
            sql<string>`${conversationEntry.payload}->'workerBroadcast'->>'gateKey'`,
            input.gateKey,
          ),
        ),
      )
      .limit(1);
    if (existing.length > 0) continue;

    const inserted = await appendConversationEntry(transaction, conv.id, {
      kind: "agent-message",
      actor: "project-agent",
      mode: conv.mode,
      body,
      payload: { workerBroadcast: payload },
      citations: [],
      inReplyToEntryId: null,
      requirementRevisionId: null,
    });
    if (inserted?.id) createdEntryIds.push(inserted.id);
  }

  const phraserUserId = input.userId ?? conversations[0]?.createdBy;
  if (createdEntryIds.length > 0 && activePhraser && phraserUserId) {
    const phraser = activePhraser;
    queueMicrotask(() => {
      try {
        phraser({
          projectId: input.projectId,
          userId: phraserUserId,
          ticketId: input.ticketId,
          gate: input.gate,
          ref,
          title,
          summary: input.summary,
          entryIds: createdEntryIds,
        });
      } catch {
        // Non-blocking: the instant fallback message is already persisted.
      }
    });
  }
}

export async function broadcastWorkerGateForChangeIn(
  transaction: DatabaseTransaction,
  input: {
    changeId: string;
    gate: WorkerGateKind;
    gateKey: string;
    summary?: string | undefined;
  },
): Promise<void> {
  const db = drizzleTransaction(transaction);
  const [row] = await db
    .select({ projectId: change.projectId, ticketId: change.ticketId })
    .from(change)
    .where(eq(change.id, input.changeId))
    .limit(1);
  if (!row) return;
  await broadcastWorkerGateIn(transaction, {
    projectId: row.projectId,
    ticketId: row.ticketId,
    gate: input.gate,
    gateKey: input.gateKey,
    summary: input.summary,
  });
}
