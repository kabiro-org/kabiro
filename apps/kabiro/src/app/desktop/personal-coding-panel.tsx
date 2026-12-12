import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingPendingForm,
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "../../coding/workspace/contracts";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import {
  cancelPersonalCodingForm,
  diffPersonalCodingFile,
  discardPersonalCoding,
  getPersonalCodingView,
  replyPersonalCodingForm,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  shipPersonalCoding,
  stopPersonalCoding,
  undoPersonalCoding,
} from "../../platform/server-functions/personal-coding";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createChangeEffect, createLiveQuery } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import {
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
} from "./assistant-composer-shared";
import { composerKeyDown, resizeComposer } from "./assistant-interaction";
import { PersonalCodingThread } from "./assistant-thread";
import { startPersonalWorkspaceWithRetry } from "./kabiro-desktop-persistence";
import type { ComposerRequest } from "./kabiro-view-models";
import {
  PersonalCodingChangeReceipt,
  type PersonalCodingFormAnswer,
  PersonalCodingFormCard,
  PersonalCodingQueuedStrip,
} from "../../coding/workspace/personal-coding-form-card";
import { StudioFocusChip } from "./studio-focus-chip";
import {
  type CodingComposerMode,
  isCodingModeShortcut,
  spaceLabelFor,
  toggleCodingMode,
} from "./window-header";

export type StudioQueuedPrompt = {
  text: string;
  mode: CodingComposerMode;
  focus?: StudioFocus | undefined;
};

export type PendingCodingSessionAction =
  | { readonly space: PersonalCodingSpace; readonly kind: "select"; readonly sessionId: string }
  | { readonly space: PersonalCodingSpace; readonly kind: "new" };

export interface PersonalCodingHeaderControls {
  readonly space: () => PersonalCodingSpace;
  readonly sessions: () => readonly PersonalCodingSessionSummary[];
  readonly activeSessionId: () => string | null | undefined;
  readonly activeSessionTitle: () => string | undefined;
  readonly isWorking: () => boolean;
  readonly isAvailable: () => boolean;
  readonly workspaceReady: () => boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNewSession: () => void;
}

