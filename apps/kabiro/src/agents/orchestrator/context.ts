import type { ConversationEntry } from "../conversations/api";
import type { ModelPrompt } from "../models/execution-policy";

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
  const baseJson = JSON.stringify(data);
  let bytes = Buffer.byteLength(baseJson);
  if (bytes > projectContextByteLimit) throw new ProjectContextLimitError();
  let added = false;
  for (const entry of earlier
    .filter((e) => !core.has(e.id))
    .slice(-8)
    .reverse()) {
    const item = projectEntry(entry);
    const omittedDelta =
      String(data.omittedBackgroundEntries - 1).length -
      String(data.omittedBackgroundEntries).length;
    const nextBytes =
      bytes +
      (data.conversation.length > 0 ? 1 : 0) +
      Buffer.byteLength(JSON.stringify(item)) +
      omittedDelta;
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

export function summarizeOmittedBackground(
  omitted: readonly ConversationEntry[],
  maxBytes = 4 * 1024,
): string | undefined {
  const limit = Math.min(maxBytes, 4 * 1024);
  if (!omitted.length || limit < 256) return undefined;
  const isPriority = (e: ConversationEntry) =>
    e.kind !== "agent-message" || e.actor === "user" || Boolean(e.requirementRevisionId);
  const ordered = [
    ...omitted.filter(isPriority).reverse(),
    ...omitted.filter((e) => !isPriority(e)).reverse(),
  ];
  const kept: Array<{ ordinal: number; line: string }> = [];
  let used = 0;
  for (const e of ordered) {
    const body = e.body
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, isPriority(e) ? 480 : 220);
    if (!body) continue;
    const avail = limit - used - (kept.length ? 1 : 0);
    if (avail < 64) break;
    let raw = `- #${e.ordinal} [${e.kind}]: ${body}`;
    if (Buffer.byteLength(raw) > avail) {
      let end = Math.min(raw.length, avail);
      while (end > 0 && Buffer.byteLength(raw.slice(0, end)) > avail) end -= 16;
      raw = raw.slice(0, Math.max(0, end)).trim();
    }
    if (!raw) continue;
    kept.push({ ordinal: e.ordinal, line: raw });
    used += (kept.length > 1 ? 1 : 0) + Buffer.byteLength(raw);
  }
  return kept.length
    ? kept
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((s) => s.line)
        .join("\n")
    : undefined;
}

const COMPACTABLE_TOOLS = new Set([
  "readCode",
  "readProject",
  "read_project",
  "searchProject",
  "search_project",
  "findCode",
  "attachment_list",
]);

export function compactPromptToolResults(
  prompt: ModelPrompt,
  initialBytes: number,
  maxBytes: number,
): ModelPrompt {
  const calls = new Map<string, unknown>();
  let latestCalls = new Set<string>();
  for (const msg of prompt) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const stepCalls = msg.content.filter(
      (p) => p && typeof p === "object" && p.type === "tool-call",
    );
    if (!stepCalls.length) continue;
    latestCalls = new Set(stepCalls.map((p) => p.id));
    for (const p of stepCalls) calls.set(p.id, p.input);
  }
  let bytes = initialBytes;
  const projected = [...prompt];
  for (let m = 0; m < projected.length && bytes > maxBytes; m++) {
    const msg = projected[m];
    if (msg?.role !== "tool" || !Array.isArray(msg.content)) continue;
    let content: typeof msg.content | undefined;
    for (let p = 0; p < msg.content.length && bytes > maxBytes; p++) {
      const part = msg.content[p];
      if (
        part?.type !== "tool-result" ||
        latestCalls.has(part.id) ||
        part.result.type !== "json" ||
        !COMPACTABLE_TOOLS.has(part.name) ||
        !part.result.value ||
        typeof part.result.value !== "object"
      )
        continue;
      const stub = {
        sourceTextOmittedFromPrompt: true as const,
        note: `[Earlier ${part.name} output omitted from prompt; call ${part.name} again to re-inspect.]`,
        reread: { tool: part.name, arguments: calls.get(part.id) },
      };
      const saved =
        Buffer.byteLength(JSON.stringify(part.result.value)) -
        Buffer.byteLength(JSON.stringify(stub));
      if (saved <= 0) continue;
      content ??= [...msg.content];
      content[p] = { ...part, result: { type: "json", value: stub } };
      bytes -= saved;
    }
    if (content) projected[m] = { ...msg, content };
  }
  return projected;
}
