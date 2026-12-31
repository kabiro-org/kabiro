import { createMemo, createSignal, createStore, onCleanup, untrack } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import {
  type AgentMessage,
  mergeIncrementalMessages,
  settledMessageCursor,
} from "../../agents/agent/contracts";
import { createAsyncRead } from "../../app/realtime/reads";
import { readDraftText, subscribeDraftText, writeDraftText } from "../../planning/local-draft";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import type { PersonalCodingView } from "./contracts";

const BUSY_ACTIONS = ["sending", "replying", "undoing", "discarding", "shipping"] as const;
type BusyAction = "idle" | (typeof BUSY_ACTIONS)[number];

export type PersonalThreadItem =
  | {
      kind: "message";
      id: string;
      message: AgentMessage & { role: "user" | "assistant" };
      grouped: boolean;
    }
  | { kind: "reasoning"; id: string; text: string }
  | { kind: "activity-group"; id: string; messages: AgentMessage[] };

export type CodingComposerMode = "build" | "plan";
export type CodingReasoningLevel = "low" | "medium" | "high";
export const toggleCodingMode = (mode: CodingComposerMode): CodingComposerMode =>
  mode === "build" ? "plan" : "build";
export const isCodingModeShortcut = (
  e: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
): boolean => e.key === "Tab" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;

export function buildPersonalThreadItems(messages: readonly AgentMessage[]): PersonalThreadItem[] {
  const items: PersonalThreadItem[] = [];
  let pendingTools: AgentMessage[] = [];
  let lastRole: "user" | "assistant" | undefined;
  const flush = () => {
    if (!pendingTools[0]) return;
    items.push({
      kind: "activity-group",
      id: `activity-group:${pendingTools[0].id}`,
      messages: pendingTools,
    });
    pendingTools = [];
  };
  for (const msg of messages) {
    if (msg.role === "tool") {
      pendingTools.push(msg);
      continue;
    }
    if (msg.role === "reasoning") {
      flush();
      if (msg.text.trim()) items.push({ kind: "reasoning", id: msg.id, text: msg.text });
      continue;
    }
    const hadTools = pendingTools.length > 0;
    flush();
    const role = msg.role;
    items.push({
      kind: "message",
      id: msg.id,
      message: { ...msg, role },
      grouped: role === "user" ? lastRole === "user" : lastRole === "assistant" || hadTools,
    });
    lastRole = role;
  }
  flush();
  return items;
}

type ScopeUi = {
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  shippedResult: { ticketId: string; branch: string } | null;
};

type OlderRead = { beforeCursor?: string; beforeUpdatedAt?: string; beforeId?: string };

export function mergePersonalCodingView(
  previous: PersonalCodingView | undefined,
  next: PersonalCodingView,
  older?: OlderRead,
): PersonalCodingView {
  if (!previous || previous.workspaceID !== next.workspaceID) return next;
  const sameSession = previous.sessionId === next.sessionId;
  if (older?.beforeCursor && sameSession)
    return {
      ...previous,
      hasMoreMessages: next.hasMoreMessages,
      olderCursor: next.olderCursor,
      messages: [
        ...next.messages,
        ...previous.messages.filter((m) => !next.messages.some((n) => n.id === m.id)),
      ],
    };
  if (older?.beforeUpdatedAt)
    return {
      ...previous,
      hasMoreSessions: next.hasMoreSessions,
      olderSessionsCursor: next.olderSessionsCursor,
      sessions: [
        ...previous.sessions,
        ...next.sessions.filter((s) => !previous.sessions.some((p) => p.id === s.id)),
      ],
    };
  const retainedSessions = previous.sessions.length > 50;
  const messages = mergeIncrementalMessages(
    sameSession ? previous.messages : undefined,
    next.messages,
    next.afterMessageId,
    next.incremental,
  );
  const retainedHistory =
    sameSession && (next.incremental || messages.length > next.messages.length);
  return {
    ...next,
    incremental: undefined,
    afterMessageId: undefined,
    ...(retainedHistory
      ? { hasMoreMessages: previous.hasMoreMessages, olderCursor: previous.olderCursor }
      : {}),
    ...(retainedSessions
      ? {
          sessions: [
            ...next.sessions,
            ...previous.sessions.filter((s) => !next.sessions.some((n) => n.id === s.id)),
          ],
          hasMoreSessions: previous.hasMoreSessions,
          olderSessionsCursor: previous.olderSessionsCursor,
        }
      : {}),
    availableModels: next.availableModels.length ? next.availableModels : previous.availableModels,
    messages,
  };
}

