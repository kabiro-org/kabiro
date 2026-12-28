import { createMemo, createSignal, createStore, untrack } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import type { AgentMessage } from "../../agents/agent/contracts";
import { createAsyncRead } from "../../app/realtime/reads";
import { readSessionText, writeSessionText } from "../../planning/local-draft";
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

const emptyUi = (): ScopeUi => ({
  diffOpen: false,
  activeDiff: null,
  diffLoading: false,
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
  const scopeKey = createMemo(() => `${wsID() ?? ""}:${active() ? "1" : "0"}`);
  const [selectedSessionID, setSelectedSessionID] = createSignal<string | undefined>(() => {
    wsID();
    return undefined;
  });
  const [ui, setUi] = createStore<ScopeUi>(() => {
    scopeKey();
    return emptyUi();
  }, emptyUi());
  const patchUi = (partial: Partial<ScopeUi>) =>
    setUi((s) => {
      Object.assign(s, partial);
    });
  const [mode, setMode] = createSignal<CodingComposerMode>("build");
  const [reasoning, setReasoning] = createSignal<CodingReasoningLevel | undefined>(undefined);
  const draftStorageKey = () => `coding:workspace:${wsID() ?? "none"}`;
  const [draft, setDraftRaw] = createSignal(() => readSessionText(draftStorageKey()));
  const setDraft = (next: string) => {
    setDraftRaw(next);
    writeSessionText(untrack(draftStorageKey), next);
  };
  const cmd = createSettingsAction({ scope: scopeKey, fallbackError: "" });
  const busyAction = (): BusyAction => BUSY_ACTIONS.find((k) => cmd.pending(k)) ?? "idle";

  const viewQuery = createAsyncRead<PersonalCodingView, { workspaceID: string }>({
    noAbortOnInvalidate: true,
    scope: () => {
      const workspaceID = wsID();
      return workspaceID && active() && enabled() ? { workspaceID } : undefined;
    },
    readSource: ({ workspaceID }) => {
      const pid = projectID();
      return pid && workspaceID
        ? { projectId: pid, scope: "personal-coding" as const, resourceId: workspaceID }
        : null;
    },
    fetch: ({ workspaceID }, signal) => {
      const sessionId = untrack(selectedSessionID);
      return rpc.getPersonalCodingView(
        { workspaceId: workspaceID, options: sessionId ? { sessionId } : {} },
        signal,
      );
    },
    fallbackError: "",
    formatError: (cause) =>
      plainErrorMessage(cause instanceof Error ? cause.message : String(cause)),
    onSuccess: (next) => {
      if (next.sessionId && !untrack(selectedSessionID)) setSelectedSessionID(next.sessionId);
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
  const error = () => cmd.error() || viewQuery.error();
  const sessionOpts = () => {
    const id = selectedSessionID();
    return id ? { sessionId: id } : {};
  };
  const applyView = (next: PersonalCodingView) => {
    viewQuery.mutate(next);
    if (next.sessionId) setSelectedSessionID(next.sessionId);
  };
  async function exec(
    task: (ws: string) => Promise<void>,
    busy?: Exclude<BusyAction, "idle">,
    onFail?: () => void,
  ) {
    const ws = wsID();
    if (!ws || (busy && busyAction() !== "idle")) return false;
    const res = await cmd.mutate(
      () => task(ws),
      () => wsID() === ws,
      busy ?? "bg",
    );
    if (!res.ok) onFail?.();
    return res.ok;
  }
  const runView = (
    fn: (ws: string) => Promise<PersonalCodingView>,
    busy?: Exclude<BusyAction, "idle">,
    onFail?: () => void,
  ) => exec(async (ws) => applyView(await fn(ws)), busy, onFail);

  return {
    view,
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
    draft,
    setDraft,
    busyAction,
    selectSession(sessionId: string) {
      setSelectedSessionID(sessionId);
      cmd.setError("");
      if (wsID() && active()) void viewQuery.reload();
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
      exec(async (ws) => {
        const next = await rpc.deletePersonalCodingSession({ id: ws, input: { sessionId } });
        setSelectedSessionID(next.sessionId ?? undefined);
        applyView(next);
      }),
    compactSession: () =>
      runView(
        (ws) => rpc.compactPersonalCodingSession({ workspaceId: ws, options: sessionOpts() }),
        "sending",
      ),
    newSession: () =>
      exec(async (ws) => {
        patchUi({ shippedResult: null });
        const next = await rpc.resetPersonalCoding(ws);
        setSelectedSessionID(next.sessionId ?? undefined);
        if (active()) applyView(next);
      }),
    stop: () =>
      exec(async (ws) =>
        viewQuery.mutate(await rpc.stopPersonalCoding({ workspaceId: ws, options: sessionOpts() })),
      ),
    submitForm: (run: (ws: string) => Promise<PersonalCodingView>) => runView(run, "replying"),
    undoLast: () =>
      exec(async (ws) => {
        viewQuery.mutate(await rpc.undoPersonalCoding({ workspaceId: ws, options: sessionOpts() }));
        patchUi({ activeDiff: null });
      }, "undoing"),
    discard: (path?: string) =>
      exec(async (ws) => {
        const next = await rpc.discardPersonalCoding({
          workspaceId: ws,
          path: path ?? null,
          options: sessionOpts(),
        });
        viewQuery.mutate(next);
        patchUi({
          ...(!path || ui.activeDiff?.path === path ? { activeDiff: null } : {}),
          ...(!next.dirtyFiles?.length ? { diffOpen: false } : {}),
        });
      }, "discarding"),
    async openFileDiff(path: string) {
      if (ui.activeDiff?.path === path) return patchUi({ activeDiff: null });
      patchUi({ diffLoading: true });
      try {
        await exec(async (ws) =>
          patchUi({ activeDiff: await rpc.diffPersonalCodingFile({ id: ws, input: path }) }),
        );
      } finally {
        patchUi({ diffLoading: false });
      }
    },
    shipToReview: () =>
      !(view()?.dirtyFiles.length ?? 0)
        ? Promise.resolve(false)
        : exec(async (ws) => {
            const title = view()?.sessionTitle;
            const res = await rpc.shipPersonalCoding({
              workspaceId: ws,
              input: title ? { title } : {},
            });
            patchUi({
              shippedResult: { ticketId: res.ticketId, branch: res.branch },
              diffOpen: false,
              activeDiff: null,
            });
            await viewQuery.reload();
          }, "shipping"),
  };
}
