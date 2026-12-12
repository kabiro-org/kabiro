import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change, runtimeAttempt, ticketConversation } from "#db/schema";
import { type PrivateObjects, readJsonBlob, storeJsonBlob } from "../../platform/storage/objects";
import { type AgentMessage, agentMessageSchema } from "./contracts";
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
const asRecord = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function normalizeActivity(
  activity: NonNullable<AgentMessage["activity"]>,
): NonNullable<AgentProjectedMessage["activity"]> {
  const nav = activity.navigation;
  return {
    name: activity.name,
    status: activity.status,
    ...(typeof activity.detail === "string" ? { detail: activity.detail } : {}),
    ...(activity.truncated !== undefined ? { truncated: activity.truncated } : {}),
    ...(nav
      ? {
          navigation: {
            path: nav.path,
            ...(nav.diff !== undefined ? { diff: nav.diff } : {}),
            ...(nav.truncated !== undefined ? { truncated: nav.truncated } : {}),
          },
        }
      : {}),
  };
}

export function parseRetainedMessages(raw: unknown): AgentProjectedMessage[] {
  const envelope = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(envelope?.["messages"])
      ? envelope["messages"]
      : [];
  const messages: AgentProjectedMessage[] = [];
  for (const item of list.slice(-MAX_RETAINED_MESSAGES)) {
    const parsed = agentMessageSchema.safeParse(item);
    if (!parsed.success) continue;
    const { id, role, text, at, truncated, activity } = parsed.data;
    messages.push({
      id,
      role,
      text,
      at,
      ...(truncated !== undefined ? { truncated } : {}),
      ...(activity ? { activity: normalizeActivity(activity) } : {}),
    });
  }
  return messages;
}

