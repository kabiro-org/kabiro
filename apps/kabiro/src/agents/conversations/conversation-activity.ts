import { supersedesClarification } from "#domain/conversation";
import { formatPlural, type TranslationKey, t } from "../../app/i18n/client";
import type { AgentMessage } from "../agent/contracts";

export type ConversationTimelineItem<TEntry, TMessage> =
  | { kind: "conversation"; id: string; at: number; order: number; entry: TEntry }
  | { kind: "change-agent"; id: string; at: number; order: number; message: TMessage };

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
  // Overlapping history pages may repeat identities. Keep the latest snapshot,
  // never deduplicate by text: distinct commands can intentionally say the same thing.
  entries = [...new Map(entries.map((entry) => [entry.id, entry])).values()];
  messages = [...new Map(messages.map((message) => [message.id, message])).values()];
  const questions = new Set(
    entries.filter((entry) => entry.kind === "question").map((entry) => entry.id),
  );
  const answered = new Set<string>();
  let latestClarification = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry.kind === "answer" && entry.inReplyToEntryId) answered.add(entry.inReplyToEntryId);
    if (supersedesClarification({ ...entry, kind: entry.kind ?? "" }))
      latestClarification = Math.max(latestClarification, entry.ordinal);
  }
  const displayedEntries = entries.filter(
    (entry) =>
      !(
        entry.kind === "question" &&
        !answered.has(entry.id) &&
        latestClarification > entry.ordinal
      ) &&
      !(
        entry.kind === "answer" &&
        entry.inReplyToEntryId &&
        questions.has(entry.inReplyToEntryId)
      ) &&
      !(entry.kind === "user-message" && entry.payload?.["intent"] === "requirements-interview"),
  );
  const journalCommands = new Set(
    displayedEntries.flatMap((entry) =>
      entry.kind === "user-message" && typeof entry.payload?.["commandId"] === "string"
        ? [entry.payload["commandId"]]
        : [],
    ),
  );
  messages = messages.filter(
    (message) => !message.commandId || !journalCommands.has(message.commandId),
  );
  const timeline: ConversationTimelineItem<TEntry, TMessage>[] = [
    ...displayedEntries.map((entry) => ({
      kind: "conversation" as const,
      id: entry.id,
      at: Number.isNaN(Date.parse(entry.createdAt)) ? 0 : Date.parse(entry.createdAt),
      order: entry.ordinal,
      entry,
    })),
    ...messages.map((message, index) => ({
      kind: "change-agent" as const,
      id: `change-agent:${message.id}`,
      at: message.at < 10_000_000_000 ? message.at * 1_000 : message.at,
      order: entries.length + index + 1,
      message,
    })),
  ];
  return timeline.sort((left, right) => left.at - right.at || left.order - right.order);
}

export type ConversationDisplayItem<TEntry, TMessage> =
  | ConversationTimelineItem<TEntry, TMessage>
  | {
      kind: "activity-group";
      id: string;
      at: number;
      order: number;
      messages: TMessage[];
    };

/** Group only adjacent calls. Human messages and Assistant prose remain boundaries. */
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

export function activeActivity(message: Pick<AgentMessage, "activity">, stopped = false) {
  return !stopped && ["pending", "streaming", "running"].includes(message.activity?.status ?? "");
}

export function activityStatus(message: Pick<AgentMessage, "activity">, stopped = false) {
  return stopped && activeActivity(message) ? "interrupted" : message.activity?.status;
}

export function activityGroupState(
  messages: Pick<AgentMessage, "activity">[],
  stopped = false,
): string {
  const active = messages.filter((message) => activeActivity(message, stopped)).length;
  const interrupted = messages.filter(
    (message) => activityStatus(message, stopped) === "interrupted",
  ).length;
  const failed = messages.filter((message) => message.activity?.status === "error").length;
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

type ActivitySummaryCategory = "fileRead" | "fileChange" | "command" | "search" | "activity";

const ACTIVITY_CATEGORY_KEYS: Readonly<
  Record<ActivitySummaryCategory, { one: TranslationKey; other: TranslationKey }>
> = {
  fileRead: {
    one: "common.chatActivityFileReadOne",
    other: "common.chatActivityFileReadOther",
  },
  fileChange: {
    one: "common.chatActivityFileChangeOne",
    other: "common.chatActivityFileChangeOther",
  },
  command: {
    one: "common.chatActivityCommandOne",
    other: "common.chatActivityCommandOther",
  },
  search: {
    one: "common.chatActivitySearchOne",
    other: "common.chatActivitySearchOther",
  },
  activity: {
    one: "common.chatActivityOtherOne",
    other: "common.chatActivityOtherOther",
  },
};

/** Describe observed calls, never infer that a shell command is a successful check. */
export function activityGroupSummary(messages: Pick<AgentMessage, "activity">[]): string {
  const counts = new Map<ActivitySummaryCategory, number>();
  for (const message of messages) {
    const name = message.activity?.name;
    const category: ActivitySummaryCategory =
      name === "read"
        ? "fileRead"
        : ["write", "edit", "apply_patch"].includes(name ?? "")
          ? "fileChange"
          : ["shell", "bash"].includes(name ?? "")
            ? "command"
            : ["grep", "glob", "search"].includes(name ?? "")
              ? "search"
              : "activity";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts]
    .map(([category, count]) => formatPlural(count, ACTIVITY_CATEGORY_KEYS[category]))
    .join(" · ");
}
