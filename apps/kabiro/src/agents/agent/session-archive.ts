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

export type ArchivedSessionFields = {
  opencodeSessionID: string | null;
  runtimeAttemptID: string | null;
  activeTurnID: string | null;
  confirmed: boolean;
};

export function parseArchivedSessionFields(raw: unknown): ArchivedSessionFields {
  const archived = asRecord(raw);
  const str = (key: string, legacy: string) =>
    typeof archived?.[key] === "string"
      ? archived[key]
      : typeof archived?.[legacy] === "string"
        ? archived[legacy]
        : null;
  return {
    opencodeSessionID: str("opencodeSessionID", "opencode_session_id"),
    runtimeAttemptID: str("runtimeAttemptID", "runtime_attempt_id"),
    activeTurnID: str("activeTurnID", "active_turn_id"),
    confirmed:
      archived?.["confirmed"] === true ||
      archived?.["native_session_confirmed_at"] != null ||
      archived?.["implementation_session_confirmed_at"] != null,
  };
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
  return new Map(rows.map((row) => [row.promptID, row.text]));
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

export function createSessionArchives(
  database: Database,
  client: (attemptID: string) => Client,
  objects?: PrivateObjects,
) {
  let saving: Promise<void> | undefined;
  const blobOptions = objects ? { objects } : undefined;

  async function retainMessages(
    target: CurrentTranscript,
    messages: readonly AgentProjectedMessage[],
  ) {
    const compact = messages.slice(-MAX_RETAINED_MESSAGES);
    const stored =
      compact.length === 0
        ? []
        : await storeJsonBlob("conversation-transcripts", compact, blobOptions);
    const payload = JSON.stringify({
      sessionID: target.sessionID,
      runtimeAttemptID: target.runtimeAttemptID,
      messages: stored,
      ...(compact.length === 0 ? { empty: true } : {}),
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
    if (record["empty"] === true) return { messages: [], messagesAvailable: true };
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
        const inputs = await readTurnPromptInputs(database, {
          changeID: row.changeID,
          sessionID: row.sessionID,
          contextID: row.contextID,
        });
        const { messages } = await listOpenCodeSessionMessages(
          client(row.runtimeAttemptID),
          row.sessionID,
          inputs,
          { timeoutMS: 5_000 },
        );
        await retainMessages(
          {
            changeID: row.changeID,
            turnID: row.turnID,
            runtimeAttemptID: row.runtimeAttemptID,
            sessionID: row.sessionID,
          },
          messages,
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
        const archived = parseArchivedSessionFields(
          await readJsonBlob<unknown>(context.archivedSession, blobOptions),
        );
        if (!archived.activeTurnID || !archived.runtimeAttemptID) return undefined;
        return readTurnTranscript({
          changeID: context.changeId,
          turnID: archived.activeTurnID,
          runtimeAttemptID: archived.runtimeAttemptID,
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
