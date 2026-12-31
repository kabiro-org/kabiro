import {
  type Accessor,
  createRoot,
  createSignal,
  createStore,
  onCleanup,
  runWithOwner,
  untrack,
} from "solid-js";
import type { ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import {
  readDraftText,
  removeDraftText,
  subscribeDraftText,
  writeDraftText,
} from "../../planning/local-draft";
import { isActiveTurnState } from "../../planning/tickets/client";

const [draftStore, setDraftStore] = runWithOwner(null, () =>
  createRoot(() => createStore<Record<string, { text: string; id: string } | undefined>>({})),
);
let draftStorageBound = false;
const ensureDraftSync = () => {
  if (draftStorageBound) return;
  draftStorageBound = true;
  subscribeDraftText((scope, value) => {
    if (scope === null) {
      setDraftStore((d) => {
        for (const k of Object.keys(d)) delete d[k];
      });
      return;
    }
    if (!scope.startsWith("chat-draft:")) return;
    const key = scope.slice("chat-draft:".length);
    setDraftStore((d) => {
      if (value) d[key] = { text: value, id: crypto.randomUUID() };
      else delete d[key];
    });
  });
};
export const draftTextSnapshot = (k: string) => ({
  text: draftStore[k]?.text ?? readDraftText(`chat-draft:${k}`) ?? "",
  id: draftStore[k]?.id,
});
export const clearDraftText = (
  k: string,
  expected?: string | ReturnType<typeof draftTextSnapshot>,
) => {
  const current = draftTextSnapshot(k);
  if (
    expected !== undefined &&
    (current.text.trim() !== (typeof expected === "string" ? expected : expected.text).trim() ||
      (typeof expected !== "string" && current.id !== expected.id))
  )
    return false;
  removeDraftText(`chat-draft:${k}`);
  setDraftStore((d) => {
    delete d[k];
  });
  return true;
};
export const useDraftText = (scopeKey: Accessor<string>) => {
  ensureDraftSync();
  return [
    () => {
      const k = scopeKey();
      const cached = draftStore[k];
      return cached !== undefined ? cached.text : (readDraftText(`chat-draft:${k}`) ?? "");
    },
    (next: string) => {
      const k = untrack(scopeKey);
      if (next) writeDraftText(`chat-draft:${k}`, next);
      else removeDraftText(`chat-draft:${k}`);
      setDraftStore((d) => {
        if (next) d[k] = { text: next, id: crypto.randomUUID() };
        else delete d[k];
      });
    },
  ] as const;
};

export const conversationScopeKey = (
  projectID: string | undefined,
  ticketID: string | undefined,
  sessionID?: string | undefined,
) =>
  `assistant:${projectID ?? "none"}:${ticketID ?? (sessionID ? `session:${sessionID}` : "none")}:original`;

export const conversationScopePayload = (
  ticketID: string | undefined,
  conversationId?: string | undefined,
) => (ticketID ? { ticketId: ticketID } : conversationId ? { conversationId } : {});

type ProvisionalUserMessage = {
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

export function indexInterviewAnswers(entries: readonly ConversationView["entries"][number][]) {
  const answers = new Map<string, { summary: string; selectedOptionIds: string[] }>();
  for (const e of entries) {
    if (e.kind !== "answer" || !e.inReplyToEntryId || answers.has(e.inReplyToEntryId)) continue;
    const raw = e.payload["selectedOptionIds"];
    answers.set(e.inReplyToEntryId, {
      summary: e.body,
      selectedOptionIds: Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : [],
    });
  }
  return answers;
}

export function createConversationState(input: {
  scopeKey: Accessor<string>;
  current: Accessor<ConversationView | undefined>;
  setCurrent: (value: ConversationView | undefined) => void;
}) {
  const [liveByScope, setLiveByScope] = createSignal<Record<string, LiveTurnEntry>>({});
  const [provisionalUsers, setProvisionalUsers] = createSignal<
    Record<string, readonly ProvisionalUserMessage[]>
  >({});
  const [streams, setStreams] = createSignal<
    readonly {
      controller: AbortController;
      scope: string;
      turnId: string | undefined;
    }[]
  >([]);
  let disposed = false;

  const activeLive = () => {
    const entry = disposed ? undefined : liveByScope()[input.scopeKey()];
    const turn = input.current()?.turn;
    return entry && !(turn?.id === entry.turnId && !isActiveTurnState(turn.state))
      ? entry
      : undefined;
  };
  const patchLive = (
    scope: string,
    turnId: string,
    patch: Partial<Omit<LiveTurnEntry, "turnId">>,
  ) =>
    !disposed &&
    setLiveByScope((prev) => ({
      ...prev,
      [scope]: { ...(prev[scope]?.turnId === turnId ? prev[scope] : undefined), turnId, ...patch },
    }));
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
    for (const stream of streams()) stream.controller.abort();
  });

  const onPublished = (value: ConversationView | undefined) => {
    if (disposed || !value) return;
    if (value.turn && !isActiveTurnState(value.turn.state)) {
      const settled = value.turn.id;
      setLiveByScope((prev) => {
        const kept = Object.entries(prev).filter(([, item]) => item.turnId !== settled);
        return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
      });
      for (const stream of streams()) if (stream.turnId === settled) stream.controller.abort();
    }
    if (!value.entries.length) return;
    const ids = persistedCommandIds(value.entries);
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
  };

  return {
    scopeKey: input.scopeKey,
    current: () => (disposed ? undefined : input.current()),
    replace: (value: ConversationView | undefined) => !disposed && input.setCurrent(value),
    onPublished,
    publish(value: ConversationView | undefined) {
      if (disposed) return;
      const previous = input.current();
      const first = value?.entries[0]?.ordinal;
      const prefix =
        previous?.id === value?.id && first !== undefined
          ? (previous?.entries.filter((entry) => entry.ordinal < first) ?? [])
          : [];
      input.setCurrent(
        value && prefix.length
          ? {
              ...value,
              hasMore: previous?.hasMore,
              olderOrdinal: previous?.olderOrdinal,
              latestOrdinal: value.latestOrdinal ?? previous?.latestOrdinal,
              entries: [...prefix, ...value.entries],
            }
          : value,
      );
      onPublished(value);
    },
    provisional() {
      const entry = activeLive();
      return entry?.text ? { turnId: entry.turnId, text: entry.text } : undefined;
    },
    publishProvisional: (scope: string, turnId: string, text: string) =>
      patchLive(scope, turnId, { text }),
    clearProvisional: (scope: string, turnId: string | undefined) =>
      !disposed &&
      setLiveByScope((prev) => {
        if (prev[scope]?.turnId !== turnId) return prev;
        const { [scope]: _, ...rest } = prev;
        return rest;
      }),
    liveProgress: (): ProjectAgentProgress | undefined => activeLive()?.progress,
    publishProgress: (scope: string, turnId: string, progress: ProjectAgentProgress) =>
      patchLive(scope, turnId, { progress }),
    activeStreamTurnId(): string | undefined {
      return disposed ? undefined : streams().find((s) => s.scope === input.scopeKey())?.turnId;
    },
    hasActiveStream: () => !disposed && streams().some((s) => s.scope === input.scopeKey()),
    provisionalUserMessages(): readonly ProvisionalUserMessage[] {
      const list = disposed ? undefined : provisionalUsers()[input.scopeKey()];
      if (!list?.length) return [];
      const persisted = input.current()?.entries.length
        ? persistedCommandIds(input.current()?.entries ?? [])
        : undefined;
      return persisted?.size ? list.filter((m) => !persisted.has(m.commandId)) : list;
    },
    publishProvisionalUserMessage: (scope: string, msg: ProvisionalUserMessage) =>
      updateProvisional(scope, (cur) =>
        cur.some((i) => i.commandId === msg.commandId)
          ? cur.map((i) => (i.commandId === msg.commandId ? msg : i))
          : [...cur.filter((i) => i.state !== "failed"), msg],
      ),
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
    trackStream(controller: AbortController, scope: string) {
      if (disposed) controller.abort();
      else setStreams((prev) => [...prev, { controller, scope, turnId: undefined }]);
      return {
        admit(turnId: string) {
          if (!disposed)
            setStreams((prev) =>
              prev.map((s) => (s.controller === controller ? { ...s, turnId } : s)),
            );
        },
        detach() {
          if (!disposed) setStreams((prev) => prev.filter((s) => s.controller !== controller));
        },
      };
    },
    isStreamingTurn(turnId: string) {
      return (
        !disposed && streams().some((s) => s.scope === input.scopeKey() && s.turnId === turnId)
      );
    },
  };
}