type PersonalCodingPanelProps = {
  projectID?: string | undefined;
  workspaceID: string | undefined;
  space?: PersonalCodingSpace | undefined;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  queuedAutoPrompt?: StudioQueuedPrompt | undefined;
  onConsumeAutoPrompt?: (() => void) | undefined;
  pendingSessionAction?: PendingCodingSessionAction | undefined;
  onConsumeSessionAction?: (() => void) | undefined;
  composerRequest?: ComposerRequest | undefined;
  onConsumeComposerRequest?: ((nonce: number) => void) | undefined;
  onHeaderControls?: ((controls: PersonalCodingHeaderControls | undefined) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
};

function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

function buildReadScope(projectID: string | undefined, workspaceID: string) {
  return projectID && workspaceID
    ? { projectId: projectID, scope: "personal-coding" as const, resourceId: workspaceID }
    : null;
}

type BusyAction = "idle" | "sending" | "replying" | "undoing" | "discarding" | "shipping";

type QueuedCodingPrompt = StudioQueuedPrompt & { readonly id: string };

export function PersonalCodingPanel(props: PersonalCodingPanelProps) {
  const space = (): PersonalCodingSpace => props.space ?? "ide";
  const [resolvedWorkspaceID, setResolvedWorkspaceID] = createSignal<string | undefined>(undefined);
  const effectiveWorkspaceID = createMemo(() => props.workspaceID ?? resolvedWorkspaceID());
  const [selectedSessionId, setSelectedSessionId] = createSignal<string | undefined>(undefined);
  const [mode, setMode] = createSignal<"build" | "plan">("build");
  const [draft, setDraft] = createSignal("");
  const [busyAction, setBusyAction] = createSignal<BusyAction>("idle");
  const [queuedBySpace, setQueuedBySpace] = createSignal<
    Partial<Record<PersonalCodingSpace, QueuedCodingPrompt[]>>
  >({});
  const [queueDrainPaused, setQueueDrainPaused] = createSignal(false);
  const [freshScopeKey, setFreshScopeKey] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal("");
  const [diffOpen, setDiffOpen] = createSignal(false);
  const [activeDiff, setActiveDiff] = createSignal<{ path: string; diff: string } | null>(null);
  const [diffLoading, setDiffLoading] = createSignal(false);
  const [shippedResult, setShippedResult] = createSignal<{
    ticketId: string;
    branch: string;
  } | null>(null);

  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let threadRef: HTMLDivElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;
  let autoWakeCount = 0;

  const sessionOptions = () => {
    const sessionId = selectedSessionId();
    return { space: space(), ...(sessionId ? { sessionId } : {}) };
  };

  createChangeEffect(
    () => props.projectID,
    () => {
      setResolvedWorkspaceID(undefined);
      autoWakeCount = 0;
    },
  );

  createChangeEffect(
    () => [effectiveWorkspaceID(), space()] as const,
    ([, nextSpace]) => {
      const pending = untrack(() => props.pendingSessionAction);
      setSelectedSessionId(
        pending?.space === nextSpace && pending.kind === "select" ? pending.sessionId : undefined,
      );
      setDiffOpen(false);
      setActiveDiff(null);
      setShippedResult(null);
      setActionError("");
      setQueueDrainPaused(false);
    },
  );

  const currentScopeKey = createMemo(() => {
    const workspaceID = effectiveWorkspaceID();
    return workspaceID ? `${workspaceID}:${space()}` : null;
  });
  const isConnectionConfirmed = createMemo(
    () => currentScopeKey() !== null && freshScopeKey() === currentScopeKey(),
  );

  // Scoped personal-coding SSE reactivity (never re-fetches on unrelated project lifecycle events).
  const viewQuery = createLiveQuery<
    PersonalCodingView,
    { workspaceID: string; space: PersonalCodingSpace }
  >({
    scope: () => {
      const workspaceID = effectiveWorkspaceID();
      return workspaceID ? { workspaceID, space: space() } : undefined;
    },
    staleCacheKey: ({ workspaceID, space: currentSpace }) =>
      `personal-coding:${workspaceID}:${currentSpace}`,
    readSource: ({ workspaceID }) => buildReadScope(props.projectID, workspaceID),
    fetch: ({ workspaceID, space: currentSpace }, signal) => {
      const sessionId = untrack(selectedSessionId);
      return serverCall(
        getPersonalCodingView({
          data: [workspaceID, { space: currentSpace, ...(sessionId ? { sessionId } : {}) }],
          ...(signal ? { signal } : {}),
        }),
      );
    },
    fallbackError: "",
    formatError: errorText,
    onSuccess: (next, scope) => {
      setFreshScopeKey(`${scope.workspaceID}:${scope.space}`);
      if (next.sessionId && !untrack(selectedSessionId)) setSelectedSessionId(next.sessionId);
      setActionError(next.lastError ?? "");
    },
  });
  const view = viewQuery.data;
  const error = () => actionError() || viewQuery.error();

  async function runAction(task: () => Promise<void>, clearError = false) {
    if (clearError) setActionError("");
    try {
      await task();
    } catch (cause) {
      setActionError(errorText(cause));
    }
  }

  async function runMutating(
    action: Exclude<BusyAction, "idle">,
    task: () => Promise<void>,
    onFailure?: () => void,
  ): Promise<boolean> {
    if (busyAction() !== "idle") return false;
    setBusyAction(action);
    setActionError("");
    try {
      await task();
      return true;
    } catch (cause) {
      setActionError(errorText(cause));
      onFailure?.();
      return false;
    } finally {
      setBusyAction("idle");
    }
  }

  const applyFreshView = (workspaceID: string, next: PersonalCodingView) => {
    viewQuery.mutate(next);
    setFreshScopeKey(`${workspaceID}:${space()}`);
    if (next.sessionId) setSelectedSessionId(next.sessionId);
  };

  const sendPromptNow = (item: StudioQueuedPrompt, onFailure?: () => void) => {
    const workspaceID = effectiveWorkspaceID();
    if (!workspaceID) return Promise.resolve(false);
    return runMutating(
      "sending",
      async () => {
        setShippedResult(null);
        const payload = {
          text: item.text,
          mode: item.mode,
          ...sessionOptions(),
          ...(item.focus ? { studioFocus: item.focus } : {}),
        };
        applyFreshView(
          workspaceID,
          await serverCall(sendPersonalCodingPrompt({ data: [workspaceID, payload] })),
        );
      },
      onFailure,
    );
  };

  function withWorkspace<R>(fallback: R, task: (workspaceID: string) => Promise<R>): Promise<R> {
    const workspaceID = effectiveWorkspaceID();
    return workspaceID ? task(workspaceID) : Promise.resolve(fallback);
  }

  const stop = () =>
    withWorkspace(undefined, (workspaceID) =>
      runAction(async () => {
        viewQuery.mutate(
          await serverCall(stopPersonalCoding({ data: [workspaceID, sessionOptions()] })),
        );
      }),
    );

  const newSession = () =>
    withWorkspace(undefined, (workspaceID) =>
      runAction(async () => {
        setShippedResult(null);
        setQueueDrainPaused(false);
        const next = await serverCall(
          resetPersonalCoding({ data: [workspaceID, { space: space() }] }),
        );
        viewQuery.mutate(next);
        setFreshScopeKey(`${workspaceID}:${space()}`);
        setSelectedSessionId(next.sessionId ?? undefined);
      }, true),
    );

  const undoLast = () =>
    withWorkspace(false, (workspaceID) =>
      runMutating("undoing", async () => {
        viewQuery.mutate(
          await serverCall(undoPersonalCoding({ data: [workspaceID, sessionOptions()] })),
        );
        setActiveDiff(null);
      }),
    );

  const discard = (path?: string) =>
    withWorkspace(false, (workspaceID) =>
      runMutating("discarding", async () => {
        const next = await serverCall(
          discardPersonalCoding({ data: [workspaceID, path, sessionOptions()] }),
        );
        viewQuery.mutate(next);
        if (!path || activeDiff()?.path === path) setActiveDiff(null);
        if ((next.dirtyFiles?.length ?? 0) === 0) setDiffOpen(false);
      }),
    );

  async function openFileDiff(path: string) {
    const workspaceID = effectiveWorkspaceID();
    if (!workspaceID) return;
    if (activeDiff()?.path === path) return setActiveDiff(null);
    setDiffLoading(true);
    try {
      await runAction(async () => {
        setActiveDiff(await serverCall(diffPersonalCodingFile({ data: [workspaceID, path] })));
      });
    } finally {
      setDiffLoading(false);
    }
  }

  const shipToReview = () =>
    withWorkspace(false, (workspaceID) => {
      if ((view()?.dirtyFiles.length ?? 0) === 0) return Promise.resolve(false);
      return runMutating("shipping", async () => {
        const title = view()?.sessionTitle;
        const res = await serverCall(
          shipPersonalCoding({
            data: [workspaceID, { space: space(), ...(title ? { title } : {}) }],
          }),
        );
        setShippedResult({ ticketId: res.ticketId, branch: res.branch });
        setDiffOpen(false);
        setActiveDiff(null);
        await viewQuery.reload();
      });
    });

  const submitForm = (run: (workspaceID: string) => Promise<PersonalCodingView>) =>
    withWorkspace(false, (workspaceID) =>
      runMutating("replying", async () => applyFreshView(workspaceID, await run(workspaceID))),
    );

  const replyForm = (form: PersonalCodingPendingForm, answer: PersonalCodingFormAnswer) =>
    submitForm((workspaceID) =>
      serverCall(
        replyPersonalCodingForm({
          data: [
            workspaceID,
            { space: space(), sessionId: form.sessionId, formID: form.id, answer },
          ],
        }),
      ),
    );

  const cancelForm = (form: PersonalCodingPendingForm, message?: string) =>
    submitForm((workspaceID) =>
      serverCall(
        cancelPersonalCodingForm({
          data: [
            workspaceID,
            {
              space: space(),
              sessionId: form.sessionId,
              formID: form.id,
              ...(message ? { message } : {}),
            },
          ],
        }),
      ),
    );

  const isWorking = () => view()?.state === "working" || busyAction() === "sending";
  const isAvailable = () => Boolean(view()?.available);
  const pendingForm = () => view()?.pendingForm ?? null;
  const messages = () => view()?.messages ?? [];
  const dirtyFiles = () => view()?.dirtyFiles ?? [];
  const sessions = () => view()?.sessions ?? [];
  const queuedPrompts = () => queuedBySpace()[space()] ?? [];
  const activeSessionTitle = createMemo(() => {
    const current = view();
    return (
      current?.sessionTitle?.trim() ||
      current?.sessions.find((s) => s.id === current.sessionId)?.title?.trim() ||
      undefined
    );
  });

  const removeQueuedPrompt = (id: string) => {
    const currentSpace = space();
    setQueueDrainPaused(false);
    setQueuedBySpace((prev) => ({
      ...prev,
      [currentSpace]: (prev[currentSpace] ?? []).filter((item) => item.id !== id),
    }));
  };

  const enqueuePrompt = (item: StudioQueuedPrompt, prepend = false) => {
    const currentSpace = space();
    const entry: QueuedCodingPrompt = { ...item, id: crypto.randomUUID() };
    setQueuedBySpace((prev) => {
      const list = prev[currentSpace] ?? [];
      return { ...prev, [currentSpace]: prepend ? [entry, ...list] : [...list, entry] };
    });
  };

  const canDispatchLive = createMemo(
    () =>
      isConnectionConfirmed() &&
      !viewQuery.loading() &&
      isAvailable() &&
      !isWorking() &&
      !pendingForm() &&
      busyAction() === "idle",
  );

  const dispatchOrQueue = (item: StudioQueuedPrompt, restoreToDraft = false) => {
    setQueueDrainPaused(false);
    if (canDispatchLive() && queuedPrompts().length === 0) {
      return sendPromptNow(item, () => {
        if (restoreToDraft && !untrack(draft).trim()) {
          setDraft(item.text);
          if (textareaRef) {
            textareaRef.value = item.text;
            resizeComposer(textareaRef);
          }
          return;
        }
        setQueueDrainPaused(true);
        enqueuePrompt(item, true);
      });
    }
    enqueuePrompt(item);
    return Promise.resolve(true);
  };

  // Automatically start/wake the Personal Workspace whenever this panel is visible with no
  // resolved workspace yet or with a paused/stopped workspace. Never auto-loop on failed attempts.
  createChangeEffect(
    () => {
      const projectID = props.projectID;
      if (!projectID) return undefined;
      const wsID = effectiveWorkspaceID();
      const current = view();
      if (!wsID) return `${projectID}:resolve`;
      if (current && !current.available && current.workspaceState === "stopped") {
        return `${projectID}:wake:${wsID}`;
      }
      return undefined;
    },
    (key) => {
      if (!key) return;
      if (key.includes(":wake:") && autoWakeCount >= 2) return;
      if (key.includes(":wake:")) autoWakeCount++;
      const projectID = untrack(() => props.projectID);
      if (!projectID) return;
      const controller = new AbortController();
      void startPersonalWorkspaceWithRetry(projectID, {
        signal: controller.signal,
        onWorkspaceID: (workspaceID) => {
          if (!controller.signal.aborted && untrack(() => props.projectID) === projectID) {
            setResolvedWorkspaceID(workspaceID);
          }
        },
      }).then((workspaceID) => {
        if (!controller.signal.aborted && workspaceID) {
          void viewQuery.reload();
        }
      });
      return () => controller.abort();
    },
  );

  // Bounded 3s chained safety-net check while waking/connecting so a missed SSE event self-heals.
  createChangeEffect(
    () => {
      const wsID = effectiveWorkspaceID();
      return wsID && !isAvailable() && view()?.workspaceState !== "failed" ? wsID : undefined;
    },
    (wsID) => {
      if (!wsID) return;
      let canceled = false;
      let attempts = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      const isHidden = () =>
        typeof document !== "undefined" && document.visibilityState === "hidden";
      const scheduleNext = () => {
        if (canceled || attempts >= 60 || untrack(isAvailable) || isHidden()) return;
        clearTimer();
        timer = setTimeout(() => {
          timer = undefined;
          if (canceled || attempts >= 60 || untrack(isAvailable) || isHidden()) return;
          attempts++;
          void viewQuery.reload().finally(scheduleNext);
        }, 3_000);
      };
      scheduleNext();
      const onVisibilityChange = () => {
        if (isHidden()) clearTimer();
        else if (!canceled && !untrack(isAvailable)) void viewQuery.reload().finally(scheduleNext);
      };
      if (typeof document !== "undefined")
        document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        canceled = true;
        clearTimer();
        if (typeof document !== "undefined")
          document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    },
  );

  createChangeEffect(
    () => [props.pendingSessionAction, effectiveWorkspaceID(), space()] as const,
    ([action, workspaceID, currentSpace]) => {
      if (!action || !workspaceID || action.space !== currentSpace) return;
      props.onConsumeSessionAction?.();
      if (action.kind === "new") {
        void newSession();
      } else {
        setSelectedSessionId(action.sessionId);
        setActionError("");
        setQueueDrainPaused(false);
        void viewQuery.reload();
      }
    },
  );

  createChangeEffect(
    () => props.queuedAutoPrompt,
    (incoming) => {
      if (!incoming) return;
      props.onConsumeAutoPrompt?.();
      setMode(incoming.mode);
      void dispatchOrQueue(incoming);
    },
  );
  createChangeEffect(
    () => [space(), canDispatchLive(), queueDrainPaused(), queuedPrompts().length] as const,
    ([currentSpace, ready, paused, count]) => {
      if (!ready || paused || count === 0) return;
      const [next, ...rest] = untrack(() => queuedBySpace()[currentSpace] ?? []);
      if (!next) return;
      setQueuedBySpace((prev) => ({ ...prev, [currentSpace]: rest }));
      setMode(next.mode);
      void sendPromptNow(next, () => {
        setQueueDrainPaused(true);
        setQueuedBySpace((prev) => {
          const current = prev[currentSpace] ?? [];
          if (current.some((item) => item.id === next.id)) return prev;
          return { ...prev, [currentSpace]: [next, ...current] };
        });
      });
    },
  );
  createChangeEffect(
    () => [props.composerRequest, textareaElement()] as const,
    ([request, textarea]) => {
      if (!request || !textarea) return;
      const nextText = request.text;
      if (nextText && (request.replace || !untrack(draft).trim())) {
        setDraft(nextText);
        queueMicrotask(() => {
          resizeComposer(textarea);
          if (request.replace) textarea.setSelectionRange(nextText.length, nextText.length);
        });
      }
      if (request.focus && !textarea.disabled) textarea.focus({ preventScroll: true });
      props.onConsumeComposerRequest?.(request.nonce);
    },
  );
  createEffect(
    () => messages().length,
    () => {
      queueMicrotask(() => {
        if (threadRef) threadRef.scrollTop = threadRef.scrollHeight;
      });
    },
  );

  async function submit(event?: Event) {
    event?.preventDefault();
    const text = draft().trim();
    if (!text) return;
    setDraft("");
    if (textareaRef) {
      textareaRef.value = "";
      resizeComposer(textareaRef);
    }
    await dispatchOrQueue(
      { text, mode: mode(), ...(props.focus ? { focus: props.focus } : {}) },
      true,
    );
  }

  props.onHeaderControls?.({
    space,
    sessions,
    activeSessionId: () => view()?.sessionId,
    activeSessionTitle,
    isWorking,
    isAvailable,
    workspaceReady: () => Boolean(effectiveWorkspaceID()),
    onSelectSession: (id) => {
      setSelectedSessionId(id);
      setActionError("");
      setQueueDrainPaused(false);
      void viewQuery.reload();
    },
    onNewSession: () => void newSession(),
  });
  onCleanup(() => props.onHeaderControls?.(undefined));

  const showChangeReceipt = createMemo(
    () => !isWorking() && !pendingForm() && dirtyFiles().length > 0 && messages().length > 0,
  );

  return (
    <div class="chat-unified-shell flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <PersonalCodingThread
        ref={(el) => {
          threadRef = el;
        }}
        space={space()}
        messages={messages()}
        queuedCount={queuedPrompts().length}
        isAvailable={isAvailable()}
        shippedResult={shippedResult()}
        isWorking={isWorking()}
        onOpenTicket={props.onOpenTicket}
      />

      <PersonalCodingComposer
        space={space()}
        mode={mode()}
        onSelectMode={setMode}
        draft={draft()}
        error={error()}
        isAvailable={isAvailable()}
        isWorking={isWorking()}
        pendingForm={pendingForm()}
        formSubmitting={busyAction() === "replying"}
        queuedPrompts={queuedPrompts()}
        queuePaused={queueDrainPaused()}
        showChangeReceipt={showChangeReceipt()}
        branch={view()?.branch}
        focus={props.focus}
        onClearFocus={props.onClearFocus}
        dirtyFiles={dirtyFiles()}
        canUndoLast={Boolean(view()?.canUndoLast)}
        diffOpen={diffOpen()}
        activeDiff={activeDiff()}
        diffLoading={diffLoading()}
        actionBusy={busyAction() !== "idle"}
        shipping={busyAction() === "shipping"}
        textareaRef={(el) => {
          textareaRef = el;
          setTextareaElement(el);
        }}
        onDraftInput={setDraft}
        onSubmit={(e) => void submit(e)}
        onStop={() => void stop()}
        onReplyForm={(form, answer) => void replyForm(form, answer)}
        onCancelForm={(form, message) => void cancelForm(form, message)}
        onRetryQueue={() => setQueueDrainPaused(false)}
        onRemoveQueued={removeQueuedPrompt}
        onToggleDiff={() => setDiffOpen((v) => !v)}
        onUndoLast={() => void undoLast()}
        onDiscard={(path) => void discard(path)}
        onOpenFileDiff={(path) => void openFileDiff(path)}
        onShipToReview={() => void shipToReview()}
      />
    </div>
  );
}

const CODING_INPUT_SHELL_CLASS = [
  "agent-input-shell pointer-events-auto flex flex-col shrink-0",
  "border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]",
  "transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
  "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0",
  "has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]",
].join(" ");

const CODING_MODE_TRIGGER_CLASS = [
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink",
  "transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard",
  "hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]",
  "data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]",
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
  "[&_svg]:size-3 [&_svg]:text-ink-faint",
].join(" ");

function PersonalCodingComposer(props: {
  space: PersonalCodingSpace;
  mode: CodingComposerMode;
  onSelectMode: (mode: CodingComposerMode) => void;
  draft: string;
  error: string;
  isAvailable: boolean;
  isWorking: boolean;
  pendingForm: PersonalCodingPendingForm | null;
  formSubmitting: boolean;
  queuedPrompts: readonly QueuedCodingPrompt[];
  queuePaused: boolean;
  showChangeReceipt: boolean;
  branch: string | null | undefined;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  textareaRef: (el: HTMLTextAreaElement) => void;
  onDraftInput: (value: string) => void;
  onSubmit: (event?: Event) => void;
  onStop: () => void;
  onReplyForm: (form: PersonalCodingPendingForm, answer: PersonalCodingFormAnswer) => void;
  onCancelForm: (form: PersonalCodingPendingForm, message?: string) => void;
  onRetryQueue: () => void;
  onRemoveQueued: (id: string) => void;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  let composerElement: HTMLTextAreaElement | undefined;
  const modeLabel = () =>
    props.mode === "plan" ? t("desktop.codingModePlan") : t("desktop.codingModeBuild");

  function handleTranscript(transcript: string) {
    const clean = transcript.trim();
    if (!clean) return;
    if (composerElement) {
      props.onDraftInput(insertDictatedText(composerElement, clean));
      resizeComposer(composerElement);
      return;
    }
    const existing = props.draft;
    props.onDraftInput(
      `${existing}${existing.length > 0 && !/[\s\n]$/.test(existing) ? " " : ""}${clean}`,
    );
  }

  return (
    <div class="flex flex-col gap-2 px-3.5 pb-3.5 pt-1">
      <Show when={props.error}>
        {(msg) => (
          <p class="m-0 px-3 py-2 rounded-[8px] border border-line-danger bg-danger-surface text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>

      <Show when={props.pendingForm}>
        {(form) => (
          <PersonalCodingFormCard
            form={form()}
            submitting={props.formSubmitting}
            onReply={(answer) => props.onReplyForm(form(), answer)}
            onCancel={(message) => props.onCancelForm(form(), message)}
          />
        )}
      </Show>

      <Show when={props.showChangeReceipt}>
        <PersonalCodingChangeReceipt
          dirtyFiles={props.dirtyFiles}
          canUndoLast={props.canUndoLast}
          diffOpen={props.diffOpen}
          activeDiff={props.activeDiff}
          diffLoading={props.diffLoading}
          actionBusy={props.actionBusy}
          shipping={props.shipping}
          onToggleDiff={props.onToggleDiff}
          onUndoLast={props.onUndoLast}
          onDiscard={props.onDiscard}
          onOpenFileDiff={props.onOpenFileDiff}
          onShipToReview={props.onShipToReview}
        />
      </Show>

      <Show when={props.queuedPrompts.length > 0}>
        <PersonalCodingQueuedStrip
          items={props.queuedPrompts}
          isAvailable={props.isAvailable}
          paused={props.queuePaused}
          onRetry={props.onRetryQueue}
          onRemove={props.onRemoveQueued}
        />
      </Show>

      <form class={CODING_INPUT_SHELL_CLASS} onSubmit={(e) => props.onSubmit(e)}>
        <Show when={props.focus}>
          {(focus) => (
            <div class="flex items-center gap-1.5 px-3 pt-2.5 pb-0">
              <StudioFocusChip focus={focus()} onClear={props.onClearFocus} />
            </div>
          )}
        </Show>
        <div class="px-3 pt-2.5 pb-1">
          <Textarea
            ref={(el) => {
              composerElement = el;
              props.textareaRef(el);
            }}
            name="message"
            rows={1}
            class={`${COMPOSER_TEXTAREA_CLASS} text-sm`}
            placeholder={
              props.isWorking
                ? t("desktop.queueNextMessagePlaceholder")
                : t(
                    props.mode === "plan"
                      ? "desktop.codingPlanPlaceholder"
                      : "desktop.codingBuildPlaceholder",
                    { space: spaceLabelFor(props.space).toLowerCase() },
                  )
            }
            value={props.draft}
            onValueChange={(value) => {
              props.onDraftInput(value);
              if (composerElement) resizeComposer(composerElement);
            }}
            onKeyDown={(e) => {
              if (isCodingModeShortcut(e)) {
                e.preventDefault();
                props.onSelectMode(toggleCodingMode(props.mode));
                return;
              }
              composerKeyDown(e);
            }}
          />
        </div>
        <div class="flex items-center justify-between gap-2 px-2.5 pb-2 pt-1 min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">
            <Menu>
              <MenuTrigger
                type="button"
                class={CODING_MODE_TRIGGER_CLASS}
                aria-label={t("desktop.codingMode")}
                data-tip={t("desktop.codingModeShiftTabTip")}
                data-tip-speed="quick"
              >
                <span>{modeLabel()}</span>
                <Icon name="chevron" />
              </MenuTrigger>
              <MenuContent
                side="top"
                align="start"
                sideOffset={6}
                class="w-56"
                aria-label={t("desktop.codingMode")}
              >
                <For each={["build", "plan"] as const}>
                  {(option) => (
                    <MenuItem
                      value={option}
                      class="items-start justify-between gap-2 py-1.5"
                      onSelect={() => {
                        if (option !== props.mode) props.onSelectMode(option);
                      }}
                    >
                      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span class="text-xs font-medium leading-tight text-ink">
                          {t(
                            option === "build"
                              ? "desktop.codingModeBuild"
                              : "desktop.codingModePlan",
                          )}
                        </span>
                        <span class="text-[11px] font-normal leading-tight text-ink-faint">
                          {t(
                            option === "build"
                              ? "desktop.codingModeBuildHint"
                              : "desktop.codingModePlanHint",
                          )}
                        </span>
                      </span>
                      <Show when={props.mode === option}>
                        <span
                          class="mt-0.5 inline-grid flex-none place-items-center text-river-deep [&_svg]:size-3.5"
                          aria-hidden="true"
                        >
                          <Icon name="check" />
                        </span>
                      </Show>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
            <Show
              when={props.isAvailable}
              fallback={
                <span class="min-w-0 truncate font-mono text-[11px] text-ink-faint">
                  {t("desktop.workspaceWaking")}
                </span>
              }
            >
              <Show when={props.branch}>
                {(branch) => (
                  <span class="inline-flex min-w-0 max-w-[160px] items-center truncate rounded-xs bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] px-1.5 py-0.5 font-mono text-[11px] leading-tight text-ink-muted">
                    {branch()}
                  </span>
                )}
              </Show>
            </Show>
          </div>
          <div class="composer-actions flex flex-none items-center gap-1.5">
            <VoiceInputButton compact onTranscript={handleTranscript} />
            <Show when={props.isWorking}>
              <Button
                variant="quiet"
                size="xs"
                class="h-8 min-h-8 flex-none px-2.5 [&_svg]:size-3"
                onClick={() => props.onStop()}
              >
                <Icon name="stop" />
                <span>{t("common.stop")}</span>
              </Button>
            </Show>
            <Show when={!props.isWorking || props.draft.trim().length > 0}>
              <button
                type="submit"
                class={COMPOSER_PRIMARY_BUTTON_CLASS}
                disabled={!props.draft.trim()}
                aria-label={t("common.send")}
                data-tip={t("desktop.sendMessage")}
                data-tip-kbd="Enter"
              >
                <Icon name="send" />
                <span class="sr-only">{t("common.send")}</span>
              </button>
            </Show>
          </div>
        </div>
      </form>
    </div>
  );
}
