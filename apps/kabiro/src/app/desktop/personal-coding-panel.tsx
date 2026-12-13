import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { Change, Ticket } from "../../coding/change/contracts";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingPendingForm,
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "../../coding/workspace/contracts";
import {
  PersonalCodingChangeReceipt,
  type PersonalCodingFormAnswer,
  PersonalCodingQueuedStrip,
} from "../../coding/workspace/personal-coding-form-card";
import { VoiceInputButton } from "../../integrations/voice/client";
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
} from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createChangeEffect, createLiveQuery } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import {
  bindComposerRequestSync,
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  createKeyedPromptQueue,
  dictateIntoTextarea,
} from "./assistant-composer-shared";
import { composerKeyDown, resizeComposer } from "./assistant-interaction";
import { PersonalCodingThread } from "./personal-coding-thread";
import type { ComposerRequest } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { ChatObjectPicker } from "./orchestrator-objects";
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
  delivery?: "steer" | "queue" | undefined;
};

export type PendingCodingSessionAction =
  | { readonly space: PersonalCodingSpace; readonly kind: "select"; readonly sessionId: string }
  | { readonly space: PersonalCodingSpace; readonly kind: "new" };

export interface PersonalCodingHeaderControls {
  readonly space: () => PersonalCodingSpace;
  readonly sessions: () => readonly PersonalCodingSessionSummary[];
  readonly activeSessionId: () => string | null | undefined;
  readonly activeSessionTitle: () => string | undefined;
  readonly branch: () => string | null | undefined;
  readonly activeToolLabel: () => string | undefined;
  readonly dirtyFiles: () => readonly PersonalCodingDirtyFile[];
  readonly sessionFailed: () => boolean;
  readonly lastError: () => string;
  readonly isWorking: () => boolean;
  readonly isAvailable: () => boolean;
  readonly workspaceReady: () => boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNewSession: () => void;
  readonly onStop: () => void;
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
  tickets?: readonly Ticket[] | undefined;
  changes?: readonly Change[] | undefined;
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onOpenThread?: ((ticketID: string) => void) | undefined;
  onOpenCodingSession?: ((space: PersonalCodingSpace, sessionId: string) => void) | undefined;
  onWakeWorkspace?: (() => void) | undefined;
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
  const effectiveWorkspaceID = () => props.workspaceID;
  const [selectedSessionId, setSelectedSessionId] = createSignal<string | undefined>(undefined);
  const [mode, setMode] = createSignal<"build" | "plan">("build");
  const [draftsByScope, setDraftsByScope] = createSignal<Record<string, string>>({});
  const draftScopeKey = () => `${effectiveWorkspaceID() ?? "none"}:${space()}`;
  const draft = () => draftsByScope()[draftScopeKey()] ?? "";
  const setDraft = (value: string) =>
    setDraftsByScope((previous) => ({ ...previous, [draftScopeKey()]: value }));
  const [busyAction, setBusyAction] = createSignal<BusyAction>("idle");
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
  let textareaRef: HTMLTextAreaElement | undefined;
  let autoWakeCount = 0;

  const sessionOptions = () => {
    const sessionId = selectedSessionId();
    return { space: space(), ...(sessionId ? { sessionId } : {}) };
  };

