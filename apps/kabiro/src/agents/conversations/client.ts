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

const STREAM_EVENT_TYPES = new Set([
  "admitted",
  "heartbeat",
  "progress",
  "answer",
  "answer-delta",
  "complete",
  "error",
]);
const parseConversationStreamEvent = (
  value: unknown,
): { success: true; data: ConversationStreamEvent } | { success: false } => {
  const type =
    value && typeof value === "object" ? (value as Record<string, unknown>)["type"] : null;
  return typeof type === "string" && STREAM_EVENT_TYPES.has(type)
    ? { success: true, data: value as ConversationStreamEvent }
    : { success: false };
};

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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
  const { idleTimeoutMs } = options;
  const [detach, idle] = [new AbortController(), new AbortController()];
  const signal = AbortSignal.any([
    detach.signal,
    idle.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (signal.aborted || !idleTimeoutMs || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0)
      return;
    idleTimer = setTimeout(
      () => idle.abort(new Error(options.idleTimeoutMessage ?? "The event stream timed out.")),
      idleTimeoutMs,
    );
  };
  let reader: ReadableStreamDefaultReader<T> | undefined;
  const cancel = () => void reader?.cancel(signal.reason).catch(() => {});
  try {
    resetIdleTimer();
    const opened = options.open(signal);
    const stream = await raceWithAbort(opened, signal).catch((cause) => {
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
      const chunk = await raceWithAbort(reader.read(), signal);
      signal.throwIfAborted();
      if (chunk.done) throw new Error(options.disconnectMessage);
      const parsed = options.parse(chunk.value);
      if (!parsed.success) return options.onInvalidFrame();
      resetIdleTimer();
      const next = options.onEvent(parsed.data);
      if (next?.stop) return next.result;
    }
  } finally {
    clearTimeout(idleTimer);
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
  const baseDelayMs = Math.max(0, options.reconnectDelayMs ?? 500);
  const maxDelayMs = Math.max(baseDelayMs, options.maxReconnectDelayMs ?? 10_000);
  const random = options.random ?? Math.random;
  const jitterFloor = options.jitterFloor ?? 0.75;
  void (async () => {
    let attempt = 0;
    while (!signal.aborted) {
      const { terminal, receivedValidFrame } = await connect(signal);
      if (terminal || signal.aborted) break;
      if (receivedValidFrame) attempt = 0;
      const delayMs =
        baseDelayMs <= 0
          ? 0
          : Math.round(
              Math.min(baseDelayMs * 2 ** Math.min(attempt, 30), maxDelayMs) *
                (jitterFloor + Math.min(1, Math.max(0, random())) * (1 - jitterFloor)),
            );
      attempt++;
      await waitAbortable(signal, delayMs, { wakeOnOnline: true });
    }
  })();
  return close;
}

function createConversationEventHandler<R>(handlers: {
  onFrame?: () => void;
  onEvent?: (event: ConversationStreamEvent) => void;
  onProgress?: (turnId: string, progress: ProjectAgentProgress) => void;
  onAnswer?: (turnId: string, text: string) => void;
  onComplete: (conversation: ConversationView) => { stop: true; result: R };
  onError: (message: string) => { stop: true; result: R } | never;
}): (event: ConversationStreamEvent) => { stop: true; result: R } | undefined {
  const answersByTurn = new Map<string, string>();
  return (event) => {
    handlers.onFrame?.();
    if (event.type === "heartbeat") return undefined;
    if (event.type === "error") return handlers.onError(event.error);
    if (event.type === "answer" || event.type === "answer-delta") {
      const text =
        event.type === "answer"
          ? event.text
          : (answersByTurn.get(event.turnId) ?? "") + event.delta;
      answersByTurn.set(event.turnId, text);
      handlers.onAnswer?.(event.turnId, text);
      handlers.onEvent?.({ type: "answer", turnId: event.turnId, text });
      return undefined;
    }
    if (event.type === "progress") handlers.onProgress?.(event.turnId, event.progress);
    handlers.onEvent?.(event);
    return event.type === "complete" ? handlers.onComplete(event.conversation) : undefined;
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
    parse: parseConversationStreamEvent,
    onInvalidFrame() {
      throw new Error(
        "Kabiro returned an invalid response stream. Your saved message will not be sent again.",
      );
    },
    onEvent: createConversationEventHandler({
      onEvent: observe,
      onComplete: (conversation) => ({ stop: true, result: conversation }),
      onError: (message) => {
        throw new Error(message);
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
        parse: parseConversationStreamEvent,
        onInvalidFrame() {
          terminal = true;
          options.onError?.("Kabiro returned an invalid response stream.");
        },
        onEvent: createConversationEventHandler({
          onFrame: () => {
            receivedValidFrame = true;
          },
          onProgress: (turnId, progress) => options.onProgress?.(turnId, progress),
          onAnswer: (turnId, text) => options.onAnswer(turnId, text),
          onComplete: (conversation) => {
            options.onComplete(conversation);
            terminal = true;
            return { stop: true, result: undefined };
          },
          onError: (message) => {
            options.onError?.(message);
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
  entries = [...new Map(entries.map((entry) => [entry.id, entry])).values()];
  messages = [...new Map(messages.map((message) => [message.id, message])).values()];
  const questions = new Set(entries.filter((e) => e.kind === "question").map((e) => e.id));
  const answered = new Set<string>();
  let latestClarification = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry.kind === "answer" && entry.inReplyToEntryId) answered.add(entry.inReplyToEntryId);
    if (supersedesClarification({ ...entry, kind: entry.kind ?? "" }))
      latestClarification = Math.max(latestClarification, entry.ordinal);
  }
  const displayed = entries.filter(
    (e) =>
      !(e.kind === "question" && !answered.has(e.id) && latestClarification > e.ordinal) &&
      !(e.kind === "answer" && e.inReplyToEntryId && questions.has(e.inReplyToEntryId)) &&
      !(e.kind === "user-message" && e.payload?.["intent"] === "requirements-interview"),
  );
  const journalCommands = new Set(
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
      .filter((m) => !m.commandId || !journalCommands.has(m.commandId))
      .map((message, index) => ({
        kind: "change-agent" as const,
        id: `change-agent:${message.id}`,
        at: message.at < 10_000_000_000 ? message.at * 1_000 : message.at,
        order: entries.length + index + 1,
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
      messages: calls.map((item) => item.message),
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

export const activeActivity = (message: Pick<AgentMessage, "activity">, stopped = false) =>
  !stopped && ["pending", "streaming", "running"].includes(message.activity?.status ?? "");
export const activityStatus = (message: Pick<AgentMessage, "activity">, stopped = false) =>
  stopped && activeActivity(message) ? "interrupted" : message.activity?.status;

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

const ACTIVITY_CATEGORY_KEYS: Readonly<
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
  const counts = new Map<keyof typeof ACTIVITY_CATEGORY_KEYS, number>();
  for (const { activity } of messages) {
    const name = activity?.name ?? "";
    const cat: keyof typeof ACTIVITY_CATEGORY_KEYS =
      name === "read"
        ? "fileRead"
        : ["write", "edit", "apply_patch"].includes(name)
          ? "fileChange"
          : ["shell", "bash"].includes(name)
            ? "command"
            : ["grep", "glob", "search"].includes(name)
              ? "search"
              : "activity";
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  return [...counts]
    .map(([category, count]) => formatPlural(count, ACTIVITY_CATEGORY_KEYS[category]))
    .join(" · ");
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
  const index = proposal.members.findIndex(
    (m) =>
      !m.title.trim() ||
      !m.requirement.summary.trim() ||
      !m.requirement.acceptanceCriteria.some((c) => c.trim()),
  );
  const member = proposal.members[index];
  if (!member) return fallback ?? "Review the proposed work.";
  const part = !member.title.trim()
    ? "a title"
    : !member.requirement.summary.trim()
      ? "an outcome"
      : "at least one acceptance criterion";
  return `Proposed Ticket ${index + 1} needs ${part}.`;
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
