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

const GERMAN_RE =
  /[äöüßÄÖÜ]|\b(?:und|der|die|das|für|mit|nicht|bitte|oder|eine|einen|einem|auf|bei|über|wird|soll)\b|endpunkt|diagnose|startseite|ansicht|statuskarte|anzeige|einstellung|verlauf|nachricht|hinweis|fehler|datenbank|prüfung|entwurf|veröffentl|freigab/i;

const BROADCAST_TEMPLATES: Record<
  WorkerGateKind,
  Record<"de" | "en", (ref: string, title: string, detail?: string) => string>
> = {
  "needs-reply": {
    de: (r, t, d) =>
      d
        ? `Kurze Rückfrage zu ${t} (${r}): ${d} — magst du kurz antworten?`
        : `Ich brauche kurz deine Entscheidung zu ${t} (${r}), bevor ich weitergehe.`,
    en: (r, t, d) =>
      d
        ? `Quick question on ${t} (${r}): ${d} — mind weighing in?`
        : `Quick question on ${t} (${r}) before we lock the spec — mind taking a look?`,
  },
  "ready-for-review": {
    de: (r, t, d) =>
      d
        ? `${t} (${r}) steht zur Prüfung bereit — ${d}. Schau gern kurz drüber.`
        : `${t} (${r}) ist durchgebaut und die Checks sind grün — magst du kurz drüberschauen?`,
    en: (r, t, d) =>
      d
        ? `${t} (${r}) is ready for your eye — ${d}.`
        : `${t} (${r}) is built and checks are green — want to take a quick look?`,
  },
  blocked: {
    de: (r, t, d) =>
      d
        ? `${t} (${r}) hängt gerade: ${d}. Soll ich es anders angehen?`
        : `${t} (${r}) braucht kurz deine Aufmerksamkeit, bevor es weitergeht.`,
    en: (r, t, d) =>
      d
        ? `${t} (${r}) hit a snag: ${d}. Want to take a quick look?`
        : `${t} (${r}) hit a blocker and needs your input before continuing.`,
  },
  delivered: {
    de: (r, t, d) => (d ? `${t} (${r}) ist live — ${d}.` : `${t} (${r}) ist gemerged und live.`),
    en: (r, t, d) => (d ? `${t} (${r}) is shipped — ${d}.` : `${t} (${r}) is merged and live.`),
  },
};

/** Persists an idempotent Chief-of-Staff broadcast message into the project's Orchestrator conversation(s). */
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
  const detail = input.summary?.trim();
  const cleanDetail =
    detail && detail.toLowerCase() !== title.toLowerCase() && detail.length <= 160
      ? detail.replace(/[.!?]+$/, "")
      : undefined;
  const lang = GERMAN_RE.test(`${title} ${detail ?? ""}`) ? "de" : "en";
  const body = BROADCAST_TEMPLATES[input.gate][lang](
    shortTicketRef(input.ticketId),
    title,
    cleanDetail,
  );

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

  if (conversations.length === 0) {
    const fallbackUserId = input.userId ?? ticketRow?.responsibleUserId ?? ticketRow?.createdBy;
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
        /* Non-blocking if the ticket creator is no longer a project member. */
      }
    }
  }

  const workerBroadcast = {
    ticketId: input.ticketId,
    gate: input.gate,
    gateKey: input.gateKey,
    summary: detail || title,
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
      payload: { workerBroadcast },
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
  const [row] = await drizzleTransaction(transaction)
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
