import {
  type Accessor,
  createRoot,
  createSignal,
  onCleanup,
  runWithOwner,
  type Setter,
  untrack,
} from "solid-js";
import type { ProjectAgentProgress } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { readSessionText, removeSessionText, writeSessionText } from "../../planning/local-draft";
import { isActiveTurnState } from "../../planning/tickets/client";

const draftSignals = new Map<string, readonly [Accessor<string>, Setter<string>]>();
const draftSignalFor = (k: string) => {
  let sig = draftSignals.get(k);
  if (!sig) {
    sig = runWithOwner(null, () =>
      createRoot(() => createSignal(readSessionText(`chat-draft:${k}`) ?? "")),
    );
    draftSignals.set(k, sig);
  }
  return sig;
};
export const clearDraftText = (k: string) => {
  removeSessionText(`chat-draft:${k}`);
  draftSignals.get(k)?.[1]("");
};
export const useDraftText = (scopeKey: Accessor<string>) =>
  [
    () => draftSignalFor(scopeKey())[0](),
    (next: string) => {
      const k = untrack(scopeKey);
      if (next) writeSessionText(`chat-draft:${k}`, next);
      else removeSessionText(`chat-draft:${k}`);
      draftSignalFor(k)[1](next);
    },
  ] as const;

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
  onEntry(entry: ConversationView["entries"][number]): void;
}) {
  const [liveByScope, setLiveByScope] = createSignal<Record<string, LiveTurnEntry>>({});
  const [provisionalUsers, setProvisionalUsers] = createSignal<
    Record<string, readonly ProvisionalUserMessage[]>
  >({});
  const [streamRevision, setStreamRevision] = createSignal(0);
  const streams = new Map<AbortController, (() => string | undefined) | undefined>();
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
    for (const c of streams.keys()) c.abort();
    streams.clear();
  });

  const onPublished = (value: ConversationView | undefined) => {
    if (disposed || !value) return;
    if (value.turn && !isActiveTurnState(value.turn.state)) {
      const settled = value.turn.id;
      setLiveByScope((prev) => {
        const kept = Object.entries(prev).filter(([, item]) => item.turnId !== settled);
        return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
      });
      for (const [c, id] of streams) if (id?.() === settled) c.abort();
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
