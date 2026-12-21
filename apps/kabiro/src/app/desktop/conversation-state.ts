import { type Accessor, createSignal, onCleanup } from "solid-js";
import type { NonTicketConversationSpace, ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { queryKeys } from "../realtime/query-keys";

export function createConversationSelection(
  _userID: Accessor<string> | string,
  projectID: Accessor<string | undefined>,
  ticketID: Accessor<string | undefined>,
  space?: Accessor<NonTicketConversationSpace>,
) {
  const [readyKey, setReadyKey] = createSignal<string | undefined>(undefined);
  const scope = () => {
    const pid = projectID() ?? "none";
    const tid = ticketID();
    if (tid) return `${pid}:${tid}`;
    const s = space?.() ?? "project";
    return `${pid}:${s === "project" ? "none" : `space:${s}`}`;
  };
  const key = () => `assistant:${scope()}:original`;
  return {
    scope,
    key,
    selected: (): string | undefined => undefined,
    isReady: () => readyKey() === key(),
    setReadyKey,
    setSelections: (
      _next: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>),
    ) => {},
  };
}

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
  onEntry(entry: ConversationView["entries"][number]): void;
  onReady?: () => void;
}) {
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
  let disposed = false;

  const setCached = (key: string, value: ConversationView | null) =>
    setViews((prev) => {
      if (prev[key] === value) return prev;
      const entries = Object.entries(prev).filter(([k]) => k !== key);
      if (entries.length >= 8) entries.splice(0, entries.length - 7);
      entries.push([key, value]);
      return Object.fromEntries(entries);
    });

  const current = (): ConversationView | undefined => {
    if (disposed) return undefined;
    const v = views()[queryKeys.conversation(input.selection.key())];
    const expectedTicket = input.ticketID();
    return v &&
      v.projectId === input.projectID() &&
      (v.ticketId ?? undefined) === expectedTicket &&
      (v.space ?? "project") === (expectedTicket ? "project" : (input.space?.() ?? "project")) &&
      (!input.selection.selected() || (v.contextId ?? "original") === input.selection.selected())
      ? v
      : undefined;
  };
  const replace = (value: ConversationView | undefined) =>
    !disposed &&
    setCached(
      value ? conversationKeyFor(value) : queryKeys.conversation(input.selection.key()),
      value ?? null,
    );
  const isSettled = (turnId: string) => {
    const turn = current()?.turn;
    return turn?.id === turnId && !isActiveTurnState(turn.state);
  };
  const deleteIfTurn = <T extends { turnId: string }>(
    setter: (fn: (prev: Record<string, T>) => Record<string, T>) => void,
    scope: string,
    turnId: string | undefined,
  ) =>
    setter((prev) => {
      if (prev[scope]?.turnId !== turnId) return prev;
      const { [scope]: _, ...rest } = prev;
      return rest;
    });
  const updateProvisional = (
    scope: string,
    fn: (existing: readonly ProvisionalUserMessage[]) => readonly ProvisionalUserMessage[] | null,
  ) =>
    !disposed &&
    setProvisionalUsers((prev) => {
      const next = fn(prev[scope] ?? []);
      if (next === null) return prev;
      const { [scope]: _, ...rest } = prev;
      return next.length ? { ...rest, [scope]: next } : rest;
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

  const clearSettled = (settled: string) => {
    for (const [s, p] of pendingAnswers) if (p.turnId === settled) pendingAnswers.delete(s);
    setProgressByScope((prev) => {
      const kept = Object.entries(prev).filter(([, item]) => item.turnId !== settled);
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
    for (const [c, id] of streams) if (id?.() === settled) c.abort();
  };
  const pruneUsers = (entries: ConversationView["entries"]) => {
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
      if (value?.turn && !isActiveTurnState(value.turn.state)) clearSettled(value.turn.id);
      if (value?.entries.length) pruneUsers(value.entries);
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
    provisional() {
      const answer = disposed ? undefined : answers()[input.selection.key()];
      return answer?.text && !isSettled(answer.turnId) ? answer : undefined;
    },
    publishProvisional(scope: string, turnId: string, text: string) {
      if (disposed) return;
      if (typeof requestAnimationFrame !== "function")
        return void setAnswers((prev) => ({ ...prev, [scope]: { turnId, text } }));
      pendingAnswers.set(scope, { turnId, text });
      rafId ??= requestAnimationFrame(() => {
        rafId = undefined;
        if (disposed || !pendingAnswers.size) return void pendingAnswers.clear();
        const batch = Object.fromEntries(pendingAnswers);
        pendingAnswers.clear();
        setAnswers((prev) => ({ ...prev, ...batch }));
      });
    },
    clearProvisional(scope: string, turnId: string | undefined) {
      if (disposed) return;
      if (pendingAnswers.get(scope)?.turnId === turnId) pendingAnswers.delete(scope);
      deleteIfTurn(setAnswers, scope, turnId);
      deleteIfTurn(setProgressByScope, scope, turnId);
    },
    liveProgress(): ProjectAgentProgress | undefined {
      const entry = disposed ? undefined : progressByScope()[input.selection.key()];
      return entry && !isSettled(entry.turnId) ? entry.progress : undefined;
    },
    publishProgress: (scope: string, turnId: string, progress: ProjectAgentProgress) =>
      !disposed && setProgressByScope((prev) => ({ ...prev, [scope]: { turnId, progress } })),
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
      updateProvisional(scope, (cur) => {
        const idx = cur.findIndex((i) => i.commandId === msg.commandId);
        return idx >= 0
          ? cur.map((i, n) => (n === idx ? msg : i))
          : [...cur.filter((i) => i.state !== "failed"), msg];
      }),
    markProvisionalUserMessageFailed: (scope: string, commandId: string) =>
      updateProvisional(scope, (cur) =>
        cur.some((i) => i.commandId === commandId)
          ? cur.map((i) => (i.commandId === commandId ? { ...i, state: "failed" as const } : i))
          : null,
      ),
    clearProvisionalUserMessage: (scope: string, commandId: string) =>
      updateProvisional(scope, (cur) =>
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
