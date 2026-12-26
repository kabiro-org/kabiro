import { createMemo, createSignal, createStore, untrack } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { createAsyncRead } from "../../app/realtime/reads";
import { readSessionText, writeSessionText } from "../../planning/local-draft";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import type {
  PersonalCodingMessage,
  PersonalCodingSessionSummary,
  PersonalCodingTool,
  PersonalCodingView,
} from "./contracts";

const VALID_TOOL_STATUSES = new Set(["pending", "streaming", "running", "completed", "error"]);
export type PersonalThreadItem =
  | { kind: "message"; id: string; message: PersonalCodingMessage; grouped: boolean }
  | { kind: "reasoning"; id: string; text: string }
  | {
      kind: "activity-group";
      id: string;
      messages: AgentMessage[];
      richTools: PersonalCodingTool[];
    };

function toActivityMessage(
  msgId: string,
  index: number,
  createdAt: number | undefined,
  tool: PersonalCodingTool,
): AgentMessage {
  const detail =
    tool.title && tool.filePath && tool.filePath !== tool.title
      ? `${tool.title} · ${tool.filePath}`
      : (tool.title ?? tool.filePath);
  return {
    id: `${msgId}:tool:${index}`,
    role: "tool",
    text: "",
    at: createdAt ?? 0,
    activity: {
      name: tool.name,
      status: VALID_TOOL_STATUSES.has(tool.status)
        ? (tool.status as NonNullable<AgentMessage["activity"]>["status"])
        : "completed",
      ...(detail ? { detail } : {}),
      ...(tool.filePath ? { navigation: { path: tool.filePath } } : {}),
    },
  };
}

export function buildPersonalThreadItems(
  messages: readonly PersonalCodingMessage[],
): PersonalThreadItem[] {
  const items: PersonalThreadItem[] = [];
  let pendingTools: AgentMessage[] = [];
  let pendingRich: PersonalCodingTool[] = [];
  let lastRole: PersonalCodingMessage["role"] | undefined;
  const flush = () => {
    if (!pendingTools[0]) return;
    items.push({
      kind: "activity-group",
      id: `activity-group:${pendingTools[0].id}`,
      messages: pendingTools,
      richTools: pendingRich,
    });
    pendingTools = [];
    pendingRich = [];
  };
  for (const msg of messages) {
    if (msg.role === "user") {
      flush();
      items.push({ kind: "message", id: msg.id, message: msg, grouped: lastRole === "user" });
      lastRole = "user";
      continue;
    }
    if (msg.reasoning?.trim()) {
      flush();
      items.push({ kind: "reasoning", id: `${msg.id}:reasoning`, text: msg.reasoning });
    }
    for (const [i, tool] of msg.tools.entries()) {
      pendingTools.push(toActivityMessage(msg.id, i, msg.createdAt, tool));
      if (tool.output || tool.diff || tool.error) pendingRich.push(tool);
    }
    if (msg.text.trim()) {
      const hadTools = pendingTools.length > 0;
      flush();
      items.push({
        kind: "message",
        id: msg.id,
        message: msg,
        grouped: lastRole === "assistant" || hadTools,
      });
      lastRole = "assistant";
    }
  }
  flush();
  return items;
}

export type CodingComposerMode = "build" | "plan";
export type CodingReasoningLevel = "low" | "medium" | "high";
export type PastedCodingImage = { id: string; dataUrl: string; name?: string };
export const toggleCodingMode = (mode: CodingComposerMode): CodingComposerMode =>
  mode === "build" ? "plan" : "build";
export const isCodingModeShortcut = (
  e: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
): boolean => e.key === "Tab" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;

