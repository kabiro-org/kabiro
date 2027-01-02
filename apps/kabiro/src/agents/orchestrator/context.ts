import type { ConversationEntry } from "../conversations/api";

export const projectContextByteLimit = 96 * 1024;

export class ProjectContextLimitError extends Error {
  constructor() {
    super(
      "This conversation exceeds the Project Agent context limit. Your input is saved; start a focused conversation rather than lose earlier decisions.",
    );
    this.name = "ProjectContextLimitError";
  }
}

const CONTENT_KEYS = [
  "question",
  "answer",
  "selectedOptionIds",
  "customText",
  "ticket",
  "requirement",
  "accepted",
  "roundId",
  "roundIndex",
  "kabiroAction",
  "contextItems",
] as const;

const projectEntry = (e: ConversationEntry) => ({
  id: e.id,
  ordinal: e.ordinal,
  actor: e.actor,
  kind: e.kind,
  body: e.body,
  payload: Object.fromEntries(
    CONTENT_KEYS.filter((k) => e.payload[k] !== undefined).map((k) => [k, e.payload[k]]),
  ),
  citations: e.citations,
  inReplyToEntryId: e.inReplyToEntryId,
});

export function buildProjectModelContext(input: {
  prompt: string;
  history: ConversationEntry[];
  inputEntryId?: string;
  projectContext?: unknown;
  ticketContext?: unknown;
}) {
  const ordered = [...input.history].sort((a, b) => a.ordinal - b.ordinal);
  const current = input.inputEntryId
    ? ordered.find((e) => e.id === input.inputEntryId)
    : ordered.findLast((e) => e.actor === "user" && e.body === input.prompt);
  const earlier = ordered.filter((e) => e.id !== current?.id);
  const decisions = earlier.filter((e) => e.actor === "user" || e.payload["kabiroAction"]);
  const replyIds = new Set(
    [...decisions, ...(current ? [current] : [])].map((e) => e.inReplyToEntryId),
  );
  const core = new Set([
    ...decisions.map((e) => e.id),
    ...earlier.filter((e) => replyIds.has(e.id)).map((e) => e.id),
    ...[
      earlier.findLast((e) => e.kind === "question"),
      earlier.findLast((e) => e.payload["requirement"]),
    ].flatMap((e) => (e ? [e.id] : [])),
  ]);
  const selected = earlier.filter((e) => core.has(e.id));
  const data = {
    frozenProject: input.projectContext ?? null,
    frozenTicket: input.ticketContext ?? null,
    ...(current?.payload["contextItems"] ? { frozenContext: current.payload["contextItems"] } : {}),
    conversation: selected.map(projectEntry),
    omittedBackgroundEntries: earlier.length - selected.length,
    currentInput: {
      text: input.prompt,
      ...(current
        ? {
            id: current.id,
            inReplyToEntryId: current.inReplyToEntryId,
            ...(current.kind === "answer"
              ? {
                  answer: {
                    selectedOptionIds: current.payload["selectedOptionIds"] ?? [],
                    hasCustomText: Boolean(current.payload["customText"]),
                  },
                }
              : {}),
          }
        : {}),
    },
  };
  let bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes > projectContextByteLimit) throw new ProjectContextLimitError();
  let added = false;
  for (const entry of earlier
    .filter((e) => !core.has(e.id))
    .slice(-8)
    .reverse()) {
    const item = projectEntry(entry);
    const nextBytes = bytes + 1 + Buffer.byteLength(JSON.stringify(item));
    if (nextBytes <= projectContextByteLimit) {
      data.conversation.push(item);
      data.omittedBackgroundEntries--;
      bytes = nextBytes;
      added = true;
    }
  }
  if (added) data.conversation.sort((a, b) => a.ordinal - b.ordinal);
  const json = JSON.stringify(data);
  return { envelope: data as Record<string, unknown>, bytes: Buffer.byteLength(json), json };
}

export type ProjectModelMessage =
  | { readonly role: "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string };

function splitStableProject(raw: unknown): {
  stable: unknown;
  pulse: unknown;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("projectPulse" in raw)) {
    return { stable: raw ?? null, pulse: undefined };
  }
  const { projectPulse, ...rest } = raw as Record<string, unknown>;
  return { stable: rest, pulse: projectPulse };
}

/**
 * Formats conversation history as append-only user/assistant messages so immutable
 * project metadata and earlier turns stay byte-identical across turns (enabling
 * provider KV-cache prefix hits), while volatile state (projectPulse, currentInput)
 * lives strictly in the final user turn.
 */
export function buildProjectModelMessages(input: {
  prompt: string;
  history: ConversationEntry[];
  inputEntryId?: string;
  projectContext?: unknown;
  ticketContext?: unknown;
}): ProjectModelMessage[] {
  const { envelope, bytes, json } = buildProjectModelContext(input);
  if (bytes > projectContextByteLimit) throw new ProjectContextLimitError();
  const conversation = Array.isArray(envelope["conversation"])
    ? (envelope["conversation"] as Array<ReturnType<typeof projectEntry>>)
    : [];
  if (conversation.length === 0) return [{ role: "user", content: json }];

  const { stable, pulse } = splitStableProject(envelope["frozenProject"]);
  const messages: Array<
    { role: "user"; content: string } | { role: "assistant"; content: string }
  > = [];
  const push = (role: "user" | "assistant", chunk: string) => {
    const prev = messages.at(-1);
    if (prev && prev.role === role) prev.content = `${prev.content}\n${chunk}`;
    else if (role === "user") messages.push({ role: "user", content: chunk });
    else messages.push({ role: "assistant", content: chunk });
  };
  if (stable !== null) {
    push("user", JSON.stringify({ frozenProject: stable }));
  } else if (conversation[0]?.actor === "project-agent") {
    push("user", JSON.stringify({ frozenProject: null }));
  }
  for (const entry of conversation) {
    const role: "user" | "assistant" = entry.actor === "project-agent" ? "assistant" : "user";
    push(role, JSON.stringify(entry));
  }
  const tail = JSON.stringify({
    ...(pulse !== undefined ? { projectPulse: pulse } : {}),
    frozenTicket: envelope["frozenTicket"] ?? null,
    ...(envelope["frozenContext"] !== undefined
      ? { frozenContext: envelope["frozenContext"] }
      : {}),
    omittedBackgroundEntries: envelope["omittedBackgroundEntries"] ?? 0,
    currentInput: envelope["currentInput"],
  });
  push("user", tail);
  return messages;
}
