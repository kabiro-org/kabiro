import { type Accessor, createSignal, onCleanup } from "solid-js";
import type { NonTicketConversationSpace, ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import { isActiveTurnState } from "../../planning/tickets/client";

type ProvisionalUserMessage = {
  readonly commandId: string;
  readonly text: string;
  readonly createdAt: string;
  readonly state: "sending" | "failed";
};

type Selection = Pick<
  ReturnType<typeof createConversationSelection>,
  "selected" | "scope" | "key" | "setSelections" | "setReadyKey"
>;

const CONVERSATION_CACHE_MAX = 32;

const cacheKeyForConversation = (v: ConversationView): string => {
  const space: NonTicketConversationSpace = v.ticketId ? "project" : (v.space ?? "project");
  const scope = v.ticketId
    ? `${v.projectId}:${v.ticketId}`
    : `${v.projectId}:${space === "project" ? "none" : `space:${space}`}`;
  return `assistant:${scope}:${v.contextId ?? "original"}`;
};

const collectPersistedUserCommandIds = (
  entries: ConversationView["entries"],
): ReadonlySet<string> => {
  const persisted = new Set<string>();
  for (const e of entries) {
    const id = e.payload["commandId"];
    if (e.kind === "user-message" && typeof id === "string") persisted.add(id);
  }
  return persisted;
};

export function createConversationState(input: {
  projectID: Accessor<string | undefined>;
  ticketID: Accessor<string | undefined>;
  space?: Accessor<NonTicketConversationSpace>;
  selection: Selection;
  onEntry(entry: ConversationView["entries"][number]): void;
  onReady?: () => void;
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

  const flushPendingAnswers = () => {
    rafId = undefined;
    if (disposed || !pendingAnswers.size) return void pendingAnswers.clear();
    const batch = [...pendingAnswers.entries()];
    pendingAnswers.clear();
    setAnswers((prev) => ({ ...prev, ...Object.fromEntries(batch) }));
  };

  const matchesActiveScope = (v: ConversationView): boolean => {
    const expectedTicket = input.ticketID();
    const expectedSpace: NonTicketConversationSpace = expectedTicket
      ? "project"
      : (input.space?.() ?? "project");
    return (
      v.projectId === input.projectID() &&
      (v.ticketId ?? undefined) === expectedTicket &&
      (v.space ?? "project") === expectedSpace &&
      (!input.selection.selected() || (v.contextId ?? "original") === input.selection.selected())
    );
  };

  const writeCache = (key: string, value: ConversationView | null) =>
    setCache((prev) => {
      const next = new Map(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size >= CONVERSATION_CACHE_MAX) {
        const oldest = next.keys().next().value;
        if (oldest !== undefined) next.delete(oldest);
      }
      next.set(key, value);
      return next;
    });

  const current = () => {
    if (disposed) return undefined;
    const cached = cache().get(input.selection.key());
    if (cached !== undefined) return cached && matchesActiveScope(cached) ? cached : undefined;
    const value = stored();
    return value && matchesActiveScope(value) ? value : undefined;
  };

  const replace = (value: ConversationView | undefined) => {
    if (disposed) return;
    generation++;
    setStored(value);
    if (value) writeCache(cacheKeyForConversation(value), value);
  };

  const deleteScopeIfTurn = <T extends { turnId: string }>(
    setter: (fn: (prev: Record<string, T>) => Record<string, T>) => void,
    scope: string,
    turnId: string | undefined,
  ) =>
    setter((prev) => {
      if (prev[scope]?.turnId !== turnId) return prev;
      const { [scope]: _removed, ...rest } = prev;
      return rest;
    });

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
    for (const [scope, p] of pendingAnswers) if (p.turnId === settled) pendingAnswers.delete(scope);
    setProgressByScope((prev) => {
      const kept = Object.entries(prev).filter(([, item]) => item.turnId !== settled);
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
    for (const [controller, turnId] of streams) if (turnId?.() === settled) controller.abort();
  };

  return {
    current,
    replace,
    publish(value: ConversationView | undefined) {
      if (disposed) return;
      replace(value);
      if (value?.turn && !isActiveTurnState(value.turn.state)) clearSettledTurn(value.turn.id);
      if (value?.entries.length) {
        const ids = collectPersistedUserCommandIds(value.entries);
        if (ids.size)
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
      }
      if (value && !input.selection.selected())
        input.selection.setSelections((prev) => ({
          ...prev,
          [input.selection.scope()]: value.contextId ?? "original",
        }));
      const readyKey = `assistant:${input.selection.scope()}:${value?.contextId ?? input.selection.selected() ?? "original"}`;
      writeCache(readyKey, value ?? null);
      input.selection.setReadyKey(readyKey);
      input.onReady?.();
      for (const entry of value?.entries ?? []) input.onEntry(entry);
    },
    invalidate: () => void generation++,
    beginRead: () => ++generation,
    currentRead: (token: number) => !disposed && token === generation,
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
        if (rafId === undefined) rafId = requestAnimationFrame(flushPendingAnswers);
      } else setAnswers((prev) => ({ ...prev, [scope]: { turnId, text } }));
    },
    clearProvisional(scope: string, turnId: string | undefined) {
      if (disposed) return;
      if (pendingAnswers.get(scope)?.turnId === turnId) pendingAnswers.delete(scope);
      deleteScopeIfTurn(setAnswers, scope, turnId);
      deleteScopeIfTurn(setProgressByScope, scope, turnId);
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
      if (disposed) return [];
      const list = provisionalUsers()[input.selection.key()];
      if (!list?.length) return [];
      const entries = current()?.entries;
      if (!entries?.length) return list;
      const persisted = collectPersistedUserCommandIds(entries);
      return persisted.size ? list.filter((m) => !persisted.has(m.commandId)) : list;
    },
    publishProvisionalUserMessage(scope: string, message: ProvisionalUserMessage) {
      if (disposed) return;
      setProvisionalUsers((prev) => {
        const existing = prev[scope] ?? [];
        const idx = existing.findIndex((i) => i.commandId === message.commandId);
        return {
          ...prev,
          [scope]:
            idx >= 0
              ? existing.map((i, n) => (n === idx ? message : i))
              : [...existing.filter((i) => i.state !== "failed"), message],
        };
      });
    },
    markProvisionalUserMessageFailed(scope: string, commandId: string) {
      if (disposed) return;
      setProvisionalUsers((prev) => {
        const existing = prev[scope];
        if (!existing?.some((i) => i.commandId === commandId)) return prev;
        return {
          ...prev,
          [scope]: existing.map((i) =>
            i.commandId === commandId ? { ...i, state: "failed" as const } : i,
          ),
        };
      });
    },
    clearProvisionalUserMessage(scope: string, commandId: string) {
      if (disposed) return;
      setProvisionalUsers((prev) => {
        const existing = prev[scope];
        if (!existing?.some((i) => i.commandId === commandId)) return prev;
        const filtered = existing.filter((i) => i.commandId !== commandId);
        const { [scope]: _removed, ...rest } = prev;
        return filtered.length ? { ...rest, [scope]: filtered } : rest;
      });
    },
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