export function createSessionArchives(
  database: Database,
  client: (attemptID: string) => Client,
  objects?: PrivateObjects,
) {
  let saving: Promise<void> | undefined;
  const blobOptions = objects ? { objects } : undefined;

  async function readPromptInputs(changeID: string, sessionID: string, contextID: string | null) {
    const rows = await database.db
      .select({ promptID: agentTurn.codingPromptId, input: agentTurn.input })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.changeId, changeID),
          isNotNull(agentTurn.codingPromptId),
          eq(agentTurn.codingSessionId, sessionID),
          sql<boolean>`(${agentTurn.input}->>'contextId') IS NOT DISTINCT FROM ${contextID}`,
        ),
      );
    const inputs = new Map<string, string | null>();
    for (const row of rows) {
      if (!row.promptID) continue;
      const input = asRecord(row.input);
      inputs.set(
        row.promptID,
        !input || input["kind"] === "change-start"
          ? null
          : typeof input["text"] === "string"
            ? input["text"]
            : null,
      );
    }
    return inputs;
  }

  async function retainMessages(
    target: CurrentTranscript,
    messages: readonly AgentProjectedMessage[],
  ) {
    const compact = messages.slice(-MAX_RETAINED_MESSAGES);
    if (compact.length === 0) return;
    const stored = await storeJsonBlob("conversation-transcripts", compact, blobOptions);
    const payload = JSON.stringify({
      sessionID: target.sessionID,
      runtimeAttemptID: target.runtimeAttemptID,
      messages: stored,
    });
    await database.db
      .update(agentTurn)
      .set({
        meta: sql`${agentTurn.meta} || jsonb_build_object('retainedTranscript', ${payload}::jsonb)`,
      })
      .where(
        and(
          eq(agentTurn.id, target.turnID),
          eq(agentTurn.changeId, target.changeID),
          eq(agentTurn.codingSessionId, target.sessionID),
        ),
      );
  }

  async function readTurnTranscript(target: CurrentTranscript) {
    const [row] = await database.db
      .select({ retained: sql<unknown>`${agentTurn.meta}->'retainedTranscript'` })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.id, target.turnID),
          eq(agentTurn.changeId, target.changeID),
          eq(agentTurn.state, "completed"),
          eq(agentTurn.codingSessionId, target.sessionID),
          eq(agentTurn.codingRuntimeAttemptId, target.runtimeAttemptID),
          sql<boolean>`${agentTurn.meta} ? 'retainedTranscript'`,
        ),
      )
      .limit(1);
    const record = asRecord(row?.retained);
    if (
      record?.["sessionID"] !== target.sessionID ||
      record["runtimeAttemptID"] !== target.runtimeAttemptID
    )
      return undefined;
    const decoded = await readJsonBlob<unknown>(record["messages"], blobOptions);
    return { messages: parseRetainedMessages(decoded), messagesAvailable: true };
  }

  async function capturePending() {
    const candidates = await database.db
      .select({
        turnID: agentTurn.id,
        changeID: agentTurn.changeId,
        runtimeAttemptID: runtimeAttempt.id,
        sessionID: agentTurn.codingSessionId,
        contextID: sql<string | null>`${agentTurn.input}->>'contextId'`,
      })
      .from(agentTurn)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, agentTurn.codingRuntimeAttemptId))
      .where(
        and(
          eq(agentTurn.state, "completed"),
          isNotNull(agentTurn.changeId),
          isNotNull(agentTurn.codingPromptId),
          isNotNull(agentTurn.codingSessionId),
          eq(runtimeAttempt.state, "ready"),
          sql<boolean>`NOT (${agentTurn.meta} ? 'retainedTranscript')`,
        ),
      )
      .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
      .limit(4);

    for (const row of candidates) {
      if (!row.changeID || !row.sessionID) continue;
      try {
        const page = await client(row.runtimeAttemptID).message.list(
          { sessionID: row.sessionID, limit: MAX_RETAINED_MESSAGES },
          { signal: AbortSignal.timeout(5_000) },
        );
        const inputs = await readPromptInputs(row.changeID, row.sessionID, row.contextID);
        await retainMessages(
          {
            changeID: row.changeID,
            turnID: row.turnID,
            runtimeAttemptID: row.runtimeAttemptID,
            sessionID: row.sessionID,
          },
          projectMessages(page, inputs),
        );
      } catch {
        // Best-effort offline transcript projection; live OpenCode SQLite remains authoritative.
      }
    }
  }

  return {
    retainMessages,

    async retainedMessages(target: string | CurrentTranscript) {
      if (typeof target === "string") {
        const [conv] = await database.db
          .select({ contexts: ticketConversation.contexts })
          .from(ticketConversation)
          .where(
            sql<boolean>`${ticketConversation.contexts} @> ${JSON.stringify([{ id: target }])}::jsonb`,
          )
          .limit(1);
        const context = conv?.contexts.find(
          (item) =>
            item.id === target && item.kind === "coding" && item.archivedSession !== undefined,
        );
        if (!context) return undefined;
        const transcript = await readJsonBlob<unknown>(context.transcript, blobOptions);
        const messages = parseRetainedMessages(transcript);
        if (messages.length > 0 || asRecord(transcript)?.["messagesAvailable"] === true) {
          return { messages, messagesAvailable: true };
        }
        if (!context.changeId || !context.nativeSessionId) return undefined;
        const archived = asRecord(
          await readJsonBlob<unknown>(context.archivedSession, blobOptions),
        );
        const activeTurnID =
          typeof archived?.["active_turn_id"] === "string" ? archived["active_turn_id"] : null;
        const runtimeAttemptID =
          typeof archived?.["runtime_attempt_id"] === "string"
            ? archived["runtime_attempt_id"]
            : null;
        if (!activeTurnID || !runtimeAttemptID) return undefined;
        return readTurnTranscript({
          changeID: context.changeId,
          turnID: activeTurnID,
          runtimeAttemptID,
          sessionID: context.nativeSessionId,
        });
      }

      const [active] = await database.db
        .select({ id: change.id })
        .from(change)
        .where(
          and(
            eq(change.id, target.changeID),
            eq(change.sessionActiveTurnId, target.turnID),
            eq(change.opencodeSessionId, target.sessionID),
            eq(change.sessionRuntimeAttemptId, target.runtimeAttemptID),
          ),
        )
        .limit(1);
      return active ? readTurnTranscript(target) : undefined;
    },

    savePending() {
      saving ??= capturePending()
        .catch(() => {
          // Best-effort offline transcript projection; live OpenCode SQLite remains authoritative.
        })
        .finally(() => {
          saving = undefined;
        });
      return saving;
    },
  };
}
