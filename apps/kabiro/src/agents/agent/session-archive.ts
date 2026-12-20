import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change, ticketConversation } from "#db/schema";
import { ensureConversationIn } from "../conversations/api";
import { asRecord } from "../models/inference-contracts";
import { agentMessageSchema } from "./contracts";
import { type AgentProjectedMessage, projectMessages } from "./message-projection";
import type { createOpenCodeClient } from "./opencode-adapter";

type Client = ReturnType<typeof createOpenCodeClient>;
type Database = ReturnType<typeof createDatabase>;

export type CurrentTranscript = {
  changeID: string;
  turnID: string;
  runtimeAttemptID: string;
  sessionID: string;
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

async function readTurnPromptInputs(
  database: Database,
  params: { changeID: string; sessionID?: string },
): Promise<Map<string, string | null>> {
  const rows = await database.db
    .select({
      promptID: sql<string>`${agentTurn.codingPromptId}`,
      text: sql<
        string | null
      >`CASE WHEN ${agentTurn.input}->>'kind'='change-start' THEN NULL ELSE ${agentTurn.input}->>'text' END`,
    })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, params.changeID),
        isNotNull(agentTurn.codingPromptId),
        params.sessionID !== undefined
          ? eq(agentTurn.codingSessionId, params.sessionID)
          : undefined,
      ),
    );
  return new Map(rows.map((r) => [r.promptID, r.text]));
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
        .from(change)
        .innerJoin(ticketConversation, eq(ticketConversation.ticketId, change.ticketId))
        .where(
          and(
            eq(change.id, target.changeID),
            eq(change.sessionActiveTurnId, target.turnID),
            eq(change.opencodeSessionId, target.sessionID),
            eq(change.sessionRuntimeAttemptId, target.runtimeAttemptID),
          ),
        )
        .limit(1);
      const rec = asRecord(row?.transcript);
      if (
        !rec ||
        rec["sessionID"] !== target.sessionID ||
        rec["runtimeAttemptID"] !== target.runtimeAttemptID ||
        rec["turnID"] !== target.turnID ||
        rec["messagesAvailable"] !== true
      )
        return undefined;
      return { messages: parseRetainedMessages(rec), messagesAvailable: true };
    },

    async snapshotTurn(target: CurrentTranscript) {
      try {
        const inputs = await readTurnPromptInputs(database, {
          changeID: target.changeID,
          sessionID: target.sessionID,
        });
        const { messages } = await listOpenCodeSessionMessages(
          client(target.runtimeAttemptID),
          target.sessionID,
          inputs,
          { timeoutMS: 5_000 },
        );
        const transcript: Record<string, unknown> = {
          sessionID: target.sessionID,
          runtimeAttemptID: target.runtimeAttemptID,
          turnID: target.turnID,
          messages: messages.slice(-MAX_RETAINED_MESSAGES),
          messagesAvailable: true,
        };
        await database.db.transaction(async (tx) => {
          const [ch] = await tx
            .select({
              projectId: change.projectId,
              ticketId: change.ticketId,
              createdBy: change.createdBy,
            })
            .from(change)
            .where(eq(change.id, target.changeID))
            .limit(1);
          if (!ch) return;
          const conversation = await ensureConversationIn(
            tx,
            ch.projectId,
            ch.ticketId,
            ch.createdBy,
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
