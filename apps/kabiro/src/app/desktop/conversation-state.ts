import { type Accessor, createSignal, onCleanup } from "solid-js";
import type { NonTicketConversationSpace, ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";

export const conversationScopeKey = (
  projectID: string | undefined,
  ticketID: string | undefined,
  space: NonTicketConversationSpace = "project",
) =>
  `assistant:${projectID ?? "none"}:${ticketID ?? (space === "project" ? "none" : `space:${space}`)}:original`;

export type ProvisionalUserMessage = {
  readonly commandId: string;
  readonly text: string;
  readonly createdAt: string;
  readonly state: "sending" | "failed";
};

type LiveTurnEntry = {
  readonly turnId: string;
  readonly text?: string | undefined;
  readonly progress?: ProjectAgentProgress | undefined;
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
  scopeKey: Accessor<string>;
  current: Accessor<ConversationView | undefined>;
  setCurrent: (value: ConversationView | undefined) => void;
  onEntry(entry: ConversationView["entries"][number]): void;
}) {
  const [liveByScope, setLiveByScope] = createSignal<Record<string, LiveTurnEntry>>({});
  const [provisionalUsers, setProvisionalUsers] = createSignal<
    Record<string, readonly ProvisionalUserMessage[]>
  >({});
  const [streamRevision, setStreamRevision] = createSignal(0);
  const streams = new Map<AbortController, (() => string | undefined) | undefined>();
  const pendingAnswers = new Map<string, { turnId: string; text: string }>();
  let rafId: number | undefined;
  let disposed = false;

  const activeLive = () => {
    const entry = disposed ? undefined : liveByScope()[input.scopeKey()];
    const turn = input.current()?.turn;
    return entry && !(turn?.id === entry.turnId && !isActiveTurnState(turn.state))
      ? entry
      : undefined;
  };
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
    setLiveByScope((prev) => {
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
  const onPublished = (value: ConversationView | undefined) => {
    if (disposed || !value) return;
    if (value.turn && !isActiveTurnState(value.turn.state)) clearSettled(value.turn.id);
    if (!value.entries.length) return;
    pruneUsers(value.entries);
    for (const entry of value.entries) input.onEntry(entry);
  };

  return {
    scopeKey: input.scopeKey,
    current: () => (disposed ? undefined : input.current()),
    replace: (value: ConversationView | undefined) => !disposed && input.setCurrent(value),
    onPublished,
    publish(value: ConversationView | undefined) {
      if (disposed) return;
      input.setCurrent(value);
      onPublished(value);
    },
    provisional() {
      const entry = activeLive();
      return entry?.text ? { turnId: entry.turnId, text: entry.text } : undefined;
    },
    publishProvisional(scope: string, turnId: string, text: string) {
      if (disposed) return;
      const merge = (
        prev: Record<string, LiveTurnEntry>,
        batch: Record<string, { turnId: string; text: string }>,
      ) => {
        const next = { ...prev };
        for (const [k, v] of Object.entries(batch)) {
          const cur = prev[k];
          next[k] = {
            turnId: v.turnId,
            text: v.text,
            ...(cur?.turnId === v.turnId ? { progress: cur.progress } : {}),
          };
        }
        return next;
      };
      if (typeof requestAnimationFrame !== "function")
        return void setLiveByScope((prev) => merge(prev, { [scope]: { turnId, text } }));
      pendingAnswers.set(scope, { turnId, text });
      rafId ??= requestAnimationFrame(() => {
        rafId = undefined;
        if (disposed || !pendingAnswers.size) return void pendingAnswers.clear();
        const batch = Object.fromEntries(pendingAnswers);
        pendingAnswers.clear();
        setLiveByScope((prev) => merge(prev, batch));
      });
    },
    clearProvisional(scope: string, turnId: string | undefined) {
      if (disposed) return;
      if (pendingAnswers.get(scope)?.turnId === turnId) pendingAnswers.delete(scope);
      setLiveByScope((prev) => {
        if (prev[scope]?.turnId !== turnId) return prev;
        const { [scope]: _, ...rest } = prev;
        return rest;
      });
    },
    liveProgress: (): ProjectAgentProgress | undefined => activeLive()?.progress,
    publishProgress: (scope: string, turnId: string, progress: ProjectAgentProgress) =>
      !disposed &&
      setLiveByScope((prev) => {
        const cur = prev[scope];
        return {
          ...prev,
          [scope]: { turnId, progress, ...(cur?.turnId === turnId ? { text: cur.text } : {}) },
        };
      }),
    activeStreamTurnId(): string | undefined {
      streamRevision();
      for (const fn of streams.values()) {
        const id = fn?.();
        if (id) return id;
      }
      return undefined;
    },
    provisionalUserMessages(): readonly ProvisionalUserMessage[] {
      const list = disposed ? undefined : provisionalUsers()[input.scopeKey()];
      if (!list?.length) return [];
      const entries = input.current()?.entries;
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
