import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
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
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createChangeEffect, createLiveQuery } from "../realtime/reads";
import { Icon } from "../ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import {
  bindComposerRequestSync,
  ComposerFocusStrip,
  ComposerShell,
  createKeyedPromptQueue,
  dictateIntoTextarea,
  UnifiedChatComposer,
} from "./assistant-composer-shared";
import { composerKeyDown, resizeComposer } from "./assistant-interaction";
import { useDesktopWorkspace } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { ChatObjectPicker } from "./orchestrator-objects";
import { PersonalCodingThread } from "./personal-coding-thread";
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
  readonly sessionTitle: () => string | null | undefined;
  readonly branch: () => string | null | undefined;
  readonly activeToolLabel: () => string | undefined;
  readonly sessionFailed: () => boolean;
  readonly lastError: () => string;
  readonly isWorking: () => boolean;
  readonly isAvailable: () => boolean;
  readonly workspaceReady: () => boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNewSession: () => void;
}

type PersonalCodingPanelProps = {
  space?: PersonalCodingSpace | undefined;
  showExpandedSidebar?: boolean | undefined;
  pendingSessionAction?: PendingCodingSessionAction | undefined;
  onConsumeSessionAction?: (() => void) | undefined;
  onHeaderControls?: ((controls: PersonalCodingHeaderControls | undefined) => void) | undefined;
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenCodingSession?: ((space: PersonalCodingSpace, sessionId: string) => void) | undefined;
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

const CODING_MODE_TRIGGER_CLASS = [
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink",
  "transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard",
  "hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]",
  "data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]",
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
  "[&_svg]:size-3 [&_svg]:text-ink-faint",
].join(" ");

export function PersonalCodingPanel(props: PersonalCodingPanelProps) {
  const desktop = useDesktopWorkspace();
  const { signals, board, studio } = desktop.core;
  const { workspaceActions } = desktop.controllers;
  const { composerRequests, spaceActions } = desktop.commands;

  const projectID = () => signals.selectedProjectID();
  const effectiveWorkspaceID = () => desktop.derived.personalWorkspaceID();
  const space = (): PersonalCodingSpace => props.space ?? "ide";
  const focus = () => studio.activeStudioFocus();

  const scopePair = createMemo(() => `${effectiveWorkspaceID() ?? ""}:${space()}`);
  const [selectedSessionId, setSelectedSessionId] = createSignal<string | undefined>(() => {
    scopePair();
    const pending = untrack(() => props.pendingSessionAction);
    return pending?.space === untrack(space) && pending.kind === "select"
      ? pending.sessionId
      : undefined;
  });
  const [mode, setMode] = createSignal<CodingComposerMode>("build");
  const [draftsByScope, setDraftsByScope] = createSignal<Record<string, string>>({});
  const draftScopeKey = () => `${effectiveWorkspaceID() ?? "none"}:${space()}`;
  const draft = () => draftsByScope()[draftScopeKey()] ?? "";
  const setDraft = (value: string) =>
    setDraftsByScope((previous) => ({ ...previous, [draftScopeKey()]: value }));
  const [busyAction, setBusyAction] = createSignal<BusyAction>("idle");
  const [queueDrainPaused, setQueueDrainPaused] = createSignal(() => {
    scopePair();
    return false;
  });
  const [freshScopeKey, setFreshScopeKey] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal(() => {
    scopePair();
    return "";
  });
  const [diffOpen, setDiffOpen] = createSignal(() => {
    scopePair();
    return false;
  });
  const [activeDiff, setActiveDiff] = createSignal<{ path: string; diff: string } | null>(() => {
    scopePair();
    return null;
  });
  const [diffLoading, setDiffLoading] = createSignal(false);
  const [shippedResult, setShippedResult] = createSignal<{
    ticketId: string;
    branch: string;
  } | null>(() => {
    scopePair();
    return null;
  });

  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let textareaRef: HTMLTextAreaElement | undefined;
  let autoWakeCount = 0;

  const sessionOptions = () => {
    const sessionId = selectedSessionId();
    return { space: space(), ...(sessionId ? { sessionId } : {}) };
  };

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
    readSource: ({ workspaceID }) => buildReadScope(projectID(), workspaceID),
    fetch: ({ workspaceID, space: currentSpace }, signal) => {
      const sessionId = untrack(selectedSessionId);
      return getPersonalCodingView({
        data: [workspaceID, { space: currentSpace, ...(sessionId ? { sessionId } : {}) }],
        ...(signal ? { signal } : {}),
      });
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
          await sendPersonalCodingPrompt({ data: [workspaceID, payload] }),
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
        viewQuery.mutate(await stopPersonalCoding({ data: [workspaceID, sessionOptions()] }));
      }),
    );

  const newSession = () =>
    withWorkspace(undefined, (workspaceID) =>
      runAction(async () => {
        setShippedResult(null);
        setQueueDrainPaused(false);
        const next = await resetPersonalCoding({ data: [workspaceID, { space: space() }] });
        viewQuery.mutate(next);
        setFreshScopeKey(`${workspaceID}:${space()}`);
        setSelectedSessionId(next.sessionId ?? undefined);
      }, true),
    );

  const undoLast = () =>
    withWorkspace(false, (workspaceID) =>
      runMutating("undoing", async () => {
        viewQuery.mutate(await undoPersonalCoding({ data: [workspaceID, sessionOptions()] }));
        setActiveDiff(null);
      }),
    );

  const discard = (path?: string) =>
    withWorkspace(false, (workspaceID) =>
      runMutating("discarding", async () => {
        const next = await discardPersonalCoding({
          data: [workspaceID, path ?? null, sessionOptions()],
        });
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
        setActiveDiff(await diffPersonalCodingFile({ data: [workspaceID, path] }));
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
        const res = await shipPersonalCoding({
          data: [workspaceID, { space: space(), ...(title ? { title } : {}) }],
        });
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
      replyPersonalCodingForm({
        data: [workspaceID, { space: space(), sessionId: form.sessionId, formID: form.id, answer }],
      }),
    );

  const cancelForm = (form: PersonalCodingPendingForm, message?: string) =>
    submitForm((workspaceID) =>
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
    );

  const isWorking = () => view()?.state === "working" || busyAction() === "sending";
  const isAvailable = () => Boolean(view()?.available);
  const pendingForm = () => view()?.pendingForm ?? null;
  const messages = () => view()?.messages ?? [];
  const dirtyFiles = () => view()?.dirtyFiles ?? [];
  const sessions = () => view()?.sessions ?? [];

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
    mode: "one",
    canDrain: () => canDispatchLive() && !queueDrainPaused(),
    send: ([next]) => {
      if (!next) return Promise.resolve(true);
      setMode(next.mode);
      return sendPromptNow(next);
    },
    onSendFailure: () => setQueueDrainPaused(true),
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
      const stoppedWsID =
        wsID && current && !current.available && current.workspaceState === "stopped"
          ? wsID
          : undefined;
      return [projectID(), stoppedWsID] as const;
    },
    ([nextProjectID, wsID], prev) => {
      if (!prev || prev[0] !== nextProjectID) autoWakeCount = 0;
      if (!wsID || autoWakeCount >= 2 || (prev && prev[1] === wsID && prev[0] === nextProjectID))
        return;
      autoWakeCount += 1;
      studio.wakePersonalWorkspace();
    },
  );

  createChangeEffect(
    () =>
      [
        props.pendingSessionAction,
        effectiveWorkspaceID(),
        space(),
        studio.studioQueuedPrompt(),
      ] as const,
    ([action, workspaceID, currentSpace, incoming]) => {
      if (action && workspaceID && action.space === currentSpace) {
        props.onConsumeSessionAction?.();
        if (action.kind === "new") {
          void newSession();
        } else {
          setSelectedSessionId(action.sessionId);
          setActionError("");
          setQueueDrainPaused(false);
          void viewQuery.reload();
        }
      }
      if (incoming) {
        studio.setStudioQueuedPrompt(undefined);
        setMode(incoming.mode);
        void dispatchOrQueue(incoming);
      }
    },
  );

  bindComposerRequestSync({
    request: composerRequests.composerRequest,
    consume: composerRequests.consumeComposerRequest,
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
    const currentFocus = focus();
    await dispatchOrQueue(
      { text, mode: mode(), ...(currentFocus ? { focus: currentFocus } : {}) },
      true,
      forceQueue,
    );
  }

  onSettled(() => {
    props.onHeaderControls?.({
      space,
      sessions,
      activeSessionId: () => view()?.sessionId,
      sessionTitle: () => view()?.sessionTitle,
      branch: () => view()?.branch,
      activeToolLabel,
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
    });
    return () => props.onHeaderControls?.(undefined);
  });

  const showChangeReceipt = createMemo(
    () => !isWorking() && !pendingForm() && dirtyFiles().length > 0,
  );
  const composerError = () => (view()?.state === "failed" ? "" : error());
  const modeLabel = () => (mode() === "plan" ? t("desktop.codingModePlan") : t("common.build"));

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
        onOpenTicket={(ticketID) => workspaceActions.selectTicket(ticketID)}
      />

      <ComposerShell>
        <Show when={composerError()}>
          {(msg) => (
            <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
              {msg()}
            </p>
          )}
        </Show>

        <Show when={showChangeReceipt()}>
          <PersonalCodingChangeReceipt
            dirtyFiles={dirtyFiles()}
            inlineDiff={space() !== "ide"}
            canUndoLast={Boolean(view()?.canUndoLast)}
            diffOpen={space() !== "ide" && diffOpen()}
            activeDiff={activeDiff()}
            diffLoading={diffLoading()}
            actionBusy={busyAction() !== "idle"}
            shipping={busyAction() === "shipping"}
            onToggleDiff={() => setDiffOpen((v) => !v)}
            onUndoLast={() => void undoLast()}
            onDiscard={(path) => void discard(path)}
            onOpenFileDiff={(path) => void openFileDiff(path)}
            onShipToReview={() => void shipToReview()}
          />
        </Show>

        <Show when={promptQueue.items().length > 0}>
          <PersonalCodingQueuedStrip
            items={promptQueue.items()}
            isAvailable={isAvailable()}
            paused={queueDrainPaused()}
            onRetry={() => setQueueDrainPaused(false)}
            onRemove={removeQueuedPrompt}
          />
        </Show>

        <ComposerFocusStrip
          focus={focus()}
          onClear={() => studio.setActiveStudioFocus(undefined)}
        />

        <UnifiedChatComposer
          layout="stacked"
          onSubmit={(e) => void submit(e, false)}
          textareaClass="text-sm"
          textareaRef={(el) => {
            textareaRef = el;
            setTextareaElement(el);
          }}
          value={draft()}
          onValueChange={setDraft}
          ariaLabel={t("desktop.messageConversationAria")}
          placeholder={
            isWorking()
              ? t("desktop.steerPlaceholder")
              : t(
                  mode() === "plan"
                    ? "desktop.codingPlanPlaceholder"
                    : "desktop.codingBuildPlaceholder",
                  { space: spaceLabelFor(space()) },
                )
          }
          onKeyDown={(e) => {
            if (isCodingModeShortcut(e)) {
              e.preventDefault();
              setMode(toggleCodingMode(mode()));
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
              isWorking()
            ) {
              e.preventDefault();
              void submit(undefined, true);
              return;
            }
            composerKeyDown(e);
          }}
          afterTextarea={<ChatObjectPicker tickets={board.ticketList()} />}
          toolbarStart={
            <>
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
                          if (option !== mode()) setMode(option);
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
                        <Show when={mode() === option}>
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
              <Show when={!isAvailable()}>
                <span class="min-w-0 truncate font-sans text-[11px] text-ink-faint">
                  {t("desktop.workspaceWaking")}
                </span>
              </Show>
            </>
          }
          onTranscript={(transcript) =>
            dictateIntoTextarea(textareaRef, transcript, {
              fallback: draft(),
              onValue: setDraft,
            })
          }
          showStop={isWorking()}
          stopClass="h-7 min-h-7 flex-none rounded-pill px-2 bg-transparent"
          stopAriaLabel={t("common.stop")}
          onStop={() => void stop()}
          extraActions={
            <Show when={isWorking() && draft().trim().length > 0}>
              <button
                type="button"
                class="inline-flex h-7 max-[760px]:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-pill border border-line-subtle bg-transparent px-2 text-[11px] font-medium text-ink-muted cursor-pointer transition-colors hover:border-line-accent hover:bg-accent/60 hover:text-river-deep"
                aria-label={t("desktop.queueMessageAria")}
                data-tip={t("desktop.queueAfterTurnTip")}
                data-tip-speed="quick"
                onClick={() => void submit(undefined, true)}
              >
                {t("desktop.queueShort")}
              </button>
            </Show>
          }
          submitDisabled={!draft().trim()}
          submitAriaLabel={isWorking() ? t("desktop.steerMessageAria") : t("common.send")}
          submitTip={isWorking() ? t("desktop.steerMessageTip") : t("desktop.sendMessage")}
          submitTipKbd="Enter"
        />

        <RunningTasksFooter
          projectID={projectID()}
          changes={signals.changes()}
          tickets={board.ticketList()}
          codingSessions={props.runningCodingSessions}
          excludeCodingSessionId={view()?.sessionId ?? undefined}
          variant="chat"
          onOpenThread={(ticketID) =>
            void spaceActions.selectChatTarget(
              { kind: "ticket", ticketID },
              { openDock: !props.showExpandedSidebar },
            )
          }
          onOpenCodingSession={props.onOpenCodingSession}
        />
      </ComposerShell>
    </div>
  );
}
