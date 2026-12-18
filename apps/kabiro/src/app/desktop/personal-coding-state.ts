import { createMemo, createSignal, createStore, onCleanup, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { PersonalCodingSpace, PersonalCodingView } from "../../coding/workspace/contracts";
import {
  diffPersonalCodingFile,
  discardPersonalCoding,
  getPersonalCodingView,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  shipPersonalCoding,
  stopPersonalCoding,
  undoPersonalCoding,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { createLiveQuery } from "../realtime/reads";
import { createKeyedPromptQueue, setTextareaValue } from "./chat-primitives";
import type { DesktopContext } from "./desktop-space-state";
import type { CodingComposerMode } from "./window-header";

type QueuedCodingItem = {
  readonly id: string;
  readonly text: string;
  readonly mode: CodingComposerMode;
  readonly focus?: StudioFocus | undefined;
  readonly delivery?: "steer" | "queue" | undefined;
};

type BusyAction = "idle" | "sending" | "replying" | "undoing" | "discarding" | "shipping";

type ScopeUi = {
  queueDrainPaused: boolean;
  actionError: string;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  shippedResult: { ticketId: string; branch: string } | null;
};

const emptyScopeUi = (): ScopeUi => ({
  queueDrainPaused: false,
  actionError: "",
  diffOpen: false,
  activeDiff: null,
  diffLoading: false,
  shippedResult: null,
});

const errMsg = (cause: unknown) =>
  plainErrorMessage(cause instanceof Error ? cause.message : String(cause));

export function createPersonalCodingController(
  desktop: DesktopContext,
  activeSpace: () => PersonalCodingSpace | undefined,
) {
  const { signals, permissions, studio } = desktop.core;
  const projectID = () => signals.selectedProjectID();
  const wsID = () => desktop.derived.personalWorkspaceID();
  const space = (): PersonalCodingSpace => activeSpace() ?? "ide";
  const scopePair = createMemo(() => `${wsID() ?? ""}:${activeSpace() ?? ""}`);

  const [sessions, setSessions] = createSignal<Partial<Record<PersonalCodingSpace, string>>>(() => {
    wsID();
    return {};
  });
  const setSession = (s: PersonalCodingSpace, id?: string) =>
    setSessions((prev) => {
      const next = { ...prev };
      if (id) next[s] = id;
      else delete next[s];
      return next;
    });
  const [ui, setUi] = createStore<ScopeUi>(() => {
    scopePair();
    return emptyScopeUi();
  }, emptyScopeUi());
  const patchUi = (partial: Partial<ScopeUi>) => setUi((s) => void Object.assign(s, partial));
  const [mode, setMode] = createSignal<CodingComposerMode>("build");
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  const [busyAction, setBusyAction] = createSignal<BusyAction>("idle");
  const [freshKey, setFreshKey] = createSignal<string | null>(null);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();

  const draftKey = () => `${wsID() ?? "none"}:${space()}`;
  const draft = () => drafts()[draftKey()] ?? "";
  const setDraft = (v: string) => setDrafts((prev) => ({ ...prev, [draftKey()]: v }));
  const isConfirmed = createMemo(() => {
    const [ws, s] = [wsID(), activeSpace()];
    return Boolean(ws && s && freshKey() === `${ws}:${s}`);
  });

  let [wakeCount, lastWakeProj, lastWokenWs] = [
    0,
    untrack(projectID),
    undefined as string | undefined,
  ];
  const viewQuery = createLiveQuery<
    PersonalCodingView,
    { workspaceID: string; space: PersonalCodingSpace }
  >({
    scope: () => {
      const [workspaceID, s] = [wsID(), activeSpace()];
      return workspaceID && s && permissions.canDevelopProject()
        ? { workspaceID, space: s }
        : undefined;
    },
    staleCacheKey: ({ workspaceID, space: s }) => `personal-coding:${workspaceID}:${s}`,
    readSource: ({ workspaceID }) => {
      const pid = projectID();
      return pid && workspaceID
        ? { projectId: pid, scope: "personal-coding" as const, resourceId: workspaceID }
        : null;
    },
    fetch: ({ workspaceID, space: s }, signal) => {
      const sessionId = untrack(() => sessions()[s]);
      return getPersonalCodingView({
        data: [workspaceID, { space: s, ...(sessionId ? { sessionId } : {}) }],
        ...(signal ? { signal } : {}),
      });
    },
    fallbackError: "",
    formatError: errMsg,
    onSuccess: (next, sc) => {
      if (next.sessionId && !untrack(() => sessions()[sc.space]))
        setSession(sc.space, next.sessionId);
      setFreshKey(`${sc.workspaceID}:${sc.space}`);
      patchUi({ actionError: next.lastError ?? "" });
      const pid = untrack(projectID);
      if (pid !== lastWakeProj) [lastWakeProj, wakeCount, lastWokenWs] = [pid, 0, undefined];
      if (!next.available && next.workspaceState === "stopped") {
        if (wakeCount < 1 && sc.workspaceID !== lastWokenWs) {
          lastWokenWs = sc.workspaceID;
          wakeCount += 1;
          studio.wakePersonalWorkspace();
        }
      } else lastWokenWs = undefined;
    },
  });

  const view = viewQuery.data;
  const error = () => ui.actionError || viewQuery.error();
  const sessionOpts = (s = space()) => {
    const id = sessions()[s];
    return { space: s, ...(id ? { sessionId: id } : {}) };
  };
  const applyView = (ws: string, s: PersonalCodingSpace, next: PersonalCodingView) => {
    viewQuery.mutate(next);
    if (next.sessionId) setSession(s, next.sessionId);
    setFreshKey(`${ws}:${s}`);
  };
  async function runTask(
    task: (ws: string) => Promise<void>,
    opts?: { busy?: Exclude<BusyAction, "idle">; clearError?: boolean; onFail?: () => void },
  ) {
    const ws = wsID();
    if (!ws || (opts?.busy && busyAction() !== "idle")) return false;
    if (opts?.busy) setBusyAction(opts.busy);
    if (opts?.busy || opts?.clearError) patchUi({ actionError: "" });
    try {
      await task(ws);
      return true;
    } catch (cause) {
      patchUi({ actionError: errMsg(cause) });
      opts?.onFail?.();
      return false;
    } finally {
      if (opts?.busy) setBusyAction("idle");
    }
  }
  const sendNow = (item: Omit<QueuedCodingItem, "id">, onFail?: () => void) =>
    runTask(
      async (ws) => {
        patchUi({ shippedResult: null });
        const s = space();
        applyView(
          ws,
          s,
          await sendPersonalCodingPrompt({
            data: [
              ws,
              {
                text: item.text,
                mode: item.mode,
                ...sessionOpts(s),
                ...(item.focus ? { studioFocus: item.focus } : {}),
                ...(item.delivery ? { delivery: item.delivery } : {}),
              },
            ],
          }),
        );
      },
      { busy: "sending", ...(onFail ? { onFail } : {}) },
    );

  const isWorking = () => view()?.state === "working" || busyAction() === "sending";
  const isAvailable = () => Boolean(view()?.available);
  const canLive = (working: boolean) =>
    isConfirmed() &&
    isAvailable() &&
    !view()?.pendingForm &&
    busyAction() === "idle" &&
    (working ? isWorking() : !viewQuery.loading() && !isWorking());
  const queueKey = () => `${wsID() ?? "none"}:${space()}:${sessions()[space()] ?? "default"}`;
  const promptQueue = createKeyedPromptQueue<QueuedCodingItem>({
    key: queueKey,
    mode: "one",
    canDrain: () => Boolean(activeSpace()) && canLive(false) && !ui.queueDrainPaused,
    send: ([next]) => {
      if (!next) return Promise.resolve(true);
      setMode(next.mode);
      return sendNow(next);
    },
    onSendFailure: () => patchUi({ queueDrainPaused: true }),
  });

  const requeue = (item: Omit<QueuedCodingItem, "id">) => {
    patchUi({ queueDrainPaused: true });
    promptQueue.enqueue({ ...item, id: crypto.randomUUID() }, true);
  };
  const dispatch = (item: Omit<QueuedCodingItem, "id">, restore = false, forceQueue = false) => {
    patchUi({ queueDrainPaused: false });
    if (!forceQueue && canLive(false) && !promptQueue.items().length)
      return sendNow(item, () => {
        if (restore && !untrack(draft).trim()) {
          setDraft(item.text);
          return setTextareaValue(textareaElement(), item.text);
        }
        requeue(item);
      });
    if (!forceQueue && canLive(true))
      return sendNow({ ...item, delivery: "steer" }, () => requeue(item));
    promptQueue.enqueue({ ...item, id: crypto.randomUUID() });
    return Promise.resolve(true);
  };
  onCleanup(
    studio.registerPromptHandler((incoming) => {
      if (!untrack(activeSpace)) return false;
      setMode(incoming.mode);
      void dispatch(incoming);
      return true;
    }),
  );

  return {
    space,
    view,
    ui,
    patchUi,
    activeToolLabel: createMemo(() => {
      for (const msg of [...(view()?.messages ?? [])].reverse()) {
        if (msg.role !== "assistant" || !msg.tools.length) continue;
        const target =
          [...msg.tools].reverse().find((t) => t.status === "running" || t.status === "pending") ??
          msg.tools.at(-1);
        if (target) return target.title || target.name;
      }
      return undefined;
    }),
    lastError: error,
    composerError: () => (view()?.state === "failed" ? "" : error()),
    isWorking,
    isAvailable,
    workspaceReady: () => Boolean(wsID()),
    queueKey,
    promptQueue,
    mode,
    setMode,
    draft,
    setDraft,
    busyAction,
    textareaElement,
    setTextareaElement,
    selectSession(targetSpace: PersonalCodingSpace, sessionId: string) {
      setSession(targetSpace, sessionId);
      patchUi({ actionError: "", queueDrainPaused: false });
      const ws = wsID();
      if (ws && activeSpace() === targetSpace)
        void viewQuery.reload({ workspaceID: ws, space: targetSpace });
    },
    newSession: (targetSpace: PersonalCodingSpace = space()) =>
      runTask(
        async (ws) => {
          patchUi({ shippedResult: null, queueDrainPaused: false });
          const next = await resetPersonalCoding({ data: [ws, { space: targetSpace }] });
          setSession(targetSpace, next.sessionId ?? undefined);
          if (activeSpace() === targetSpace) applyView(ws, targetSpace, next);
        },
        { clearError: true },
      ),
    stop: () =>
      runTask(async (ws) =>
        viewQuery.mutate(await stopPersonalCoding({ data: [ws, sessionOpts()] })),
      ),
    undoLast: () =>
      runTask(
        async (ws) => {
          viewQuery.mutate(await undoPersonalCoding({ data: [ws, sessionOpts()] }));
          patchUi({ activeDiff: null });
        },
        { busy: "undoing" },
      ),
    discard: (path?: string) =>
      runTask(
        async (ws) => {
          const next = await discardPersonalCoding({ data: [ws, path ?? null, sessionOpts()] });
          viewQuery.mutate(next);
          patchUi({
            ...(!path || ui.activeDiff?.path === path ? { activeDiff: null } : {}),
            ...(!next.dirtyFiles?.length ? { diffOpen: false } : {}),
          });
        },
        { busy: "discarding" },
      ),
    async openFileDiff(path: string) {
      if (ui.activeDiff?.path === path) return patchUi({ activeDiff: null });
      patchUi({ diffLoading: true });
      try {
        await runTask(async (ws) =>
          patchUi({ activeDiff: await diffPersonalCodingFile({ data: [ws, path] }) }),
        );
      } finally {
        patchUi({ diffLoading: false });
      }
    },
    shipToReview: () =>
      !(view()?.dirtyFiles.length ?? 0)
        ? Promise.resolve(false)
        : runTask(
            async (ws) => {
              const title = view()?.sessionTitle;
              const res = await shipPersonalCoding({
                data: [ws, { space: space(), ...(title ? { title } : {}) }],
              });
              patchUi({
                shippedResult: { ticketId: res.ticketId, branch: res.branch },
                diffOpen: false,
                activeDiff: null,
              });
              await viewQuery.reload();
            },
            { busy: "shipping" },
          ),
    submitForm: (run: (ws: string) => Promise<PersonalCodingView>) =>
      runTask(async (ws) => applyView(ws, space(), await run(ws)), { busy: "replying" }),
    async submit(event?: Event, forceQueue = false) {
      event?.preventDefault();
      const text = draft().trim();
      if (!text) return;
      setDraft("");
      setTextareaValue(textareaElement(), "");
      const focus = studio.activeStudioFocus();
      await dispatch({ text, mode: mode(), ...(focus ? { focus } : {}) }, true, forceQueue);
    },
  };
}

export type PersonalCodingController = ReturnType<typeof createPersonalCodingController>;
