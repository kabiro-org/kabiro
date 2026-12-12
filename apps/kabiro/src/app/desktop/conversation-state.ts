import { type Accessor, createSignal, onCleanup } from "solid-js";
import type { NonTicketConversationSpace, ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import { isActiveTurnState } from "../../planning/tickets/client";

export interface ProvisionalUserMessage {
  readonly commandId: string;
  readonly text: string;
  readonly createdAt: string;
  readonly state: "sending" | "failed";
}

interface ProvisionalUserReceiver {
  publishProvisionalUserMessage(scope: string, message: ProvisionalUserMessage): void;
  markProvisionalUserMessageFailed(scope: string, commandId: string): void;
  clearProvisionalUserMessage(scope: string, commandId: string): void;
}

const activeProvisionalReceivers = new Set<ProvisionalUserReceiver>();

export function publishProvisionalUserMessage(
  scope: string,
  message: ProvisionalUserMessage,
): void {
  for (const receiver of activeProvisionalReceivers) {
    receiver.publishProvisionalUserMessage(scope, message);
  }
}

export function markProvisionalUserMessageFailed(scope: string, commandId: string): void {
  for (const receiver of activeProvisionalReceivers) {
    receiver.markProvisionalUserMessageFailed(scope, commandId);
  }
}

export function clearProvisionalUserMessage(scope: string, commandId: string): void {
  for (const receiver of activeProvisionalReceivers) {
    receiver.clearProvisionalUserMessage(scope, commandId);
  }
}

type Selection = Pick<
  ReturnType<typeof createConversationSelection>,
  "selected" | "scope" | "key" | "setSelections" | "setReadyKey"
>;

const CONVERSATION_CACHE_MAX = 32;

function cacheKeyForConversation(value: ConversationView): string {
  const space: NonTicketConversationSpace = value.ticketId ? "project" : (value.space ?? "project");
  const scope = value.ticketId
    ? `${value.projectId}:${value.ticketId}`
    : `${value.projectId}:${space === "project" ? "none" : `space:${space}`}`;
  return `assistant:${scope}:${value.contextId ?? "original"}`;
}

export function createConversationState(input: {
  projectID: Accessor<string | undefined>;
  ticketID: Accessor<string | undefined>;
  space?: Accessor<NonTicketConversationSpace>;
  selection: Selection;
  onEntry(entry: ConversationView["entries"][number]): void;
}) {
  const [stored, setStored] = createSignal<ConversationView>();
  const [cache, setCache] = createSignal<ReadonlyMap<string, ConversationView | null>>(new Map());
  const [answers, setAnswers] = createSignal<Record<string, { turnId: string; text: string }>>({});
  const [progressByScope, setProgressByScope] = createSignal<
    Record<string, { turnId: string; progress: ProjectAgentProgress }>
  >({});
  const [provisionalUsers, setProvisionalUsers] = createSignal<
    Record<string, readonly ProvisionalUserMessage[]>
  >({});
  const [streamRevision, setStreamRevision] = createSignal(0);
  const streams = new Map<AbortController, (() => string | undefined) | undefined>();
  const pendingAnswers = new Map<string, { turnId: string; text: string }>();
  let rafId: number | undefined;
  let generation = 0;
  let disposed = false;

  function flushPendingAnswers() {
    rafId = undefined;
    if (disposed || pendingAnswers.size === 0) {
      pendingAnswers.clear();
      return;
    }
    const batch = [...pendingAnswers.entries()];
    pendingAnswers.clear();
    setAnswers((previous) => {
      const next = { ...previous };
      for (const [scope, entry] of batch) next[scope] = entry;
      return next;
    });
  }

  function pruneProvisionalUsersByCommandIds(commandIds: ReadonlySet<string>) {
    if (disposed || commandIds.size === 0) return;
    setProvisionalUsers((previous) => {
      let changed = false;
      const next: Record<string, readonly ProvisionalUserMessage[]> = {};
      for (const [scope, list] of Object.entries(previous)) {
        const filtered = list.filter((msg) => !commandIds.has(msg.commandId));
        if (filtered.length !== list.length) changed = true;
        if (filtered.length > 0) next[scope] = filtered;
      }
      return changed ? next : previous;
    });
  }

  function publishUserMessage(scope: string, message: ProvisionalUserMessage) {
    if (disposed) return;
    setProvisionalUsers((previous) => {
      const existing = previous[scope] ?? [];
      const index = existing.findIndex((item) => item.commandId === message.commandId);
      const nextList =
        index >= 0
          ? existing.map((item, i) => (i === index ? message : item))
          : [...existing.filter((item) => item.state !== "failed"), message];
      return { ...previous, [scope]: nextList };
    });
  }

  function markUserMessageFailed(scope: string, commandId: string) {
    if (disposed) return;
    setProvisionalUsers((previous) => {
      const existing = previous[scope];
      if (!existing?.some((item) => item.commandId === commandId)) return previous;
      return {
        ...previous,
        [scope]: existing.map((item) =>
          item.commandId === commandId ? { ...item, state: "failed" as const } : item,
        ),
      };
    });
  }

  function clearUserMessage(scope: string, commandId: string) {
    if (disposed) return;
    setProvisionalUsers((previous) => {
      const existing = previous[scope];
      if (!existing?.some((item) => item.commandId === commandId)) return previous;
      const filtered = existing.filter((item) => item.commandId !== commandId);
      const next = { ...previous };
      if (filtered.length > 0) next[scope] = filtered;
      else delete next[scope];
      return next;
    });
  }

  const receiver: ProvisionalUserReceiver = {
    publishProvisionalUserMessage: publishUserMessage,
    markProvisionalUserMessageFailed: markUserMessageFailed,
    clearProvisionalUserMessage: clearUserMessage,
  };
  activeProvisionalReceivers.add(receiver);

  function matchesActiveScope(value: ConversationView): boolean {
    const expectedTicket = input.ticketID();
    const expectedSpace: NonTicketConversationSpace = expectedTicket
      ? "project"
      : (input.space?.() ?? "project");
    const valueSpace: NonTicketConversationSpace = value.space ?? "project";
    return (
      value.projectId === input.projectID() &&
      (value.ticketId ?? undefined) === expectedTicket &&
      valueSpace === expectedSpace &&
      (!input.selection.selected() ||
        (value.contextId ?? "original") === input.selection.selected())
    );
  }

  function writeCache(key: string, value: ConversationView | null) {
    setCache((previous) => {
      const next = new Map(previous);
      if (next.has(key)) next.delete(key);
      else if (next.size >= CONVERSATION_CACHE_MAX) {
        const oldest = next.keys().next().value;
        if (oldest !== undefined) next.delete(oldest);
      }
      next.set(key, value);
      return next;
    });
  }

  const current = () => {
    if (disposed) return undefined;
    const cached = cache().get(input.selection.key());
    if (cached !== undefined) {
      return cached && matchesActiveScope(cached) ? cached : undefined;
    }
    const value = stored();
    if (!value) return undefined;
    return matchesActiveScope(value) ? value : undefined;
  };
  function collectPersistedUserCommandIds(
    entries: ConversationView["entries"],
  ): ReadonlySet<string> {
    const persisted = new Set<string>();
    for (const entry of entries) {
      const commandId = entry.payload["commandId"];
      if (entry.kind === "user-message" && typeof commandId === "string") {
        persisted.add(commandId);
      }
    }
    return persisted;
  }

  function clearSettledTurnState(settledTurnId: string) {
    for (const [scope, pending] of pendingAnswers) {
      if (pending.turnId === settledTurnId) pendingAnswers.delete(scope);
    }
    setProgressByScope((previous) => {
      let changed = false;
      const next: Record<string, { turnId: string; progress: ProjectAgentProgress }> = {};
      for (const [scope, item] of Object.entries(previous)) {
        if (item.turnId === settledTurnId) changed = true;
        else next[scope] = item;
      }
      return changed ? next : previous;
    });
    for (const [controller, streamTurnId] of streams) {
      if (streamTurnId?.() === settledTurnId) controller.abort();
    }
  }

  function replace(value: ConversationView | undefined) {
    if (disposed) return;
    generation++;
    setStored(value);
    if (value) writeCache(cacheKeyForConversation(value), value);
  }
  function publish(value: ConversationView | undefined) {
    if (disposed) return;
    replace(value);
    if (value?.turn && !isActiveTurnState(value.turn.state)) {
      clearSettledTurnState(value.turn.id);
    }
    if (value?.entries.length) {
      pruneProvisionalUsersByCommandIds(collectPersistedUserCommandIds(value.entries));
    }
    if (value && !input.selection.selected())
      input.selection.setSelections((previous) => ({
        ...previous,
        [input.selection.scope()]: value.contextId ?? "original",
      }));
    const readyKey = `assistant:${input.selection.scope()}:${value?.contextId ?? input.selection.selected() ?? "original"}`;
    writeCache(readyKey, value ?? null);
    input.selection.setReadyKey(readyKey);
    for (const entry of value?.entries ?? []) input.onEntry(entry);
  }
  onCleanup(() => {
    disposed = true;
    activeProvisionalReceivers.delete(receiver);
    if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    pendingAnswers.clear();
    for (const controller of streams.keys()) controller.abort();
    streams.clear();
  });
  return {
    current,
    replace,
    publish,
    invalidate() {
      generation++;
    },
    beginRead() {
      return ++generation;
    },
    currentRead(token: number) {
      return !disposed && token === generation;
    },
    provisional() {
      if (disposed) return undefined;
      const answer = answers()[input.selection.key()];
      if (!answer?.text) return undefined;
      const turn = current()?.turn;
      return turn?.id === answer.turnId && !isActiveTurnState(turn.state) ? undefined : answer;
    },
    publishProvisional(scope: string, turnId: string, text: string) {
      if (disposed) return;
      if (typeof requestAnimationFrame === "function") {
        pendingAnswers.set(scope, { turnId, text });
        if (rafId === undefined) {
          rafId = requestAnimationFrame(flushPendingAnswers);
        }
      } else {
        setAnswers((previous) => ({ ...previous, [scope]: { turnId, text } }));
      }
    },
    clearProvisional(scope: string, turnId: string | undefined) {
      if (disposed) return;
      if (pendingAnswers.get(scope)?.turnId === turnId) {
        pendingAnswers.delete(scope);
      }
      setAnswers((previous) => {
        if (previous[scope]?.turnId !== turnId) return previous;
        const next = { ...previous };
        delete next[scope];
        return next;
      });
      setProgressByScope((previous) => {
        if (previous[scope]?.turnId !== turnId) return previous;
        const next = { ...previous };
        delete next[scope];
        return next;
      });
    },
    liveProgress(): ProjectAgentProgress | undefined {
      if (disposed) return undefined;
      const entry = progressByScope()[input.selection.key()];
      if (!entry) return undefined;
      const turn = current()?.turn;
      return turn?.id === entry.turnId && !isActiveTurnState(turn.state)
        ? undefined
        : entry.progress;
    },
    publishProgress(scope: string, turnId: string, progress: ProjectAgentProgress) {
      if (disposed) return;
      setProgressByScope((previous) => ({ ...previous, [scope]: { turnId, progress } }));
    },
    activeStreamTurnId(): string | undefined {
      streamRevision();
      for (const streamTurnId of streams.values()) {
        const id = streamTurnId?.();
        if (id) return id;
      }
      return undefined;
    },
    provisionalUserMessages(): readonly ProvisionalUserMessage[] {
      if (disposed) return [];
      const list = provisionalUsers()[input.selection.key()];
      if (!list?.length) return [];
      const entries = current()?.entries;
      if (!entries?.length) return list;
      const persisted = new Set<string>();
      for (const entry of entries) {
        const commandId = entry.payload["commandId"];
        if (entry.kind === "user-message" && typeof commandId === "string") {
          persisted.add(commandId);
        }
      }
      return persisted.size > 0 ? list.filter((msg) => !persisted.has(msg.commandId)) : list;
    },
    publishProvisionalUserMessage: publishUserMessage,
    markProvisionalUserMessageFailed: markUserMessageFailed,
    clearProvisionalUserMessage: clearUserMessage,
    trackStream(controller: AbortController, turnId?: () => string | undefined) {
      if (disposed) controller.abort();
      else {
        streams.set(controller, turnId);
        setStreamRevision((version) => version + 1);
      }
      return () => {
        if (streams.delete(controller) && !disposed) setStreamRevision((version) => version + 1);
      };
    },
    isStreamingTurn(turnId: string) {
      streamRevision();
      for (const streamTurnId of streams.values()) {
        if (streamTurnId?.() === turnId) return true;
      }
      return false;
    },
  };
}