  createChangeEffect(
    () => props.projectID,
    () => {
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
          ...(item.delivery ? { delivery: item.delivery } : {}),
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
  const activeSessionTitle = createMemo(() => {
    const current = view();
    return (
      current?.sessionTitle?.trim() ||
      current?.sessions.find((s) => s.id === current.sessionId)?.title?.trim() ||
      undefined
    );
  });

  const activeToolLabel = createMemo(() => {
    const list = messages();
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (msg?.role !== "assistant" || msg.tools.length === 0) continue;
      const running = [...msg.tools]
        .reverse()
        .find((tool) => tool.status === "running" || tool.status === "pending");
      const target = running ?? msg.tools[msg.tools.length - 1];
      if (target) return target.title || target.name;
    }
    return undefined;
  });

  const canDispatchLive = createMemo(
    () =>
      isConnectionConfirmed() &&
      !viewQuery.loading() &&
      isAvailable() &&
      !isWorking() &&
      !pendingForm() &&
      busyAction() === "idle",
  );

  const canSteerLive = createMemo(
    () =>
      isConnectionConfirmed() &&
      isAvailable() &&
      isWorking() &&
      !pendingForm() &&
      busyAction() === "idle",
  );

  const queueKey = () =>
    `${effectiveWorkspaceID() ?? "none"}:${space()}:${selectedSessionId() ?? "default"}`;

  const promptQueue = createKeyedPromptQueue<QueuedCodingPrompt>({
    key: queueKey,
    canDrain: () => canDispatchLive() && !queueDrainPaused(),
    onDrain: (key, _items, restore) => {
      const [next] = promptQueue.take(1, key);
      if (!next) return;
      setMode(next.mode);
      void sendPromptNow(next, () => {
        setQueueDrainPaused(true);
        restore([next]);
      });
    },
  });

  const removeQueuedPrompt = (id: string) => {
    setQueueDrainPaused(false);
    promptQueue.remove(id);
  };

  const dispatchOrQueue = (
    item: StudioQueuedPrompt,
    restoreToDraft = false,
    forceQueue = false,
  ) => {
    setQueueDrainPaused(false);
    if (!forceQueue && canDispatchLive() && promptQueue.items().length === 0) {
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
        promptQueue.enqueue({ ...item, id: crypto.randomUUID() }, true);
      });
    }
    if (!forceQueue && canSteerLive()) {
      return sendPromptNow({ ...item, delivery: "steer" }, () => {
        setQueueDrainPaused(true);
        promptQueue.enqueue({ ...item, id: crypto.randomUUID() }, true);
      });
    }
    promptQueue.enqueue({ ...item, id: crypto.randomUUID() });
    return Promise.resolve(true);
  };

  // Delegate stopped-workspace wake to the single authoritative studio workspace trigger (capped at 2 auto-wakes).
  createChangeEffect(
    () => {
      const wsID = effectiveWorkspaceID();
      const current = view();
      return wsID && current && !current.available && current.workspaceState === "stopped"
        ? wsID
        : undefined;
    },
    (wsID) => {
      if (!wsID || autoWakeCount >= 2) return;
      autoWakeCount += 1;
      props.onWakeWorkspace?.();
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

  bindComposerRequestSync({
    request: () => props.composerRequest,
    consume: (nonce) => props.onConsumeComposerRequest?.(nonce),
    textarea: textareaElement,
    onApplyText: (nextText, request, textarea) => {
      if (request.replace || !untrack(draft).trim()) {
        setDraft(nextText);
        queueMicrotask(() => {
          resizeComposer(textarea);
          if (request.replace) textarea.setSelectionRange(nextText.length, nextText.length);
        });
      }
    },
  });

  async function submit(event?: Event, forceQueue = false) {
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
      forceQueue,
    );
  }

  props.onHeaderControls?.({
    space,
    sessions,
    activeSessionId: () => view()?.sessionId,
    activeSessionTitle,
    branch: () => view()?.branch,
    activeToolLabel,
    dirtyFiles,
    sessionFailed: () => view()?.state === "failed",
    lastError: error,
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
    onStop: () => void stop(),
  });
  onCleanup(() => props.onHeaderControls?.(undefined));

  const showChangeReceipt = createMemo(
    () => !isWorking() && !pendingForm() && dirtyFiles().length > 0,
  );
  const composerError = () => (view()?.state === "failed" ? "" : error());

  return (
    <div class="chat-unified-shell flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <PersonalCodingThread
        sessionKey={queueKey()}
        space={space()}
        messages={messages()}
        queuedCount={promptQueue.items().length}
        isAvailable={isAvailable()}
        shippedResult={shippedResult()}
        isWorking={isWorking()}
        pendingForm={pendingForm()}
        formSubmitting={busyAction() === "replying"}
        onReplyForm={(form, answer) => void replyForm(form, answer)}
        onCancelForm={(form, message) => void cancelForm(form, message)}
        onOpenTicket={props.onOpenTicket}
      />

      <PersonalCodingComposer
        projectID={props.projectID}
        space={space()}
        mode={mode()}
        onSelectMode={setMode}
        draft={draft()}
        error={composerError()}
        isAvailable={isAvailable()}
        isWorking={isWorking()}
        queuedPrompts={promptQueue.items()}
        queuePaused={queueDrainPaused()}
        showChangeReceipt={showChangeReceipt()}
        focus={props.focus}
        onClearFocus={props.onClearFocus}
        dirtyFiles={dirtyFiles()}
        canUndoLast={Boolean(view()?.canUndoLast)}
        diffOpen={diffOpen()}
        activeDiff={activeDiff()}
        diffLoading={diffLoading()}
        actionBusy={busyAction() !== "idle"}
        shipping={busyAction() === "shipping"}
        tickets={props.tickets ?? []}
        changes={props.changes ?? []}
        runningCodingSessions={props.runningCodingSessions}
        activeSessionId={view()?.sessionId}
        textareaRef={(el) => {
          textareaRef = el;
          setTextareaElement(el);
        }}
        onDraftInput={setDraft}
        onSubmit={(e) => void submit(e, false)}
        onQueueSubmit={() => void submit(undefined, true)}
        onStop={() => void stop()}
        onRetryQueue={() => setQueueDrainPaused(false)}
        onRemoveQueued={removeQueuedPrompt}
        onToggleDiff={() => setDiffOpen((v) => !v)}
        onUndoLast={() => void undoLast()}
        onDiscard={(path) => void discard(path)}
        onOpenFileDiff={(path) => void openFileDiff(path)}
        onShipToReview={() => void shipToReview()}
        onOpenThread={props.onOpenThread}
        onOpenCodingSession={props.onOpenCodingSession}
      />
    </div>
  );
}

const CODING_MODE_TRIGGER_CLASS = [
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink",
  "transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard",
  "hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]",
  "data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]",
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
  "[&_svg]:size-3 [&_svg]:text-ink-faint",
].join(" ");

