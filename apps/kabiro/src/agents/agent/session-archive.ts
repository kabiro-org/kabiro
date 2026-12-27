import { eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket } from "#db/schema";
import { asRecord } from "../models/inference-contracts";
import { type AgentMessage, agentMessageSchema } from "./contracts";
import { projectOpenCodeSession } from "./message-projection";
import type { createOpenCodeClient } from "./opencode-adapter";

type Client = ReturnType<typeof createOpenCodeClient>;
export type CurrentTranscript = {
  changeID: string;
  turnID?: string | undefined;
  runtimeAttemptID: string;
  sessionID: string;
  promptInputs?: ReadonlyMap<string, string | null> | undefined;
};

const MAX_RETAINED = 100;

export function parseRetainedMessages(raw: unknown): AgentMessage[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.["messages"])
      ? (asRecord(raw)?.["messages"] as unknown[])
      : [];
  return list.slice(-MAX_RETAINED).flatMap((item) => {
    const parsed = agentMessageSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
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
    { sessionID, limit: MAX_RETAINED },
    { signal: AbortSignal.timeout(options?.timeoutMS ?? 2_000) },
  );
  const checkoutDirectory =
    typeof options?.checkoutDirectory === "function"
      ? await options.checkoutDirectory()
      : options?.checkoutDirectory;
  return {
    page,
    checkoutDirectory,
    messages: projectOpenCodeSession(page, {
      format: "timeline",
      admittedInputs: promptInputs,
      checkoutDirectory,
    }).messages,
  };
}

export function createSessionArchives(
  database: ReturnType<typeof createDatabase>,
  client: (attemptID: string) => Client,
) {
  return {
    async retainedMessages(target: CurrentTranscript) {
      const [row] = await database.db
        .select({ transcript: ticket.codingTranscript })
        .from(ticket)
        .where(eq(ticket.id, target.changeID))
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
        await database.db
          .update(ticket)
          .set({
            codingTranscript: {
              sessionID: target.sessionID,
              runtimeAttemptID: target.runtimeAttemptID,
              ...(target.turnID && { turnID: target.turnID }),
              messages: messages.slice(-MAX_RETAINED),
              messagesAvailable: true,
            },
            updatedAt: sql<Date>`now()`,
          })
          .where(eq(ticket.id, target.changeID));
      } catch {}
    },
  };
}