const BUSY_ACTIONS = ["sending", "replying", "undoing", "discarding", "shipping"] as const;
type BusyAction = "idle" | (typeof BUSY_ACTIONS)[number];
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
  const [draft, setDraftRaw] = createSignal(readSessionText(untrack(draftStorageKey)));
  createChangeEffect(
    draftStorageKey,
    (key) => {
      setDraftRaw(readSessionText(key));
    },
    { defer: true },
  );
  const setDraft = (next: string) => {
    setDraftRaw(next);
    writeSessionText(untrack(draftStorageKey), next);
  };
  const cmd = createSettingsAction({ scope: scopeKey, fallbackError: "" });
  const busyAction = (): BusyAction => BUSY_ACTIONS.find((k) => cmd.pending(k)) ?? "idle";

  let [wakeCount, lastWakeProj, lastWokenWs] = [
    0,
    untrack(projectID),
    undefined as string | undefined,
  ];
  const viewQuery = createAsyncRead<PersonalCodingView, { workspaceID: string }>({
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
    onSuccess: (next, sc) => {
      if (next.sessionId && !untrack(selectedSessionID)) setSelectedSessionID(next.sessionId);
      cmd.setError(next.lastError ?? "");
      const pid = untrack(projectID);
      if (pid !== lastWakeProj) [lastWakeProj, wakeCount, lastWokenWs] = [pid, 0, undefined];
      if (!next.available && next.workspaceState === "stopped") {
        if (wakeCount < 1 && sc.workspaceID !== lastWokenWs) {
          [lastWokenWs, wakeCount] = [sc.workspaceID, wakeCount + 1];
          host.onWakeWorkspace?.();
        }
      } else lastWokenWs = undefined;
    },
  });

  const sessionsQuery = createAsyncRead<readonly PersonalCodingSessionSummary[], string>({
    scope: () => {
      const workspaceID = wsID();
      return workspaceID && active() && enabled() ? workspaceID : undefined;
    },
    readSource: (workspaceID) => {
      const pid = projectID();
      return pid && workspaceID
        ? { projectId: pid, scope: "personal-coding" as const, resourceId: workspaceID }
        : null;
    },
    fetch: (workspaceID, signal) => rpc.listPersonalCodingSessions(workspaceID, signal),
    fallbackError: "",
  });

  const view = viewQuery.data;
  const error = () => cmd.error() || viewQuery.error();
  const sessionOpts = () => {
    const id = selectedSessionID();
    return id ? { sessionId: id } : {};
  };
  const applyView = (next: PersonalCodingView) => {
    viewQuery.mutate(next);
    if (next.sessionId) setSelectedSessionID(next.sessionId);
    void sessionsQuery.reload();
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

  return {
    view,
    sessions: () => sessionsQuery.data() ?? [],
    ui,
    patchUi,
    activeToolLabel: createMemo(() => {
      const msgs = view()?.messages ?? [];
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const msg = msgs[i];
        if (msg?.role !== "assistant" || !msg.tools.length) continue;
        const target =
          msg.tools.findLast((tool) => tool.status === "running" || tool.status === "pending") ??
          msg.tools.at(-1);
        if (target) return target.title || target.name;
      }
      return undefined;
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
        images?: Array<{ dataUrl: string; name?: string }> | undefined;
        delivery?: "steer" | "queue" | undefined;
      },
      onFail?: () => void,
    ) =>
      exec(
        async (ws) => {
          patchUi({ shippedResult: null });
          applyView(
            await rpc.sendPersonalCodingPrompt({
              id: ws,
              input: {
                text: item.text,
                mode: item.mode,
                ...sessionOpts(),
                ...(item.reasoning ? { reasoning: item.reasoning } : {}),
                ...(item.files?.length ? { files: item.files } : {}),
                ...(item.images?.length ? { images: item.images } : {}),
                ...(item.delivery ? { delivery: item.delivery } : {}),
              },
            }),
          );
        },
        "sending",
        onFail,
      ),
    revertToMessage: (messageId: string) =>
      exec(async (ws) => {
        patchUi({ activeDiff: null, shippedResult: null });
        applyView(
          await rpc.revertPersonalCoding({
            id: ws,
            input: { ...sessionOpts(), messageId },
          }),
        );
      }, "undoing"),
    renameSession: (sessionId: string, title: string) =>
      exec(async (ws) => {
        applyView(
          await rpc.renamePersonalCodingSession({
            id: ws,
            input: { sessionId, title },
          }),
        );
      }),
    deleteSession: (sessionId: string) =>
      exec(async (ws) => {
        const next = await rpc.deletePersonalCodingSession({
          id: ws,
          input: { sessionId },
        });
        setSelectedSessionID(next.sessionId ?? undefined);
        applyView(next);
      }),
    compactSession: () =>
      exec(async (ws) => {
        applyView(
          await rpc.compactPersonalCodingSession({
            workspaceId: ws,
            options: sessionOpts(),
          }),
        );
      }, "sending"),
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
    submitForm: (run: (ws: string) => Promise<PersonalCodingView>) =>
      exec(async (ws) => applyView(await run(ws)), "replying"),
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
