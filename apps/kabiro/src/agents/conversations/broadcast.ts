import { and, eq, isNull, sql } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, conversationEntry, ticket, ticketConversation } from "#db/schema";
import { appendConversationEntry, ensureConversationIn } from "./store";

export function shortTicketRef(ticketID: string): string {
  const clean = ticketID
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return clean ? `TCK-${clean}` : "TCK";
}

export type WorkerGateKind = "needs-reply" | "ready-for-review" | "blocked" | "delivered";

interface WorkerBroadcastPayload {
  readonly ticketId: string;
  readonly gate: WorkerGateKind;
  readonly gateKey: string;
  readonly summary: string;
}

function looksGerman(text: string): boolean {
  return /[äöüßÄÖÜ]|\b(?:und|der|die|das|für|mit|nicht|bitte|oder|eine|einen|einem|auf|bei|über|wird|soll)\b|endpunkt|diagnose|startseite|ansicht|statuskarte|anzeige|einstellung|verlauf|nachricht|hinweis|fehler|datenbank|prüfung|entwurf|veröffentl|freigab/i.test(
    text,
  );
}

type BroadcastTemplateSet = {
  de(ref: string, title: string, detail?: string): string;
  en(ref: string, title: string, detail?: string): string;
};

const broadcastTemplates: Record<WorkerGateKind, BroadcastTemplateSet> = {
  "needs-reply": {
    de: (ref, title, detail) =>
      detail
        ? `Kurze Rückfrage zu ${title} (${ref}): ${detail} — magst du kurz antworten?`
        : `Ich brauche kurz deine Entscheidung zu ${title} (${ref}), bevor ich weitergehe.`,
    en: (ref, title, detail) =>
      detail
        ? `Quick question on ${title} (${ref}): ${detail} — mind weighing in?`
        : `Quick question on ${title} (${ref}) before we lock the spec — mind taking a look?`,
  },
  "ready-for-review": {
    de: (ref, title, detail) =>
      detail
        ? `${title} (${ref}) steht zur Prüfung bereit — ${detail}. Schau gern kurz drüber.`
        : `${title} (${ref}) ist durchgebaut und die Checks sind grün — magst du kurz drüberschauen?`,
    en: (ref, title, detail) =>
      detail
        ? `${title} (${ref}) is ready for your eye — ${detail}.`
        : `${title} (${ref}) is built and checks are green — want to take a quick look?`,
  },
  blocked: {
    de: (ref, title, detail) =>
      detail
        ? `${title} (${ref}) hängt gerade: ${detail}. Soll ich es anders angehen?`
        : `${title} (${ref}) braucht kurz deine Aufmerksamkeit, bevor es weitergeht.`,
    en: (ref, title, detail) =>
      detail
        ? `${title} (${ref}) hit a snag: ${detail}. Want to take a quick look?`
        : `${title} (${ref}) hit a blocker and needs your input before continuing.`,
  },
  delivered: {
    de: (ref, title, detail) =>
      detail
        ? `${title} (${ref}) ist live — ${detail}.`
        : `${title} (${ref}) ist gemerged und live.`,
    en: (ref, title, detail) =>
      detail
        ? `${title} (${ref}) is shipped — ${detail}.`
        : `${title} (${ref}) is merged and live.`,
  },
};

/**
 * Composes a lively, concise Chief-of-Staff message (1-2 short sentences, zero
 * robotic status stamps) in the Ticket's language so the Orchestrator stream
 * reads like a capable staff engineer checking in.
 */
function composeChiefOfStaffBroadcast(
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
  const formatter = german ? broadcastTemplates[gate].de : broadcastTemplates[gate].en;
  return formatter(ref, title, cleanDetail);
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
    .select({
      title: ticket.title,
      responsibleUserId: ticket.responsibleUserId,
      createdBy: ticket.createdBy,
    })
    .from(ticket)
    .where(and(eq(ticket.id, input.ticketId), eq(ticket.projectId, input.projectId)))
    .limit(1);
  const title = ticketRow?.title?.trim() || "Ticket";
  const ref = shortTicketRef(input.ticketId);
  const body = composeChiefOfStaffBroadcast(input.gate, ref, title, input.summary);

  // Target existing main Orchestrator conversations for this project (prefer specific user if given,
  // otherwise all existing project orchestrator threads so the active user always sees the update).
  let conversations = await db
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

  // If the user hasn't started an Orchestrator conversation yet, ensure one exists so
  // Chief-of-Staff check-ins (questions, reviews, blockers) arrive as real chat messages.
  if (conversations.length === 0) {
    const fallbackUserId =
      input.userId ?? ticketRow?.responsibleUserId ?? ticketRow?.createdBy ?? undefined;
    if (fallbackUserId) {
      try {
        const ensured = await ensureConversationIn(
          transaction,
          input.projectId,
          undefined,
          fallbackUserId,
          "project",
        );
        conversations = [{ id: ensured.id, mode: ensured.mode, createdBy: fallbackUserId }];
      } catch {
        // Non-blocking: e.g. if the ticket creator is no longer a project member.
      }
    }
  }

  const payload: WorkerBroadcastPayload = {
    ticketId: input.ticketId,
    gate: input.gate,
    gateKey: input.gateKey,
    summary: input.summary?.trim() || title,
  };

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

    await appendConversationEntry(transaction, conv.id, {
      kind: "agent-message",
      actor: "project-agent",
      mode: conv.mode,
      body,
      payload: { workerBroadcast: payload },
      citations: [],
      inReplyToEntryId: null,
      requirementRevisionId: null,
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
