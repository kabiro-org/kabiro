import {
  type ConversationStreamEvent,
  type ConversationView,
  type EpicProposal,
  type InterviewQuestion,
  type ProjectAgentProgress,
  supersedesClarification,
} from "#domain/conversation";
import { formatPlural, type TranslationKey, t } from "../../app/i18n/client";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import type { AgentMessage } from "../agent/contracts";

const EVENT_TYPES = new Set([
  "admitted",
  "heartbeat",
  "progress",
  "answer",
  "answer-delta",
  "complete",
  "error",
]);
const parseEvent = (
  v: unknown,
): { success: true; data: ConversationStreamEvent } | { success: false } => {
  const type = v && typeof v === "object" ? (v as Record<string, unknown>)["type"] : null;
  return typeof type === "string" && EVENT_TYPES.has(type)
    ? { success: true, data: v as ConversationStreamEvent }
    : { success: false };
};

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export async function readEventStream<T, R = void>(options: {
  open: (signal: AbortSignal) => Promise<ReadableStream<T>>;
  signal?: AbortSignal | undefined;
  idleTimeoutMs?: number | undefined;
  idleTimeoutMessage?: string | undefined;
  disconnectMessage: string;
  parse: (value: unknown) => { success: true; data: T } | { success: false };
  onInvalidFrame: () => R;
  onEvent: (event: T) => { stop: true; result: R } | undefined;
}): Promise<R> {
  const [detach, idle] = [new AbortController(), new AbortController()];
  const signal = AbortSignal.any([
    detach.signal,
    idle.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(timer);
    timer = undefined;
    const ms = options.idleTimeoutMs;
    if (!signal.aborted && ms && Number.isFinite(ms) && ms > 0)
      timer = setTimeout(
        () => idle.abort(new Error(options.idleTimeoutMessage ?? "The event stream timed out.")),
        ms,
      );
  };
  let reader: ReadableStreamDefaultReader<T> | undefined;
  const cancel = () => void reader?.cancel(signal.reason).catch(() => {});
  try {
    resetIdle();
    const opened = options.open(signal);
    const stream = await raceAbort(opened, signal).catch((cause) => {
      void opened.then(
        (late) => late.cancel(cause).catch(() => {}),
        () => {},
      );
      throw cause;
    });
    reader = stream.getReader();
    signal.addEventListener("abort", cancel, { once: true });
    for (;;) {
      signal.throwIfAborted();
      const chunk = await raceAbort(reader.read(), signal);
      signal.throwIfAborted();
      if (chunk.done) throw new Error(options.disconnectMessage);
      const parsed = options.parse(chunk.value);
      if (!parsed.success) return options.onInvalidFrame();
      resetIdle();
      const next = options.onEvent(parsed.data);
      if (next?.stop) return next.result;
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    detach.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

export function observeReconnectingStream(
  options: {
    signal: AbortSignal;
    reconnectDelayMs?: number | undefined;
    maxReconnectDelayMs?: number | undefined;
    random?: (() => number) | undefined;
    jitterFloor?: number | undefined;
  },
  connect: (signal: AbortSignal) => Promise<{ terminal: boolean; receivedValidFrame: boolean }>,
): () => void {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, options.signal]);
  const close = () => lifetime.abort();
  if (signal.aborted) return close;
  const base = Math.max(0, options.reconnectDelayMs ?? 500);
  const max = Math.max(base, options.maxReconnectDelayMs ?? 10_000);
  const random = options.random ?? Math.random;
  const floor = options.jitterFloor ?? 0.75;
  void (async () => {
    for (let attempt = 0; !signal.aborted; ) {
      const { terminal, receivedValidFrame } = await connect(signal);
      if (terminal || signal.aborted) break;
      if (receivedValidFrame) attempt = 0;
      const delay =
        base <= 0
          ? 0
          : Math.round(
              Math.min(base * 2 ** Math.min(attempt, 30), max) *
                (floor + Math.min(1, Math.max(0, random())) * (1 - floor)),
            );
      attempt++;
      await waitAbortable(signal, delay, { wakeOnOnline: true });
    }
  })();
  return close;
}

function makeEventHandler<R>(h: {
  onFrame?: () => void;
  onEvent?: (e: ConversationStreamEvent) => void;
  onProgress?: (turnId: string, progress: ProjectAgentProgress) => void;
  onAnswer?: (turnId: string, text: string) => void;
  onComplete: (c: ConversationView) => { stop: true; result: R };
  onError: (msg: string) => { stop: true; result: R } | never;
}): (e: ConversationStreamEvent) => { stop: true; result: R } | undefined {
  const answers = new Map<string, string>();
  return (e) => {
    h.onFrame?.();
    if (e.type === "heartbeat") return undefined;
    if (e.type === "error") return h.onError(e.error);
    if (e.type === "answer" || e.type === "answer-delta") {
      const text = e.type === "answer" ? e.text : (answers.get(e.turnId) ?? "") + e.delta;
      answers.set(e.turnId, text);
      h.onAnswer?.(e.turnId, text);
      h.onEvent?.({ type: "answer", turnId: e.turnId, text });
      return undefined;
    }
    if (e.type === "progress") h.onProgress?.(e.turnId, e.progress);
    h.onEvent?.(e);
    return e.type === "complete" ? h.onComplete(e.conversation) : undefined;
  };
}

export const streamConversation = (
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
  options: { signal?: AbortSignal | undefined; idleTimeoutMs?: number | undefined },
  observe: (event: ConversationStreamEvent) => void,
): Promise<ConversationView> =>
  readEventStream<ConversationStreamEvent, ConversationView>({
    open,
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs ?? 45_000,
    idleTimeoutMessage:
      "The response stream timed out waiting for updates. Your saved message will not be sent again.",
    disconnectMessage:
      "The response stream disconnected. Your saved message will not be sent again.",
    parse: parseEvent,
    onInvalidFrame: () => {
      throw new Error(
        "Kabiro returned an invalid response stream. Your saved message will not be sent again.",
      );
    },
    onEvent: makeEventHandler({
      onEvent: observe,
      onComplete: (conversation) => ({ stop: true, result: conversation }),
      onError: (msg) => {
        throw new Error(msg);
      },
    }),
  });

export function observeConversationStream(
  options: {
    signal: AbortSignal;
    reconnectDelayMs?: number | undefined;
    onProgress?(turnId: string, progress: ProjectAgentProgress): void;
    onAnswer(turnId: string, text: string): void;
    onComplete(conversation: ConversationView): void;
    onError?(message: string): void;
  },
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
) {
  return observeReconnectingStream(options, async (signal) => {
    let [terminal, receivedValidFrame] = [false, false];
    try {
      await readEventStream<ConversationStreamEvent, void>({
        open,
        signal,
        disconnectMessage: "Conversation observation disconnected",
        parse: parseEvent,
        onInvalidFrame: () => {
          terminal = true;
          options.onError?.("Kabiro returned an invalid response stream.");
        },
        onEvent: makeEventHandler({
          onFrame: () => {
            receivedValidFrame = true;
          },
          onProgress: (id, p) => options.onProgress?.(id, p),
          onAnswer: (id, t) => options.onAnswer(id, t),
          onComplete: (c) => {
            options.onComplete(c);
            terminal = true;
            return { stop: true, result: undefined };
          },
          onError: (m) => {
            options.onError?.(m);
            terminal = true;
            return { stop: true, result: undefined };
          },
        }),
      });
    } catch (cause) {
      if (!signal.aborted && cause instanceof CommandError) {
        terminal = true;
        options.onError?.(cause.message);
      }
    }
    return { terminal, receivedValidFrame };
  });
}

export type ConversationTimelineItem<TEntry, TMessage> =
  | { kind: "conversation"; id: string; at: number; order: number; entry: TEntry }
  | { kind: "change-agent"; id: string; at: number; order: number; message: TMessage };
export type ConversationDisplayItem<TEntry, TMessage> =
  | ConversationTimelineItem<TEntry, TMessage>
  | { kind: "activity-group"; id: string; at: number; order: number; messages: TMessage[] };

export function conversationTimeline<
  TEntry extends {
    id: string;
    ordinal: number;
    createdAt: string;
    kind?: string;
    payload?: Record<string, unknown>;
    inReplyToEntryId?: string | null | undefined;
  },
  TMessage extends { id: string; at: number; commandId?: string | undefined },
>(entries: TEntry[], messages: TMessage[]): ConversationTimelineItem<TEntry, TMessage>[] {
  entries = [...new Map(entries.map((e) => [e.id, e])).values()];
  messages = [...new Map(messages.map((m) => [m.id, m])).values()];
  const questions = new Set(entries.filter((e) => e.kind === "question").map((e) => e.id));
  const answered = new Set<string>();
  let latestClarification = Number.NEGATIVE_INFINITY;
  for (const e of entries) {
    if (e.kind === "answer" && e.inReplyToEntryId) answered.add(e.inReplyToEntryId);
    if (supersedesClarification({ ...e, kind: e.kind ?? "" }))
      latestClarification = Math.max(latestClarification, e.ordinal);
  }
  const displayed = entries.filter(
    (e) =>
      !(e.kind === "question" && !answered.has(e.id) && latestClarification > e.ordinal) &&
      !(e.kind === "answer" && e.inReplyToEntryId && questions.has(e.inReplyToEntryId)) &&
      !(e.kind === "user-message" && e.payload?.["intent"] === "requirements-interview"),
  );
  const journalCmds = new Set(
    displayed.flatMap((e) =>
      e.kind === "user-message" && typeof e.payload?.["commandId"] === "string"
        ? [e.payload["commandId"]]
        : [],
    ),
  );
  return [
    ...displayed.map((entry) => ({
      kind: "conversation" as const,
      id: entry.id,
      at: Number.isNaN(Date.parse(entry.createdAt)) ? 0 : Date.parse(entry.createdAt),
      order: entry.ordinal,
      entry,
    })),
    ...messages
      .filter((m) => !m.commandId || !journalCmds.has(m.commandId))
      .map((message, idx) => ({
        kind: "change-agent" as const,
        id: `change-agent:${message.id}`,
        at: message.at < 10_000_000_000 ? message.at * 1_000 : message.at,
        order: entries.length + idx + 1,
        message,
      })),
  ].sort((l, r) => l.at - r.at || l.order - r.order);
}

export function groupConversationActivities<
  TEntry,
  TMessage extends Pick<AgentMessage, "activity">,
>(
  timeline: ConversationTimelineItem<TEntry, TMessage>[],
): ConversationDisplayItem<TEntry, TMessage>[] {
  const result: ConversationDisplayItem<TEntry, TMessage>[] = [];
  let calls: Extract<ConversationTimelineItem<TEntry, TMessage>, { kind: "change-agent" }>[] = [];
  const flush = () => {
    const first = calls[0];
    if (!first) return;
    result.push({
      kind: "activity-group",
      id: `activity-group:${first.id}`,
      at: first.at,
      order: first.order,
      messages: calls.map((c) => c.message),
    });
    calls = [];
  };
  for (const item of timeline) {
    if (item.kind === "change-agent" && item.message.activity) calls.push(item);
    else {
      flush();
      result.push(item);
    }
  }
  flush();
  return result;
}

export const activeActivity = (m: Pick<AgentMessage, "activity">, stopped = false) =>
  !stopped && ["pending", "streaming", "running"].includes(m.activity?.status ?? "");
export const activityStatus = (m: Pick<AgentMessage, "activity">, stopped = false) =>
  stopped && activeActivity(m) ? "interrupted" : m.activity?.status;

export function activityGroupState(messages: Pick<AgentMessage, "activity">[], stopped = false) {
  const active = messages.filter((m) => activeActivity(m, stopped)).length;
  const interrupted = messages.filter((m) => activityStatus(m, stopped) === "interrupted").length;
  const failed = messages.filter((m) => m.activity?.status === "error").length;
  return (
    [
      active ? t("common.chatActivityGroupActive", { count: active }) : "",
      interrupted ? t("common.chatActivityGroupInterrupted", { count: interrupted }) : "",
      failed ? t("common.chatActivityGroupFailed", { count: failed }) : "",
    ]
      .filter(Boolean)
      .join(" · ") || t("common.chatActivityGroupCompleted")
  );
}

const CAT_KEYS: Readonly<
  Record<
    "fileRead" | "fileChange" | "command" | "search" | "activity",
    { one: TranslationKey; other: TranslationKey }
  >
> = {
  fileRead: { one: "common.chatActivityFileReadOne", other: "common.chatActivityFileReadOther" },
  fileChange: {
    one: "common.chatActivityFileChangeOne",
    other: "common.chatActivityFileChangeOther",
  },
  command: { one: "common.chatActivityCommandOne", other: "common.chatActivityCommandOther" },
  search: { one: "common.chatActivitySearchOne", other: "common.chatActivitySearchOther" },
  activity: { one: "common.chatActivityOtherOne", other: "common.chatActivityOtherOther" },
};

export function activityGroupSummary(messages: Pick<AgentMessage, "activity">[]) {
  const counts = new Map<keyof typeof CAT_KEYS, number>();
  for (const { activity } of messages) {
    const n = activity?.name ?? "";
    const cat: keyof typeof CAT_KEYS =
      n === "read"
        ? "fileRead"
        : ["write", "edit", "apply_patch"].includes(n)
          ? "fileChange"
          : ["shell", "bash"].includes(n)
            ? "command"
            : ["grep", "glob", "search"].includes(n)
              ? "search"
              : "activity";
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  return [...counts].map(([c, n]) => formatPlural(n, CAT_KEYS[c])).join(" · ");
}

export function interviewOptions(question: InterviewQuestion) {
  if (question.type === "free-text") return { options: [], customOptionIds: [] };
  const customOptionIds = question.allowCustom
    ? question.options
        .filter((o) => ["something else", "other"].includes(o.label.trim().toLowerCase()))
        .map((o) => o.id)
    : [];
  return {
    options: question.options.filter((o) => !customOptionIds.includes(o.id)),
    customOptionIds,
  };
}

export function epicProposalProblem(proposal: EpicProposal, fallback: string | undefined) {
  if (!proposal.epic.title.trim()) return "Give the Epic a title.";
  const idx = proposal.members.findIndex(
    (m) =>
      !m.title.trim() ||
      !m.requirement.summary.trim() ||
      !m.requirement.acceptanceCriteria.some((c) => c.trim()),
  );
  const member = proposal.members[idx];
  if (!member) return fallback ?? "Review the proposed work.";
  const part = !member.title.trim()
    ? "a title"
    : !member.requirement.summary.trim()
      ? "an outcome"
      : "at least one acceptance criterion";
  return `Proposed Ticket ${idx + 1} needs ${part}.`;
}

const DESIGN_FIELDS: Record<string, string> = {
  context: "Current system",
  proposedChanges: "Proposed changes",
  decisions: "Decisions",
  assumptions: "Assumptions",
  risks: "Risks",
  validation: "Validation",
};

export function technicalDesignProblem(issue: {
  code: string;
  message: string;
  path: readonly PropertyKey[];
}) {
  if (issue.code === "custom") return issue.message;
  const field = DESIGN_FIELDS[String(issue.path[0])];
  if (!field) return "Complete the technical design before saving.";
  if (issue.code === "too_small") return `${field} cannot be empty.`;
  if (issue.code === "too_big") return `${field} is too long. Shorten it to save the design.`;
  return `Check ${field} before saving.`;
}
