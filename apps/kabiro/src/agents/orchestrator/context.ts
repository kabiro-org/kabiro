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
  "epicProposal",
  "accepted",
  "roundId",
  "roundIndex",
  "kabiroAction",
  "workerBroadcast",
  "studioFocus",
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
  requirementRevisionId: e.requirementRevisionId,
});

export function buildProjectModelContext(input: {
  prompt: string;
  history: ConversationEntry[];
  inputEntryId?: string;
}) {
  const ordered = [...input.history].sort((a, b) => a.ordinal - b.ordinal);
  const current = input.inputEntryId
    ? ordered.find((e) => e.id === input.inputEntryId)
    : ordered.findLast((e) => e.actor === "user" && e.body === input.prompt);
  const earlier = ordered.filter((e) => e.id !== current?.id);
  const decisions = earlier.filter(
    (e) => e.actor === "user" || e.requirementRevisionId || e.payload["kabiroAction"],
  );
  const replyIds = new Set(
    [...decisions, ...(current ? [current] : [])].map((e) => e.inReplyToEntryId),
  );
  const core = new Set([
    ...decisions.map((e) => e.id),
    ...earlier.filter((e) => replyIds.has(e.id)).map((e) => e.id),
    ...earlier
      .filter((e) => e.payload["workerBroadcast"] !== undefined)
      .slice(-4)
      .map((e) => e.id),
    ...[
      earlier.findLast((e) => e.kind === "question"),
      earlier.findLast((e) => e.payload["requirement"]),
      earlier.findLast((e) => e.payload["epicProposal"]),
    ].flatMap((e) => (e ? [e.id] : [])),
  ]);
  const selected = earlier.filter((e) => core.has(e.id));
  const data = {
    frozenProject: current?.payload["projectContext"] ?? null,
    frozenTicket: current?.payload["ticketContext"] ?? null,
    ...(current?.payload["studioFocus"] ? { frozenStudio: current.payload["studioFocus"] } : {}),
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
