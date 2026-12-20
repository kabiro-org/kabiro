import { eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket, ticketConversation } from "#db/schema";
import { ensureConversationIn } from "../conversations/api";
import { asRecord } from "../models/inference-contracts";
import { agentMessageSchema } from "./contracts";
import { type AgentProjectedMessage, projectMessages } from "./message-projection";
import type { createOpenCodeClient } from "./opencode-adapter";

type Client = ReturnType<typeof createOpenCodeClient>;
type Database = ReturnType<typeof createDatabase>;

export type CurrentTranscript = {
  changeID: string;
  turnID?: string | undefined;
  runtimeAttemptID: string;
  sessionID: string;
  promptInputs?: ReadonlyMap<string, string | null> | undefined;
};

const MAX_RETAINED_MESSAGES = 100;

export function parseRetainedMessages(raw: unknown): AgentProjectedMessage[] {
  const envelope = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(envelope?.["messages"])
      ? envelope["messages"]
      : [];
  return list.slice(-MAX_RETAINED_MESSAGES).flatMap((item) => {
    const parsed = agentMessageSchema.safeParse(item);
    return parsed.success ? [parsed.data as AgentProjectedMessage] : [];
  });
}

export async function listOpenCodeSessionMessages(
  client: Client,
  sessionID: string,
  promptInputs: ReadonlyMap<string, string | null>,
  options?: {
    timeoutMS?: number;
    checkoutDirectory?: string | (() => Promise<string | undefined>);
  },
) {
  const page = await client.message.list(
    { sessionID, limit: MAX_RETAINED_MESSAGES },
    { signal: AbortSignal.timeout(options?.timeoutMS ?? 2_000) },
  );
  const checkoutDirectory =
    typeof options?.checkoutDirectory === "function"
      ? await options.checkoutDirectory()
      : options?.checkoutDirectory;
  return {
    page,
    checkoutDirectory,
    messages: projectMessages(page, promptInputs, checkoutDirectory),
  };
}

export function createSessionArchives(database: Database, client: (attemptID: string) => Client) {
  return {
    async retainedMessages(target: CurrentTranscript) {
      const [row] = await database.db
        .select({ transcript: ticketConversation.codingTranscript })
        .from(ticketConversation)
        .where(eq(ticketConversation.ticketId, target.changeID))
        .limit(1);
      const rec = asRecord(row?.transcript);
      if (
        !rec ||
        rec["sessionID"] !== target.sessionID ||
        rec["runtimeAttemptID"] !== target.runtimeAttemptID ||
        rec["messagesAvailable"] !== true
      )
        return undefined;
      return { messages: parseRetainedMessages(rec), messagesAvailable: true };
    },

    async snapshotTurn(target: CurrentTranscript) {
      try {
        const { messages } = await listOpenCodeSessionMessages(
          client(target.runtimeAttemptID),
          target.sessionID,
          target.promptInputs ?? new Map(),
          { timeoutMS: 5_000 },
        );
        const transcript: Record<string, unknown> = {
          sessionID: target.sessionID,
          runtimeAttemptID: target.runtimeAttemptID,
          ...(target.turnID ? { turnID: target.turnID } : {}),
          messages: messages.slice(-MAX_RETAINED_MESSAGES),
          messagesAvailable: true,
        };
        await database.db.transaction(async (tx) => {
          const [tk] = await tx
            .select({ projectId: ticket.projectId, createdBy: ticket.createdBy })
            .from(ticket)
            .where(eq(ticket.id, target.changeID))
            .limit(1);
          if (!tk) return;
          const conversation = await ensureConversationIn(
            tx,
            tk.projectId,
            target.changeID,
            tk.createdBy,
          );
          await tx
            .update(ticketConversation)
            .set({ codingTranscript: transcript, updatedAt: sql<Date>`now()` })
            .where(eq(ticketConversation.id, conversation.id));
        });
      } catch {
        // Best-effort offline transcript projection; live OpenCode SQLite remains authoritative.
      }
    },
  };
}