const emptyUi = (): Pick<ScopeUi, "diffOpen" | "shippedResult"> => ({
  diffOpen: false,
  shippedResult: null,
});

export type PersonalCodingHost = {
  projectID: () => string | undefined;
  workspaceID: () => string | undefined;
  enabled: () => boolean;
  onWakeWorkspace?: (() => void) | undefined;
};

export function createPersonalCodingController(host: PersonalCodingHost, active: () => boolean) {
  const { projectID, workspaceID: wsID, enabled } = host;
  const [selectedSessionID, setSelectedSessionID] = createSignal<string | undefined>(() => {
    wsID();
    return undefined;
  });
  const scopeKey = createMemo(
    () => `${wsID() ?? ""}:${selectedSessionID() ?? "default"}:${active() ? "1" : "0"}`,
  );
  const [uiState, setUi] = createStore(() => {
    scopeKey();
    return emptyUi();
  }, emptyUi());
  const patchUi = (partial: Partial<Omit<ScopeUi, "diffLoading">>) => {
    if ("activeDiff" in partial) setDiffPath(partial.activeDiff?.path);
    setUi((s) => {
      if (partial.diffOpen !== undefined) s.diffOpen = partial.diffOpen;
      if (partial.shippedResult !== undefined) s.shippedResult = partial.shippedResult;
    });
  };
  const [mode, setMode] = createSignal<CodingComposerMode>("build");
  const [reasoning, setReasoning] = createSignal<CodingReasoningLevel | undefined>(undefined);
  const draftStorageKey = () =>
    `coding:workspace:${wsID() ?? "none"}${selectedSessionID() ? `:session:${selectedSessionID()}` : ""}`;
  const [draft, setDraftRaw] = createSignal(() => readDraftText(draftStorageKey()));
  const setDraft = (next: string) => {
    setDraftRaw(next);
    writeDraftText(untrack(draftStorageKey), next);
  };
  onCleanup(
    subscribeDraftText((scope, value) => {
      const currentKey = untrack(draftStorageKey);
      if (scope === null || scope === currentKey) setDraftRaw(value ?? "");
    }),
  );
  const cmd = createSettingsAction({ scope: scopeKey, fallbackError: "" });
  const busyAction = (): BusyAction =>
    BUSY_ACTIONS.find((k) => cmd.pending(`${scopeKey()}:${k}`)) ?? "idle";

  let lastView: PersonalCodingView | undefined;
  let olderRequest: OlderRead | undefined;
  const viewQuery = createAsyncRead<
    PersonalCodingView,
    { workspaceID: string; sessionID: string | undefined }
  >({
    noAbortOnInvalidate: true,
    scope: () => {
      const workspaceID = wsID();
      return workspaceID && active() && enabled()
        ? { workspaceID, sessionID: selectedSessionID() }
        : undefined;
    },
    readSource: ({ workspaceID }) => {
      const pid = projectID();
      return pid && workspaceID
        ? { projectId: pid, scope: "personal-coding" as const, resourceId: workspaceID }
        : null;
    },
    fetch: async ({ workspaceID, sessionID: sessionId }, signal) => {
      const older = olderRequest;
      olderRequest = undefined;
      const prev = lastView;
      const sameTarget =
        prev &&
        prev.workspaceID === workspaceID &&
        (sessionId === undefined || prev.sessionId === sessionId);
      const afterMessageId = !older && sameTarget ? settledMessageCursor(prev.messages) : undefined;
      const next = await rpc.getPersonalCodingView(
        {
          workspaceId: workspaceID,
          options: {
            ...(sessionId ? { sessionId } : {}),
            ...(afterMessageId ? { afterMessageId } : {}),
            ...older,
          },
        },
        signal,
      );
      const merged = mergePersonalCodingView(lastView, next, older);
      lastView = merged;
      return merged;
    },
    fallbackError: "",
    formatError: (cause) =>
      plainErrorMessage(cause instanceof Error ? cause.message : String(cause)),
    onSuccess: (next, scope) => {
      if (next.sessionId && !scope.sessionID) {
        const key = `coding:workspace:${scope.workspaceID}:session:${next.sessionId}`;
        const previousDraft = untrack(draft);
        if (previousDraft && !readDraftText(key)) writeDraftText(key, previousDraft);
        setSelectedSessionID(next.sessionId);
        viewQuery.mutate(next);
      }
      cmd.setError(next.lastError ?? "");
    },
  });

  createChangeEffect(
    () => {
      const v = viewQuery.data();
      const ws = wsID();
      return ws && v && !v.available && v.workspaceState === "stopped"
        ? `${projectID() ?? ""}:${ws}`
        : undefined;
    },
    (key) => {
      if (key) host.onWakeWorkspace?.();
    },
  );

  const view = viewQuery.data;
  const modelSelectionKey = () =>
    `${wsID() ?? "none"}:${selectedSessionID() ?? view()?.sessionId ?? "default"}`;
  const [modelSelections, setModelSelections] = createSignal<Record<string, string>>({});
  const modelId = () => modelSelections()[modelSelectionKey()] ?? view()?.modelId ?? undefined;
  const setModelId = (id: string) =>
    setModelSelections((current) => ({ ...current, [modelSelectionKey()]: id }));
  const pinnedKey = () => `${wsID() ?? "none"}:${selectedSessionID() ?? "default"}`;
  const [pinnedBySession, setPinnedBySession] = createSignal<Record<string, ContextItem[]>>({});
  const pinnedContext = (): ContextItem[] => pinnedBySession()[pinnedKey()] ?? [];
  const setPinnedContext = (next: ContextItem[] | ((prev: ContextItem[]) => ContextItem[])) => {
    const key = pinnedKey();
    setPinnedBySession((current) => {
      const prev = current[key] ?? [];
      const updated = typeof next === "function" ? next(prev) : next;
      return { ...current, [key]: updated };
    });
  };
  const error = () => cmd.error() || viewQuery.error();
  const sessionOpts = () => {
    const id = selectedSessionID() ?? view()?.sessionId;
    return id ? { sessionId: id } : {};
  };
  const applyView = (next: PersonalCodingView, selection: "retain" | "replace" = "retain") => {
    if (selection === "replace") setSelectedSessionID(next.sessionId ?? undefined);
    const merged = mergePersonalCodingView(lastView, next);
    lastView = merged;
    viewQuery.mutate(merged);
  };
  async function exec(
    task: (ws: string, isCurrent: () => boolean) => Promise<void>,
    busy?: Exclude<BusyAction, "idle">,
    onFail?: () => void,
  ) {
    const ws = wsID();
    const sessionID = selectedSessionID();
    const resolvedSessionID = sessionID ?? view()?.sessionId;
    if (!ws || (busy && busyAction() !== "idle")) return false;
    const isCurrent = () =>
      wsID() === ws &&
      selectedSessionID() === sessionID &&
      (sessionID !== undefined || view()?.sessionId === resolvedSessionID) &&
      active() &&
      enabled();
    const res = await cmd.mutate(
      () => task(ws, isCurrent),
      isCurrent,
      `${scopeKey()}:${busy ?? "bg"}`,
    );
    if (!res.ok && isCurrent()) onFail?.();
    return res.ok;
  }
  const runView = (
    fn: (ws: string) => Promise<PersonalCodingView>,
    busy?: Exclude<BusyAction, "idle">,
    onFail?: () => void,
    selection: "retain" | "replace" = "retain",
    removedSessionId?: string,
  ) =>
    exec(
      async (ws, isCurrent) => {
        const next = await fn(ws);
        if (!isCurrent()) return;
        const currentSessionID = selectedSessionID() ?? view()?.sessionId;
        if (selection === "retain" && currentSessionID && next.sessionId !== currentSessionID) {
          await viewQuery.reload();
          return;
        }
        if (removedSessionId && lastView)
          lastView = {
            ...lastView,
            sessions: lastView.sessions.filter((session) => session.id !== removedSessionId),
          };
        applyView(next, selection);
      },
      busy,
      onFail,
    );

  const [diffPath, setDiffPath] = createSignal<string | undefined>(() => {
    scopeKey();
    return undefined;
  });
  const diffQuery = createAsyncRead<
    { path: string; diff: string },
    { workspaceID: string; path: string }
  >({
    scope: () => {
      const workspaceID = wsID();
      const path = diffPath();
      return workspaceID && path && active() && enabled() ? { workspaceID, path } : undefined;
    },
    fetch: ({ workspaceID, path }, signal) =>
      rpc.diffPersonalCodingFile({ id: workspaceID, input: path }, signal),
    fallbackError: "The file diff could not load.",
    onError: (cause) =>
      cmd.setError(
        plainErrorMessage(cause instanceof Error ? cause.message : "The file diff could not load."),
      ),
  });
  const ui: ScopeUi = {
    get diffOpen() {
      return uiState.diffOpen;
    },
    get shippedResult() {
      return uiState.shippedResult;
    },
    get activeDiff() {
      return diffQuery.data() ?? null;
    },
    get diffLoading() {
      return diffQuery.loading();
    },
  };

  return {
    view,
    async loadOlderMessages() {
      const cursor = view()?.olderCursor;
      if (!cursor || viewQuery.loading()) return;
      olderRequest = { beforeCursor: cursor };
      await viewQuery.reload();
      if (viewQuery.error()) throw new Error(viewQuery.error());
    },
    async loadOlderSessions() {
      const cursor = view()?.olderSessionsCursor;
      if (!cursor || !view()?.hasMoreSessions || viewQuery.loading()) return;
      olderRequest = { beforeUpdatedAt: cursor.updatedAt, beforeId: cursor.id };
      await viewQuery.reload();
      if (viewQuery.error()) throw new Error(viewQuery.error());
    },
    sessions: () => view()?.sessions ?? [],
    ui,
    patchUi,
    activeToolLabel: createMemo(() => {
      const tools = (view()?.messages ?? []).filter((m) => m.role === "tool" && m.activity);
      const target =
        tools.findLast(
          (m) => m.activity?.status === "running" || m.activity?.status === "pending",
        ) ?? tools.at(-1);
      return target ? target.text || target.activity?.name : undefined;
    }),
    lastError: error,
    composerError: () => (view()?.state === "failed" ? "" : error()),
    isWorking: () => view()?.state === "working" || busyAction() === "sending",
    isAvailable: () => Boolean(view()?.available),
    workspaceReady: () => Boolean(wsID()),
    sessionKey: () => `${wsID() ?? "none"}:${selectedSessionID() ?? "default"}`,
    mode,
    setMode,
    reasoning: () => reasoning() ?? view()?.codingReasoning ?? "medium",
    setReasoning,
    modelId,
    setModelId,
    availableModels: () => view()?.availableModels ?? [],
    draft,
    setDraft,
    pinnedContext,
    setPinnedContext,
    busyAction,
    selectSession(sessionId: string) {
      setSelectedSessionID(sessionId);
      cmd.setError("");
    },
    sendPrompt: (
      item: {
        text: string;
        mode: CodingComposerMode;
        reasoning?: CodingReasoningLevel | undefined;
        files?: string[] | undefined;
        contextItems?: readonly ContextItem[] | undefined;
        images?: Array<{ dataUrl: string; name?: string }> | undefined;
        delivery?: "steer" | "queue" | undefined;
      },
      onFail?: () => void,
    ) =>
      runView(
        (ws) => {
          patchUi({ shippedResult: null });
          return rpc.sendPersonalCodingPrompt({
            id: ws,
            input: {
              text: item.text,
              mode: item.mode,
              ...(modelId() ? { modelId: modelId() } : {}),
              ...sessionOpts(),
              ...(item.reasoning ? { reasoning: item.reasoning } : {}),
              ...(item.files?.length ? { files: item.files } : {}),
              ...(item.contextItems?.length ? { contextItems: [...item.contextItems] } : {}),
              ...(item.images?.length ? { images: item.images } : {}),
              ...(item.delivery ? { delivery: item.delivery } : {}),
            },
          });
        },
        "sending",
        onFail,
      ),
    revertToMessage: (messageId: string) =>
      runView((ws) => {
        patchUi({ activeDiff: null, shippedResult: null });
        return rpc.revertPersonalCoding({ id: ws, input: { ...sessionOpts(), messageId } });
      }, "undoing"),
    renameSession: (sessionId: string, title: string) =>
      runView((ws) => rpc.renamePersonalCodingSession({ id: ws, input: { sessionId, title } })),
    deleteSession: (sessionId: string) =>
      runView(
        (ws) => rpc.deletePersonalCodingSession({ id: ws, input: { sessionId } }),
        undefined,
        undefined,
        selectedSessionID() === sessionId || view()?.sessionId === sessionId ? "replace" : "retain",
        sessionId,
      ),
    compactSession: () =>
      runView(
        (ws) => rpc.compactPersonalCodingSession({ workspaceId: ws, options: sessionOpts() }),
        "sending",
      ),
    newSession: () =>
      runView(
        async (ws) => {
          patchUi({ shippedResult: null });
          return rpc.resetPersonalCoding(ws);
        },
        undefined,
        undefined,
        "replace",
      ),
    stop: () =>
      runView((ws) => rpc.stopPersonalCoding({ workspaceId: ws, options: sessionOpts() })),
    submitForm: (run: (ws: string) => Promise<PersonalCodingView>) => runView(run, "replying"),
    undoLast: () =>
      exec(async (ws, isCurrent) => {
        const next = await rpc.revertPersonalCoding({ id: ws, input: sessionOpts() });
        if (!isCurrent()) return;
        applyView(next);
        setDiffPath(undefined);
        patchUi({ activeDiff: null });
      }, "undoing"),
    discard: (path?: string) =>
      exec(async (ws, isCurrent) => {
        const next = await rpc.discardPersonalCoding({
          workspaceId: ws,
          path: path ?? null,
          options: sessionOpts(),
        });
        if (!isCurrent()) return;
        applyView(next);
        if (!path || diffPath() === path) setDiffPath(undefined);
        patchUi({
          ...(!path || ui.activeDiff?.path === path ? { activeDiff: null } : {}),
          ...(!next.dirtyFiles?.length ? { diffOpen: false } : {}),
        });
      }, "discarding"),
    openFileDiff(path: string) {
      setDiffPath(diffPath() === path ? undefined : path);
    },
    shipToReview: () =>
      !(view()?.dirtyFiles.length ?? 0)
        ? Promise.resolve(false)
        : exec(async (ws, isCurrent) => {
            const title = view()?.sessionTitle;
            const res = await rpc.shipPersonalCoding({
              workspaceId: ws,
              input: title ? { title } : {},
            });
            if (!isCurrent()) return;
            setDiffPath(undefined);
            patchUi({
              shippedResult: { ticketId: res.ticketId, branch: res.branch },
              diffOpen: false,
              activeDiff: null,
            });
            await viewQuery.reload();
          }, "shipping"),
  };
}
