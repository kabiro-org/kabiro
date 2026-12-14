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

function content(entry: ConversationEntry) {
  const payload = Object.fromEntries(
    CONTENT_KEYS.filter((k) => entry.payload[k] !== undefined).map((k) => [k, entry.payload[k]]),
  );
  return {
    id: entry.id,
    ordinal: entry.ordinal,
    actor: entry.actor,
    kind: entry.kind,
    body: entry.body,
    payload,
    citations: entry.citations,
    inReplyToEntryId: entry.inReplyToEntryId,
    requirementRevisionId: entry.requirementRevisionId,
  };
}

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
  const questionIDs = new Set(
    [...decisions, ...(current ? [current] : [])].map((e) => e.inReplyToEntryId),
  );
  const core = new Set([
    ...decisions.map((e) => e.id),
    ...earlier.filter((e) => questionIDs.has(e.id)).map((e) => e.id),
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
  const includedIds = new Set(selected.map((e) => e.id));
  const data = {
    frozenProject: current?.payload["projectContext"] ?? null,
    frozenTicket: current?.payload["ticketContext"] ?? null,
    ...(current?.payload["studioFocus"] ? { frozenStudio: current.payload["studioFocus"] } : {}),
    conversation: selected.map(content),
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
  const baseJson = JSON.stringify(data);
  let bytes = Buffer.byteLength(baseJson);
  if (bytes > projectContextByteLimit) {
    throw new ProjectContextLimitError();
  }
  let added = false;
  for (const entry of earlier
    .filter((e) => !core.has(e.id))
    .slice(-8)
    .reverse()) {
    const item = content(entry);
    const itemBytes = Buffer.byteLength(JSON.stringify(item));
    const omittedDelta =
      String(data.omittedBackgroundEntries - 1).length -
      String(data.omittedBackgroundEntries).length;
    const nextBytes = bytes + (data.conversation.length > 0 ? 1 : 0) + itemBytes + omittedDelta;
    if (nextBytes <= projectContextByteLimit) {
      data.conversation.push(item);
      data.omittedBackgroundEntries--;
      bytes = nextBytes;
      includedIds.add(entry.id);
      added = true;
    }
  }
  if (added) data.conversation.sort((a, b) => a.ordinal - b.ordinal);
  let serialized = added ? undefined : baseJson;
  return {
    envelope: data as Record<string, unknown>,
    bytes,
    get json() {
      serialized ??= JSON.stringify(data);
      return serialized;
    },
    omittedBackground: earlier.filter((e) => !includedIds.has(e.id)),
  };
}

export const projectModelContext = (input: {
  prompt: string;
  history: ConversationEntry[];
  inputEntryId?: string;
}) => buildProjectModelContext(input).json;

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > maxBytes) end -= 16;
  return text.slice(0, Math.max(0, end)).trim();
}

const isPriorityBackground = (e: ConversationEntry) =>
  e.kind === "question" ||
  e.kind === "answer" ||
  e.kind === "requirement" ||
  e.actor === "user" ||
  Boolean(e.requirementRevisionId) ||
  ["question", "requirement", "epicProposal", "kabiroAction", "workerBroadcast"].some(
    (k) => e.payload[k] !== undefined,
  );

function formatBullet(entry: ConversationEntry, maxChars: number): string | undefined {
  const body = entry.body.replace(/\s+/g, " ").trim();
  const citations = entry.citations.length
    ? ` (${entry.citations.map((c) => `${c.source}:${c.label}`).join(", ")})`
    : "";
  if (!body && !citations) return undefined;
  const excerpt = body.length > maxChars ? `${body.slice(0, maxChars - 1).trimEnd()}…` : body;
  return `- #${entry.ordinal} [${entry.kind}]${citations}${excerpt ? `: ${excerpt}` : ""}`;
}

export function compressOmittedBackground(input: {
  omitted: readonly ConversationEntry[];
  maxBytes?: number;
}): string | undefined {
  if (!input.omitted.length) return undefined;
  const maxBytes = Math.min(input.maxBytes ?? 4 * 1024, 4 * 1024);
  if (maxBytes < 256) return undefined;

  const candidates = [
    ...input.omitted
      .filter(isPriorityBackground)
      .reverse()
      .map((e) => ({ entry: e, maxChars: 480 })),
    ...input.omitted
      .filter((e) => !isPriorityBackground(e))
      .reverse()
      .map((e) => ({ entry: e, maxChars: 220 })),
  ];
  const selected: Array<{ ordinal: number; line: string }> = [];
  let usedBytes = 0;
  for (const { entry, maxChars } of candidates) {
    const line = formatBullet(entry, maxChars);
    if (!line) continue;
    const sep = selected.length > 0 ? 1 : 0;
    const available = maxBytes - usedBytes - sep;
    const fitted =
      Buffer.byteLength(line) <= available
        ? line
        : available >= 64
          ? truncateUtf8(line, available) || undefined
          : undefined;
    if (fitted) {
      selected.push({ ordinal: entry.ordinal, line: fitted });
      usedBytes += sep + Buffer.byteLength(fitted);
    }
    if (maxBytes - usedBytes < 64) break;
  }
  if (!selected.length) return undefined;
  selected.sort((a, b) => a.ordinal - b.ordinal);
  return truncateUtf8(selected.map((s) => s.line).join("\n"), maxBytes) || undefined;
}