function PersonalCodingComposer(props: {
  projectID?: string | undefined;
  space: PersonalCodingSpace;
  mode: CodingComposerMode;
  onSelectMode: (mode: CodingComposerMode) => void;
  draft: string;
  error: string;
  isAvailable: boolean;
  isWorking: boolean;
  queuedPrompts: readonly QueuedCodingPrompt[];
  queuePaused: boolean;
  showChangeReceipt: boolean;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  tickets: readonly Ticket[];
  changes: readonly Change[];
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  activeSessionId?: string | null | undefined;
  textareaRef: (el: HTMLTextAreaElement) => void;
  onDraftInput: (value: string) => void;
  onSubmit: (event?: Event) => void;
  onQueueSubmit: () => void;
  onStop: () => void;
  onRetryQueue: () => void;
  onRemoveQueued: (id: string) => void;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
  onOpenThread?: ((ticketID: string) => void) | undefined;
  onOpenCodingSession?: ((space: PersonalCodingSpace, sessionId: string) => void) | undefined;
}) {
  let composerElement: HTMLTextAreaElement | undefined;
  const modeLabel = () => (props.mode === "plan" ? t("desktop.codingModePlan") : t("common.build"));

  return (
    <div class={`${COMPOSER_INPUT_SHELL_BASE_CLASS} overflow-hidden mt-0 mx-2.5 mb-2.5`}>
      <Show when={props.error}>
        {(msg) => (
          <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
            {msg()}
          </p>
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

      <Show when={props.focus}>
        {(focus) => (
          <div class="flex items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_42%,transparent)] px-3 py-1.5">
            <StudioFocusChip focus={focus()} onClear={props.onClearFocus} />
          </div>
        )}
      </Show>

      <form class="flex flex-col" onSubmit={(e) => props.onSubmit(e)}>
        <div class="px-3 pt-2 pb-1">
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
                ? t("desktop.steerPlaceholder")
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
              if (
                e.key === "Enter" &&
                e.altKey &&
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.isComposing &&
                e.keyCode !== 229 &&
                props.isWorking
              ) {
                e.preventDefault();
                props.onQueueSubmit();
                return;
              }
              composerKeyDown(e);
            }}
          />
          <ChatObjectPicker tickets={props.tickets} />
        </div>
        <div class="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5 min-w-0">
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
                          {t(option === "build" ? "common.build" : "desktop.codingModePlan")}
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
            <Show when={!props.isAvailable}>
              <span class="min-w-0 truncate font-sans text-[11px] text-ink-faint">
                {t("desktop.workspaceWaking")}
              </span>
            </Show>
          </div>
          <div class="composer-actions flex flex-none items-center gap-1.5">
            <VoiceInputButton
              compact
              onTranscript={(transcript) =>
                dictateIntoTextarea(composerElement, transcript, {
                  fallback: props.draft,
                  onValue: props.onDraftInput,
                })
              }
            />
            <Show when={props.isWorking}>
              <Button
                variant="quiet"
                size="xs"
                class="h-7 min-h-7 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 flex-none rounded-pill px-2 text-ink-muted hover:border-line-danger hover:text-danger [&_svg]:size-3"
                aria-label={t("common.stop")}
                data-tip={t("common.stop")}
                onClick={() => props.onStop()}
              >
                <Icon name="stop" />
              </Button>
            </Show>
            <Show when={props.isWorking && props.draft.trim().length > 0}>
              <button
                type="button"
                class="inline-flex h-7 max-[760px]:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-pill border border-line-subtle bg-transparent px-2 text-[11px] font-medium text-ink-muted cursor-pointer transition-colors hover:border-line-accent hover:bg-accent/60 hover:text-river-deep"
                aria-label={t("desktop.queueMessageAria")}
                data-tip={t("desktop.queueAfterTurnTip")}
                data-tip-speed="quick"
                onClick={() => props.onQueueSubmit()}
              >
                {t("desktop.queueShort")}
              </button>
            </Show>
            <button
              type="submit"
              class={COMPOSER_PRIMARY_BUTTON_CLASS}
              disabled={!props.draft.trim()}
              aria-label={props.isWorking ? t("desktop.steerMessageAria") : t("common.send")}
              data-tip={props.isWorking ? t("desktop.steerMessageTip") : t("desktop.sendMessage")}
              data-tip-kbd="Enter"
            >
              <Icon name="send" />
              <span class="sr-only">
                {props.isWorking ? t("desktop.steerMessageAria") : t("common.send")}
              </span>
            </button>
          </div>
        </div>
      </form>
      <RunningTasksFooter
        projectID={props.projectID}
        changes={props.changes}
        tickets={props.tickets}
        codingSessions={props.runningCodingSessions}
        excludeCodingSessionId={props.activeSessionId ?? undefined}
        variant="chat"
        onOpenThread={(ticketID) => props.onOpenThread?.(ticketID)}
        onOpenCodingSession={props.onOpenCodingSession}
      />
    </div>
  );
}
