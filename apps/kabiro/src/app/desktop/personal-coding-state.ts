import { createMemo, createSignal, createStore, untrack } from "solid-js";
import type { PersonalCodingView } from "../../coding/workspace/contracts";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { createAsyncRead } from "../realtime/reads";
import { createSettingsAction } from "../../shared/settings-action";
import { useDraftText } from "./chat-primitives";
import type { DesktopShellContextValue } from "./desktop-space-state";

export type CodingComposerMode = "build" | "plan";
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

export function createPersonalCodingController(
  shell: DesktopShellContextValue,
  active: () => boolean,
) {
  const {
    permissions,
    selectedProjectID: projectID,
    studio,
    personalWorkspaceID: wsID,
    bootstrap,
  } = shell;
  const userID = bootstrap.session.user.id;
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
  const [draft, setDraft] = useDraftText(() => `${userID}:coding:project:${projectID() ?? "none"}`);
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
      return workspaceID && active() && permissions.canDevelopProject()
        ? { workspaceID }
        : undefined;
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
          studio.wakePersonalWorkspace();
        }
      } else lastWokenWs = undefined;
    },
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
    draft,
    setDraft,
    busyAction,
    selectSession(sessionId: string) {
      setSelectedSessionID(sessionId);
      cmd.setError("");
      if (wsID() && active()) void viewQuery.reload();
    },
    sendPrompt: (
      item: { text: string; mode: CodingComposerMode; delivery?: "steer" | "queue" | undefined },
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
                ...(item.delivery ? { delivery: item.delivery } : {}),
              },
            }),
          );
        },
        "sending",
        onFail,
      ),
    newSession: () =>
      exec(async (ws) => {
        patchUi({ shippedResult: null });
        const next = await rpc.resetPersonalCoding({ workspaceId: ws, options: {} });
        setSelectedSessionID(next.sessionId ?? undefined);
        if (active()) applyView(next);
      }),
    stop: () =>
      exec(async (ws) =>
        viewQuery.mutate(await rpc.stopPersonalCoding({ workspaceId: ws, options: sessionOpts() })),
      ),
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
    submitForm: (run: (ws: string) => Promise<PersonalCodingView>) =>
      exec(async (ws) => applyView(await run(ws)), "replying"),
  };
}

export type PersonalCodingController = ReturnType<typeof createPersonalCodingController>;
