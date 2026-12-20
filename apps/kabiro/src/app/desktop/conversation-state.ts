import { type Accessor, createSignal, onCleanup } from "solid-js";
import type { NonTicketConversationSpace, ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import { isActiveTurnState } from "../../planning/tickets/client";
import { queryKeys } from "../realtime/query-keys";
import { createLiveQueryCache, type LiveQueryCache, useLiveQueryCache } from "../realtime/reads";

type ProvisionalUserMessage = {
  readonly commandId: string;
  readonly text: string;
  readonly createdAt: string;
  readonly state: "sending" | "failed";
};

const conversationKeyFor = (v: ConversationView): string => {
  const space: NonTicketConversationSpace = v.ticketId ? "project" : (v.space ?? "project");
  const scope = v.ticketId
    ? `${v.projectId}:${v.ticketId}`
    : `${v.projectId}:${space === "project" ? "none" : `space:${space}`}`;
  return queryKeys.conversation(`assistant:${scope}:${v.contextId ?? "original"}`);
};

const persistedCommandIds = (entries: ConversationView["entries"]) =>
  new Set(
    entries.flatMap((e) =>
      e.kind === "user-message" && typeof e.payload["commandId"] === "string"
        ? [e.payload["commandId"]]
        : [],
    ),
  );

export function createConversationState(input: {
  projectID: Accessor<string | undefined>;
  ticketID: Accessor<string | undefined>;
  space?: Accessor<NonTicketConversationSpace>;
  selection: Pick<
    ReturnType<typeof createConversationSelection>,
    "selected" | "scope" | "key" | "setSelections" | "setReadyKey"
  >;
  cache?: LiveQueryCache | undefined;
  onEntry(entry: ConversationView["entries"][number]): void;
  onReady?: () => void;
}) {
  const cache = input.cache ?? useLiveQueryCache() ?? createLiveQueryCache();
  const [views, setViews] = createSignal<Record<string, ConversationView | null>>({});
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

  const matchesActiveScope = (v: ConversationView): boolean => {
    const expectedTicket = input.ticketID();
    return (
      v.projectId === input.projectID() &&
      (v.ticketId ?? undefined) === expectedTicket &&
      (v.space ?? "project") === (expectedTicket ? "project" : (input.space?.() ?? "project")) &&
      (!input.selection.selected() || (v.contextId ?? "original") === input.selection.selected())
    );
  };
  const setCached = (key: string, value: ConversationView | null) => {
    cache.set(key, value);
    setViews((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
  };
  const current = (): ConversationView | undefined => {
    if (disposed) return undefined;
    const key = queryKeys.conversation(input.selection.key());
    const stored = views()[key];
    const resolved =
      stored !== undefined
        ? stored
        : (cache.get(key)?.value as ConversationView | null | undefined);
    return resolved && matchesActiveScope(resolved) ? resolved : undefined;
  };
  const replace = (value: ConversationView | undefined) => {
    if (disposed) return;
    generation++;
    setCached(
      value ? conversationKeyFor(value) : queryKeys.conversation(input.selection.key()),
      value ?? null,
    );
  };
  const isSettled = (turnId: string) => {
    const turn = current()?.turn;
    return turn?.id === turnId && !isActiveTurnState(turn.state);
  };
  const deleteScopeIfTurn = <T extends { turnId: string }>(
    setter: (fn: (prev: Record<string, T>) => Record<string, T>) => void,
    scope: string,
    turnId: string | undefined,
  ) =>
    setter((prev) => {
      if (prev[scope]?.turnId !== turnId) return prev;
      const { [scope]: _, ...rest } = prev;
      return rest;
    });
  const updateProvisionalScope = (
    scope: string,
    fn: (existing: readonly ProvisionalUserMessage[]) => readonly ProvisionalUserMessage[] | null,
  ) => {
    if (disposed) return;
    setProvisionalUsers((prev) => {
      const next = fn(prev[scope] ?? []);
      if (next === null) return prev;
      const { [scope]: _, ...rest } = prev;
      return next.length ? { ...rest, [scope]: next } : rest;
    });
  };

  onCleanup(() => {
    disposed = true;
    if (rafId !== undefined && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(rafId);
    rafId = undefined;
    pendingAnswers.clear();
    for (const c of streams.keys()) c.abort();
    streams.clear();
  });

  const clearSettledTurn = (settled: string) => {
    for (const [s, p] of pendingAnswers) if (p.turnId === settled) pendingAnswers.delete(s);
    setProgressByScope((prev) => {
      const kept = Object.entries(prev).filter(([, item]) => item.turnId !== settled);
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
    for (const [controller, turnId] of streams) if (turnId?.() === settled) controller.abort();
  };
  const prunePersistedUsers = (entries: ConversationView["entries"]) => {
    const ids = persistedCommandIds(entries);
    if (!ids.size) return;
    setProvisionalUsers((prev) => {
      let changed = false;
      const next: Record<string, readonly ProvisionalUserMessage[]> = {};
      for (const [scope, list] of Object.entries(prev)) {
        const filtered = list.filter((m) => !ids.has(m.commandId));
        if (filtered.length !== list.length) changed = true;
        if (filtered.length) next[scope] = filtered;
      }
      return changed ? next : prev;
    });
  };

  return {
    current,
    replace,
    publish(value: ConversationView | undefined) {
      if (disposed) return;
      replace(value);
      if (value?.turn && !isActiveTurnState(value.turn.state)) clearSettledTurn(value.turn.id);
      if (value?.entries.length) prunePersistedUsers(value.entries);
      if (value && !input.selection.selected())
        input.selection.setSelections((prev) => ({
          ...prev,
          [input.selection.scope()]: value.contextId ?? "original",
        }));
      const readyKey = `assistant:${input.selection.scope()}:${value?.contextId ?? input.selection.selected() ?? "original"}`;
      setCached(queryKeys.conversation(readyKey), value ?? null);
      input.selection.setReadyKey(readyKey);
      input.onReady?.();
      for (const entry of value?.entries ?? []) input.onEntry(entry);
    },
    invalidate: () => void generation++,
    beginRead: () => ++generation,
    currentRead: (token: number) => !disposed && token === generation,
    provisional() {
      const answer = disposed ? undefined : answers()[input.selection.key()];
      return answer?.text && !isSettled(answer.turnId) ? answer : undefined;
    },
    publishProvisional(scope: string, turnId: string, text: string) {
      if (disposed) return;
      if (typeof requestAnimationFrame === "function") {
        pendingAnswers.set(scope, { turnId, text });
        rafId ??= requestAnimationFrame(() => {
          rafId = undefined;
          if (disposed || !pendingAnswers.size) return void pendingAnswers.clear();
          const batch = Object.fromEntries(pendingAnswers);
          pendingAnswers.clear();
          setAnswers((prev) => ({ ...prev, ...batch }));
        });
      } else setAnswers((prev) => ({ ...prev, [scope]: { turnId, text } }));
    },
    clearProvisional(scope: string, turnId: string | undefined) {
      if (disposed) return;
      if (pendingAnswers.get(scope)?.turnId === turnId) pendingAnswers.delete(scope);
      deleteScopeIfTurn(setAnswers, scope, turnId);
      deleteScopeIfTurn(setProgressByScope, scope, turnId);
    },
    liveProgress(): ProjectAgentProgress | undefined {
      const entry = disposed ? undefined : progressByScope()[input.selection.key()];
      return entry && !isSettled(entry.turnId) ? entry.progress : undefined;
    },
    publishProgress(scope: string, turnId: string, progress: ProjectAgentProgress) {
      if (!disposed) setProgressByScope((prev) => ({ ...prev, [scope]: { turnId, progress } }));
    },
    activeStreamTurnId(): string | undefined {
      streamRevision();
      for (const turnId of streams.values()) {
        const id = turnId?.();
        if (id) return id;
      }
      return undefined;
    },
    provisionalUserMessages(): readonly ProvisionalUserMessage[] {
      const list = disposed ? undefined : provisionalUsers()[input.selection.key()];
      if (!list?.length) return [];
      const entries = current()?.entries;
      const persisted = entries?.length ? persistedCommandIds(entries) : undefined;
      return persisted?.size ? list.filter((m) => !persisted.has(m.commandId)) : list;
    },
    publishProvisionalUserMessage: (scope: string, msg: ProvisionalUserMessage) =>
      updateProvisionalScope(scope, (cur) => {
        const idx = cur.findIndex((i) => i.commandId === msg.commandId);
        return idx >= 0
          ? cur.map((i, n) => (n === idx ? msg : i))
          : [...cur.filter((i) => i.state !== "failed"), msg];
      }),
    markProvisionalUserMessageFailed: (scope: string, commandId: string) =>
      updateProvisionalScope(scope, (cur) =>
        cur.some((i) => i.commandId === commandId)
          ? cur.map((i) => (i.commandId === commandId ? { ...i, state: "failed" as const } : i))
          : null,
      ),
    clearProvisionalUserMessage: (scope: string, commandId: string) =>
      updateProvisionalScope(scope, (cur) =>
        cur.some((i) => i.commandId === commandId)
          ? cur.filter((i) => i.commandId !== commandId)
          : null,
      ),
    trackStream(controller: AbortController, turnId?: () => string | undefined) {
      if (disposed) controller.abort();
      else {
        streams.set(controller, turnId);
        setStreamRevision((v) => v + 1);
      }
      return () => {
        if (streams.delete(controller) && !disposed) setStreamRevision((v) => v + 1);
      };
    },
    isStreamingTurn(turnId: string) {
      streamRevision();
      for (const fn of streams.values()) if (fn?.() === turnId) return true;
      return false;
    },
  };
}
