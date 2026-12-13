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

// Operational payloads and repeated admission snapshots are not model memory.
// Keep source provenance, authored decisions and proposal content, never a second store.
function content(entry: ConversationEntry) {
  const payload = Object.fromEntries(
    [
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
    ]
      .filter((key) => entry.payload[key] !== undefined)
      .map((key) => [key, entry.payload[key]]),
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
    ? ordered.find((entry) => entry.id === input.inputEntryId)
    : ordered.findLast((entry) => entry.actor === "user" && entry.body === input.prompt);
  const earlier = ordered.filter((entry) => entry.id !== current?.id);
  const decisions = earlier.filter(
    (entry) =>
      entry.actor === "user" || entry.requirementRevisionId || entry.payload["kabiroAction"],
  );
  const questionIDs = new Set(
    [...decisions, ...(current ? [current] : [])].map((entry) => entry.inReplyToEntryId),
  );
  const pendingQuestion = earlier.findLast((entry) => entry.kind === "question");
  const requirement = earlier.findLast((entry) => entry.payload["requirement"]);
  const epic = earlier.findLast((entry) => entry.payload["epicProposal"]);
  const recentBroadcasts = earlier
    .filter((entry) => entry.payload["workerBroadcast"] !== undefined)
    .slice(-4);
  const core = new Set([
    ...decisions.map((entry) => entry.id),
    ...earlier.filter((entry) => questionIDs.has(entry.id)).map((entry) => entry.id),
    ...recentBroadcasts.map((entry) => entry.id),
    ...[pendingQuestion, requirement, epic].flatMap((entry) => (entry ? [entry.id] : [])),
  ]);
  const selected = earlier.filter((entry) => core.has(entry.id));
  const includedIds = new Set(selected.map((entry) => entry.id));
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
  const serialize = () => JSON.stringify(data);
  if (Buffer.byteLength(serialize()) > projectContextByteLimit)
    throw new ProjectContextLimitError();
  // Background assistant prose is expendable. Decisions and their question meanings are not.
  for (const entry of earlier
    .filter((entry) => !core.has(entry.id))
    .slice(-8)
    .reverse()) {
    data.conversation.push(content(entry));
    data.omittedBackgroundEntries--;
    if (Buffer.byteLength(serialize()) > projectContextByteLimit) {
      data.conversation.pop();
      data.omittedBackgroundEntries++;
    } else {
      includedIds.add(entry.id);
    }
  }
  data.conversation.sort((a, b) => a.ordinal - b.ordinal);
  const omittedBackground = earlier.filter((entry) => !includedIds.has(entry.id));
  return {
    envelope: data as Record<string, unknown>,
    json: serialize(),
    omittedBackground,
  };
}

export const projectModelContext = (input: {
  prompt: string;
  history: ConversationEntry[];
  inputEntryId?: string;
}) => buildProjectModelContext(input).json;

const DEFAULT_MAX_SUMMARY_BYTES = 4 * 1024;
const PRIORITY_EXCERPT_CHARS = 480;
const BACKGROUND_EXCERPT_CHARS = 220;

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > maxBytes) end -= 16;
  return text.slice(0, Math.max(0, end)).trim();
}

function isPriorityBackgroundEntry(entry: ConversationEntry): boolean {
  return (
    entry.kind === "question" ||
    entry.kind === "answer" ||
    entry.kind === "requirement" ||
    entry.actor === "user" ||
    Boolean(entry.requirementRevisionId) ||
    entry.payload["question"] !== undefined ||
    entry.payload["requirement"] !== undefined ||
    entry.payload["epicProposal"] !== undefined ||
    entry.payload["kabiroAction"] !== undefined ||
    entry.payload["workerBroadcast"] !== undefined
  );
}

function formatBackgroundBullet(entry: ConversationEntry, maxChars: number): string | undefined {
  const normalized = entry.body.replace(/\s+/g, " ").trim();
  const citations = entry.citations.length
    ? ` (${entry.citations.map((c) => `${c.source}:${c.label}`).join(", ")})`
    : "";
  if (!normalized && !citations) return undefined;
  const excerpt =
    normalized.length > maxChars ? `${normalized.slice(0, maxChars - 1).trimEnd()}…` : normalized;
  return `- #${entry.ordinal} [${entry.kind}]${citations}${excerpt ? `: ${excerpt}` : ""}`;
}

function selectBackgroundCandidates(
  omitted: readonly ConversationEntry[],
): Array<{ entry: ConversationEntry; maxChars: number }> {
  const priority = omitted.filter(isPriorityBackgroundEntry);
  const background = omitted.filter((entry) => !isPriorityBackgroundEntry(entry));
  return [
    ...[...priority].reverse().map((entry) => ({ entry, maxChars: PRIORITY_EXCERPT_CHARS })),
    ...[...background].reverse().map((entry) => ({ entry, maxChars: BACKGROUND_EXCERPT_CHARS })),
  ];
}

function fitBulletToBudget(line: string, availableBytes: number): string | undefined {
  if (Buffer.byteLength(line) <= availableBytes) return line;
  if (availableBytes < 64) return undefined;
  return truncateUtf8(line, availableBytes) || undefined;
}

/**
 * Deterministically trims omitted background entries to a strict UTF-8 byte
 * budget, prioritizing decisions, questions, and proposals before recent
 * background prose, and returning the retained notes in chronological order.
 */
export function compressOmittedBackground(input: {
  omitted: readonly ConversationEntry[];
  maxBytes?: number;
}): string | undefined {
  if (!input.omitted.length) return undefined;
  const maxBytes = Math.min(input.maxBytes ?? DEFAULT_MAX_SUMMARY_BYTES, DEFAULT_MAX_SUMMARY_BYTES);
  if (maxBytes < 256) return undefined;

  const selected: Array<{ ordinal: number; line: string }> = [];
  let usedBytes = 0;
  for (const { entry, maxChars } of selectBackgroundCandidates(input.omitted)) {
    const line = formatBackgroundBullet(entry, maxChars);
    if (!line) continue;
    const sep = selected.length > 0 ? 1 : 0;
    const fitted = fitBulletToBudget(line, maxBytes - usedBytes - sep);
    if (fitted) {
      selected.push({ ordinal: entry.ordinal, line: fitted });
      usedBytes += sep + Buffer.byteLength(fitted);
    }
    if (maxBytes - usedBytes < 64) break;
  }

  if (!selected.length) return undefined;
  selected.sort((a, b) => a.ordinal - b.ordinal);
  return truncateUtf8(selected.map((item) => item.line).join("\n"), maxBytes) || undefined;
}
