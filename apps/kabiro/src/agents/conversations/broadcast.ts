import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { change, conversationEntry, ticket, ticketConversation } from "#db/schema";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { nativeModel } from "../models/native";
import { appendConversationEntry, ensureConversationIn } from "./store";

export type WorkerGateKind = "needs-reply" | "ready-for-review" | "blocked" | "delivered";

interface WorkerBroadcastPayload {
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
  phraser?: BroadcastPhraser,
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
  if (createdEntryIds.length > 0 && phraser && phraserUserId) {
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
  phraser?: BroadcastPhraser,
): Promise<void> {
  const db = drizzleTransaction(transaction);
  const [row] = await db
    .select({ projectId: change.projectId, ticketId: change.ticketId })
    .from(change)
    .where(eq(change.id, input.changeId))
    .limit(1);
  if (!row) return;
  await broadcastWorkerGateIn(
    transaction,
    {
      projectId: row.projectId,
      ticketId: row.ticketId,
      gate: input.gate,
      gateKey: input.gateKey,
      summary: input.summary,
    },
    phraser,
  );
}

const CHIEF_OF_STAFF_INSTRUCTIONS = [
  "You are the calm, lively Chief-of-Staff Orchestrator inside Kabiro.",
  "Write ONE short, natural team-chat check-in (1-2 sentences, max 35 words) about a Ticket update.",
  "Match the language of the Ticket title/summary (German if German, English if English).",
  "Lead directly with the outcome or concrete question. Sound like a capable staff engineer.",
  "Never use robotic prefixes ('Update:', 'Notification:', 'Status:'), markdown headings, or fluff ('Hope this helps!', 'Sure!').",
  "Output only the message text.",
].join("\n");

function buildGatePrompt(input: {
  gate: WorkerGateKind;
  ref: string;
  title: string;
  summary?: string | undefined;
}): string {
  const detail = input.summary?.trim();
  return [
    `Ticket: ${input.title} (${input.ref})`,
    `Gate: ${input.gate}`,
    ...(detail && detail.toLowerCase() !== input.title.toLowerCase()
      ? [`Context: ${detail.slice(0, 260)}`]
      : []),
    "Write the short check-in message now:",
  ].join("\n");
}

function sanitizePhrasedBody(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 12 || cleaned.length > 280) return undefined;
  return cleaned;
}

/**
 * Non-blocking LLM phraser for Orchestrator worker-gate broadcasts.
 * Instant warm fallback copy is already persisted inside the transaction; this
 * refines the persisted body asynchronously when a planning model is configured.
 */
export function createBroadcastPhraser(deps: {
  database: ReturnType<typeof createDatabase>;
  resolveModel: (
    projectID: string,
    userID: string,
  ) => Promise<{ modelID: string; connection: ResolvedModelConnection } | undefined>;
}): BroadcastPhraser {
  return (input) => {
    void (async () => {
      try {
        const resolved = await deps.resolveModel(input.projectId, input.userId);
        if (!resolved?.connection || !resolved.modelID) return;
        const model = await nativeModel(resolved.connection, resolved.modelID);
        const { Agent } = await import("@mastra/core/agent");
        const agent = new Agent({
          id: "orchestrator-broadcast-phraser",
          name: "Orchestrator Broadcast Phraser",
          instructions: CHIEF_OF_STAFF_INSTRUCTIONS,
          model,
          durable: false,
        });
        const response = await agent.generate(buildGatePrompt(input), {
          abortSignal: AbortSignal.timeout(5_000),
          maxSteps: 1,
        });
        const phrased = sanitizePhrasedBody(response.text ?? "");
        if (!phrased) return;
        const updated = await deps.database.db
          .update(conversationEntry)
          .set({ body: phrased })
          .where(inArray(conversationEntry.id, [...input.entryIds]))
          .returning({ conversationId: conversationEntry.conversationId });
        const conversationIds = [...new Set(updated.map((row) => row.conversationId))];
        if (conversationIds.length > 0) {
          const convs = await deps.database.db
            .select({
              projectId: ticketConversation.projectId,
              ticketId: ticketConversation.ticketId,
              createdBy: ticketConversation.createdBy,
            })
            .from(ticketConversation)
            .where(inArray(ticketConversation.id, conversationIds));
          await notifyInvalidation(
            deps.database.db,
            convs.flatMap((conv) =>
              conversationInvalidationEvents({
                projectId: conv.projectId,
                ticketId: conv.ticketId,
                audience: conv.ticketId === null ? conv.createdBy : "shared",
              }),
            ),
          );
        }
      } catch {
        // Keep the instant warm fallback copy already persisted in Postgres.
      }
    })();
  };
}
