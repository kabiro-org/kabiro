import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { agentTurn, change, conversationContext, ticketConversation } from "#db/schema";
import { archiveContextIn, ensureConversationIn, insertContextIn } from "../conversations/api";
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

export async function upsertCodingContextArchiveIn(
  tx: DbExecutor,
  params: {
    conversationID: string;
    contextID: string | null;
    changeID: string;
    createdBy: string;
    nativeSessionID: string | null;
    session?: unknown;
    transcript: Record<string, unknown>;
    mergeExisting?: (existing: unknown) => Record<string, unknown>;
  },
) {
  const [existing] = await tx
    .select({ id: conversationContext.id, transcript: conversationContext.transcript })
    .from(conversationContext)
    .where(
      and(
        eq(conversationContext.conversationId, params.conversationID),
        eq(conversationContext.kind, "coding"),
        params.contextID
          ? eq(conversationContext.id, params.contextID)
          : eq(conversationContext.original, true),
      ),
    )
    .limit(1);
  const transcript = params.mergeExisting
    ? params.mergeExisting(existing?.transcript)
    : params.transcript;
  if (existing) {
    if (params.session !== undefined) {
      await archiveContextIn(tx, params.conversationID, existing.id, {
        session: params.session,
        transcript,
      });
    } else {
      await tx
        .update(conversationContext)
        .set({
          transcript,
          ...(params.nativeSessionID
            ? {
                nativeSessionId: sql`COALESCE(${conversationContext.nativeSessionId}, ${params.nativeSessionID}::text)`,
              }
            : {}),
        })
        .where(eq(conversationContext.id, existing.id));
    }
    return;
  }
  await insertContextIn(tx, {
    id: crypto.randomUUID(),
    conversationID: params.conversationID,
    commandID: crypto.randomUUID(),
    kind: "coding",
    title: "Original Coding conversation",
    createdBy: params.createdBy,
    changeID: params.changeID,
    nativeSessionID: params.nativeSessionID,
    original: true,
    archive: { session: params.session ?? null, transcript },
    mode: "build",
  });
}

export async function readTurnPromptInputs(
  database: Database,
  params: { changeID: string; contextID: string | null; sessionID?: string },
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
        sql<boolean>`(${agentTurn.input}->>'contextId') IS NOT DISTINCT FROM ${params.contextID}::text`,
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
    async retainedMessages(target: string | CurrentTranscript) {
      if (typeof target === "string") {
        const [ctx] = await database.db
          .select({ transcript: conversationContext.transcript })
          .from(conversationContext)
          .where(and(eq(conversationContext.id, target), eq(conversationContext.kind, "coding")))
          .limit(1);
        const rec = asRecord(ctx?.transcript);
        if (!rec) return undefined;
        const messages = parseRetainedMessages(rec);
        return messages.length > 0 || rec["messagesAvailable"] === true
          ? { messages, messagesAvailable: true }
          : undefined;
      }
      const [row] = await database.db
        .select({ transcript: conversationContext.transcript })
        .from(change)
        .innerJoin(ticketConversation, eq(ticketConversation.ticketId, change.ticketId))
        .innerJoin(
          conversationContext,
          and(
            eq(conversationContext.conversationId, ticketConversation.id),
            eq(conversationContext.kind, "coding"),
            sql<boolean>`CASE
              WHEN ${ticketConversation.activeCodingContextId} IS NULL THEN ${conversationContext.original}
              ELSE ${conversationContext.id} = ${ticketConversation.activeCodingContextId}
            END`,
          ),
        )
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

    async snapshotTurn(target: CurrentTranscript, contextID: string | null = null) {
      try {
        const inputs = await readTurnPromptInputs(database, {
          changeID: target.changeID,
          sessionID: target.sessionID,
          contextID,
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
          if (contextID) {
            await tx
              .update(conversationContext)
              .set({ transcript })
              .where(
                and(
                  eq(conversationContext.id, contextID),
                  eq(conversationContext.changeId, target.changeID),
                  eq(conversationContext.kind, "coding"),
                ),
              );
            return;
          }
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
          await upsertCodingContextArchiveIn(tx, {
            conversationID: conversation.id,
            contextID: null,
            changeID: target.changeID,
            createdBy: ch.createdBy,
            nativeSessionID: target.sessionID,
            transcript,
          });
        });
      } catch {
        // Best-effort offline transcript projection; live OpenCode SQLite remains authoritative.
      }
    },
  };
}
