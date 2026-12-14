import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  ChangeAgentActivityGroup,
  MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-components";
import {
  ASSISTANT_BUBBLE_BASE,
  BUBBLE_TIME_CLASS,
  formatChatClock,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
  USER_MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-message-parts";
import type {
  PersonalCodingMessage,
  PersonalCodingPendingForm,
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "../../coding/workspace/contracts";
import {
  PersonalCodingChangeReceipt,
  type PersonalCodingFormAnswer,
  PersonalCodingFormCard,
  PersonalCodingQueuedStrip,
} from "../../coding/workspace/personal-coding-form-card";
import { markdownHTML, streamingMarkdownHTML } from "../../planning/editor/client";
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
import { type TranslationKey, t } from "../i18n/client";
import { createChangeEffect, createLiveQuery } from "../realtime/reads";
import { Icon } from "../ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { ChatObjectPicker } from "./assistant-composer";
import {
  bindComposerRequestSync,
  ChatEmptyState,
  ChatScrollViewport,
  ChatWorkingBubble,
  ComposerFocusStrip,
  ComposerShell,
  composerKeyDown,
  createKeyedPromptQueue,
  dictateIntoTextarea,
  resizeComposer,
  UnifiedChatComposer,
} from "./assistant-composer-shared";
import { buildPersonalThreadItems, type PersonalThreadDisplayItem } from "./assistant-presentation";
import type { DesktopContext } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { StudioFocusChip } from "./studio-focus-chip";
import {
  type CodingComposerMode,
  isCodingModeShortcut,
  spaceIconFor,
  spaceLabelFor,
  toggleCodingMode,
} from "./window-header";

export type StudioQueuedPrompt = {
  text: string;
  mode: CodingComposerMode;
  focus?: StudioFocus | undefined;
  delivery?: "steer" | "queue" | undefined;
};

type BusyAction = "idle" | "sending" | "replying" | "undoing" | "discarding" | "shipping";
type QueuedCodingPrompt = StudioQueuedPrompt & { readonly id: string };

const errorText = (cause: unknown) =>
  plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
const formatEpochClock = (raw: number | undefined): string =>
  raw ? formatChatClock(new Date(raw < 10_000_000_000 ? raw * 1_000 : raw).toISOString()) : "";

const CODING_MODE_TRIGGER_CLASS =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus [&_svg]:size-3 [&_svg]:text-ink-faint";

const CODING_EMPTY_KEYS: Record<PersonalCodingSpace, readonly [TranslationKey, TranslationKey]> = {
  system: ["desktop.codingEmptySystemTitle", "desktop.codingEmptySystemBody"],
  agents: ["desktop.codingEmptyAgentsTitle", "desktop.codingEmptyAgentsBody"],
  ide: ["desktop.codingEmptyIdeTitle", "desktop.codingEmptyIdeBody"],
};

export function createPersonalCodingController(
  desktop: DesktopContext,
  activeSpace: () => PersonalCodingSpace | undefined,
) {
  const { signals, permissions, studio } = desktop.core;
  const projectID = () => signals.selectedProjectID();
  const effectiveWorkspaceID = () => desktop.derived.personalWorkspaceID();
  const space = (): PersonalCodingSpace => activeSpace() ?? "ide";
  const scopePair = createMemo(() => `${effectiveWorkspaceID() ?? ""}:${activeSpace() ?? ""}`);

  const [sessionsBySpace, setSessionsBySpace] = createSignal<
    Partial<Record<PersonalCodingSpace, string>>
  >(() => {
    effectiveWorkspaceID();
    return {};
  });
  const selectedSessionId = () => sessionsBySpace()[space()];
  const setSessionForSpace = (targetSpace: PersonalCodingSpace, id: string | undefined) =>
    setSessionsBySpace((prev) => {
      const next = { ...prev };
      if (id) next[targetSpace] = id;
      else delete next[targetSpace];
      return next;
    });

  // Solid 2.0 derived signals reset automatically on scope change without reset effects.
  const scopeDerived = <T,>(initial: T) =>
    createSignal<T>(() => {
      scopePair();
      return initial;
    });

  const [mode, setMode] = createSignal<CodingComposerMode>("build");
  const [draftsByScope, setDraftsByScope] = createSignal<Record<string, string>>({});
  const [busyAction, setBusyAction] = createSignal<BusyAction>("idle");
  const [freshScopeKey, setFreshScopeKey] = createSignal<string | null>(null);
  const [queueDrainPaused, setQueueDrainPaused] = scopeDerived(false);
  const [actionError, setActionError] = scopeDerived("");
  const [diffOpen, setDiffOpen] = scopeDerived(false);
  const [activeDiff, setActiveDiff] = scopeDerived<{ path: string; diff: string } | null>(null);
  const [diffLoading, setDiffLoading] = scopeDerived(false);
  const [shippedResult, setShippedResult] = scopeDerived<{
    ticketId: string;
    branch: string;
  } | null>(null);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();

  const draftScopeKey = () => `${effectiveWorkspaceID() ?? "none"}:${space()}`;
  const draft = () => draftsByScope()[draftScopeKey()] ?? "";
  const setDraft = (value: string) =>
    setDraftsByScope((prev) => ({ ...prev, [draftScopeKey()]: value }));

  const currentScopeKey = createMemo(() => {
    const ws = effectiveWorkspaceID();
    const s = activeSpace();
    return ws && s ? `${ws}:${s}` : null;
  });
  const isConnectionConfirmed = createMemo(
    () => currentScopeKey() !== null && freshScopeKey() === currentScopeKey(),
  );

  const viewQuery = createLiveQuery<
    PersonalCodingView,
    { workspaceID: string; space: PersonalCodingSpace }
  >({
    scope: () => {
      const workspaceID = effectiveWorkspaceID();
      const s = activeSpace();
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
      const sessionId = untrack(() => sessionsBySpace()[s]);
      return getPersonalCodingView({
        data: [workspaceID, { space: s, ...(sessionId ? { sessionId } : {}) }],
        ...(signal ? { signal } : {}),
      });
    },
    fallbackError: "",
    formatError: errorText,
    onSuccess: (next, scope) => {
      if (next.sessionId && !untrack(() => sessionsBySpace()[scope.space])) {
        setSessionForSpace(scope.space, next.sessionId);
      }
      setFreshScopeKey(`${scope.workspaceID}:${scope.space}`);
      setActionError(next.lastError ?? "");
    },
  });

  const view = viewQuery.data;
  const error = () => actionError() || viewQuery.error();
  const sessionOptions = (targetSpace = space()) => {
    const id = sessionsBySpace()[targetSpace];
    return { space: targetSpace, ...(id ? { sessionId: id } : {}) };
  };

  const withWorkspace = <R,>(fallback: R, task: (ws: string) => Promise<R>): Promise<R> => {
    const ws = effectiveWorkspaceID();
    return ws ? task(ws) : Promise.resolve(fallback);
  };

  async function runMutating(
    action: Exclude<BusyAction, "idle">,
    task: (ws: string) => Promise<void>,
    onFailure?: () => void,
  ): Promise<boolean> {
    if (busyAction() !== "idle") return false;
    return withWorkspace(false, async (ws) => {
      setBusyAction(action);
      setActionError("");
      try {
        await task(ws);
        return true;
      } catch (cause) {
        setActionError(errorText(cause));
        onFailure?.();
        return false;
      } finally {
        setBusyAction("idle");
      }
    });
  }

  const runAction = (task: (ws: string) => Promise<void>, clearError = false) =>
    withWorkspace(undefined, async (ws) => {
      if (clearError) setActionError("");
      try {
        await task(ws);
      } catch (cause) {
        setActionError(errorText(cause));
      }
    });

  const applyFreshView = (
    workspaceID: string,
    targetSpace: PersonalCodingSpace,
    next: PersonalCodingView,
  ) => {
    viewQuery.mutate(next);
    if (next.sessionId) setSessionForSpace(targetSpace, next.sessionId);
    setFreshScopeKey(`${workspaceID}:${targetSpace}`);
  };

  const sendPromptNow = (item: StudioQueuedPrompt, onFailure?: () => void) =>
    runMutating(
      "sending",
      async (ws) => {
        setShippedResult(null);
        const s = space();
        const payload = {
          text: item.text,
          mode: item.mode,
          ...sessionOptions(s),
          ...(item.focus ? { studioFocus: item.focus } : {}),
          ...(item.delivery ? { delivery: item.delivery } : {}),
        };
        applyFreshView(ws, s, await sendPersonalCodingPrompt({ data: [ws, payload] }));
      },
      onFailure,
    );

  const selectSession = (targetSpace: PersonalCodingSpace, sessionId: string) => {
    setSessionForSpace(targetSpace, sessionId);
    setActionError("");
    setQueueDrainPaused(false);
    const ws = effectiveWorkspaceID();
    if (ws && activeSpace() === targetSpace) {
      void viewQuery.reload({ workspaceID: ws, space: targetSpace });
    }
  };

  const newSession = (targetSpace: PersonalCodingSpace = space()) =>
    runAction(async (ws) => {
      setShippedResult(null);
      setQueueDrainPaused(false);
      const next = await resetPersonalCoding({ data: [ws, { space: targetSpace }] });
      setSessionForSpace(targetSpace, next.sessionId ?? undefined);
      if (activeSpace() === targetSpace) {
        viewQuery.mutate(next);
        setFreshScopeKey(`${ws}:${targetSpace}`);
      }
    }, true);

  const isWorking = () => view()?.state === "working" || busyAction() === "sending";
  const isAvailable = () => Boolean(view()?.available);
  const pendingForm = () => view()?.pendingForm ?? null;
  const messages = () => view()?.messages ?? [];
  const dirtyFiles = () => view()?.dirtyFiles ?? [];

  const activeToolLabel = createMemo(() => {
    const list = messages();
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (msg?.role !== "assistant" || msg.tools.length === 0) continue;
      const target =
        [...msg.tools]
          .reverse()
          .find((tool) => tool.status === "running" || tool.status === "pending") ??
        msg.tools.at(-1);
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
    canDrain: () => Boolean(activeSpace()) && canDispatchLive() && !queueDrainPaused(),
    send: ([next]) => {
      if (!next) return Promise.resolve(true);
      setMode(next.mode);
      return sendPromptNow(next);
    },
    onSendFailure: () => setQueueDrainPaused(true),
  });

  const requeueFailed = (item: StudioQueuedPrompt) => {
    setQueueDrainPaused(true);
    promptQueue.enqueue({ ...item, id: crypto.randomUUID() }, true);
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
          const el = textareaElement();
          if (el) {
            el.value = item.text;
            resizeComposer(el);
          }
          return;
        }
        requeueFailed(item);
      });
    }
    if (!forceQueue && canSteerLive())
      return sendPromptNow({ ...item, delivery: "steer" }, () => requeueFailed(item));
    promptQueue.enqueue({ ...item, id: crypto.randomUUID() });
    return Promise.resolve(true);
  };

  let autoWakeCount = 0;
  let lastWakeProject = untrack(projectID);
  let lastWokenWs: string | undefined;
  createChangeEffect(
    () => {
      const wsID = effectiveWorkspaceID();
      const cur = view();
      const stopped = wsID && cur && !cur.available && cur.workspaceState === "stopped" ? wsID : "";
      return [projectID() ?? "", stopped] as const;
    },
    ([nextProject, wsID]) => {
      if (nextProject !== lastWakeProject) {
        lastWakeProject = nextProject || undefined;
        autoWakeCount = 0;
        lastWokenWs = undefined;
      }
      if (!wsID) {
        lastWokenWs = undefined;
        return;
      }
      if (autoWakeCount >= 2 || wsID === lastWokenWs) return;
      lastWokenWs = wsID;
      autoWakeCount += 1;
      studio.wakePersonalWorkspace();
    },
  );

  createEffect(studio.studioQueuedPrompt, (incoming) => {
    if (!incoming || !activeSpace()) return;
    studio.setStudioQueuedPrompt(undefined);
    setMode(incoming.mode);
    void dispatchOrQueue(incoming);
  });

  return {
    space,
    activeSpace,
    view,
    sessions: () => view()?.sessions ?? [],
    activeSessionId: () => view()?.sessionId,
    sessionTitle: () => view()?.sessionTitle,
    branch: () => view()?.branch,
    activeToolLabel,
    sessionFailed: () => view()?.state === "failed",
    lastError: error,
    composerError: () => (view()?.state === "failed" ? "" : error()),
    isWorking,
    isAvailable,
    workspaceReady: () => Boolean(effectiveWorkspaceID()),
    pendingForm,
    messages,
    dirtyFiles,
    queueKey,
    promptQueue,
    mode,
    setMode,
    draft,
    setDraft,
    busyAction,
    queueDrainPaused,
    setQueueDrainPaused,
    diffOpen,
    setDiffOpen,
    activeDiff,
    diffLoading,
    shippedResult,
    textareaElement,
    setTextareaElement,
    selectSession,
    newSession,
    stop: () =>
      runAction(async (ws) =>
        viewQuery.mutate(await stopPersonalCoding({ data: [ws, sessionOptions()] })),
      ),
    undoLast: () =>
      runMutating("undoing", async (ws) => {
        viewQuery.mutate(await undoPersonalCoding({ data: [ws, sessionOptions()] }));
        setActiveDiff(null);
      }),
    discard: (path?: string) =>
      runMutating("discarding", async (ws) => {
        const next = await discardPersonalCoding({ data: [ws, path ?? null, sessionOptions()] });
        viewQuery.mutate(next);
        if (!path || activeDiff()?.path === path) setActiveDiff(null);
        if ((next.dirtyFiles?.length ?? 0) === 0) setDiffOpen(false);
      }),
    async openFileDiff(path: string) {
      if (activeDiff()?.path === path) return setActiveDiff(null);
      setDiffLoading(true);
      try {
        await runAction(async (ws) => {
          setActiveDiff(await diffPersonalCodingFile({ data: [ws, path] }));
        });
      } finally {
        setDiffLoading(false);
      }
    },
    shipToReview: () =>
      (view()?.dirtyFiles.length ?? 0) === 0
        ? Promise.resolve(false)
        : runMutating("shipping", async (ws) => {
            const title = view()?.sessionTitle;
            const res = await shipPersonalCoding({
              data: [ws, { space: space(), ...(title ? { title } : {}) }],
            });
            setShippedResult({ ticketId: res.ticketId, branch: res.branch });
            setDiffOpen(false);
            setActiveDiff(null);
            await viewQuery.reload();
          }),
    submitForm: (run: (ws: string) => Promise<PersonalCodingView>) =>
      runMutating("replying", async (ws) => applyFreshView(ws, space(), await run(ws))),
    async submit(event?: Event, forceQueue = false) {
      event?.preventDefault();
      const text = draft().trim();
      if (!text) return;
      setDraft("");
      const el = textareaElement();
      if (el) {
        el.value = "";
        resizeComposer(el);
      }
      const currentFocus = studio.activeStudioFocus();
      await dispatchOrQueue(
        { text, mode: mode(), ...(currentFocus ? { focus: currentFocus } : {}) },
        true,
        forceQueue,
      );
    },
  };
}

export type PersonalCodingController = ReturnType<typeof createPersonalCodingController>;

function PersonalCodingThread(props: {
  sessionKey: string;
  space: PersonalCodingSpace;
  messages: readonly PersonalCodingMessage[];
  queuedCount: number;
  isAvailable: boolean;
  shippedResult: { ticketId: string; branch: string } | null;
  isWorking: boolean;
  pendingForm: PersonalCodingPendingForm | null;
  formSubmitting: boolean;
  onReplyForm: (form: PersonalCodingPendingForm, answer: PersonalCodingFormAnswer) => void;
  onCancelForm: (form: PersonalCodingPendingForm, message?: string) => void;
  onOpenTicket: (ticketID: string) => void;
}) {
  const emptyKeys = () => CODING_EMPTY_KEYS[props.space];
  const hasQueuedWhileWaking = () => props.queuedCount > 0 && !props.isAvailable;
  const hasActiveToolStep = createMemo(() => {
    const last = props.messages.at(-1);
    return Boolean(
      last?.role === "assistant" &&
        last.tools.some((tool) => tool.status === "running" || tool.status === "pending"),
    );
  });
  const displayItems = createMemo(() => buildPersonalThreadItems(props.messages));
  const statusBubbleKey = (): TranslationKey | undefined =>
    hasQueuedWhileWaking() && !props.isWorking
      ? "desktop.workspaceWaking"
      : props.isWorking && !hasActiveToolStep()
        ? "desktop.workspaceWorking"
        : undefined;

  return (
    <ChatScrollViewport resetKey={props.sessionKey} itemCount={props.messages.length}>
      <Show when={props.shippedResult}>
        {(shipped) => (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-surface px-3 py-1.5 text-xs text-[var(--color-success)]">
            <span class="font-medium">
              {t("desktop.workspaceShippedReview")} ({shipped().branch})
            </span>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
              onClick={() => props.onOpenTicket(shipped().ticketId)}
            >
              {t("desktop.openTicket")} →
            </button>
          </div>
        )}
      </Show>

      <Show
        when={props.messages.length > 0 || hasQueuedWhileWaking() || Boolean(props.pendingForm)}
        fallback={
          <ChatEmptyState
            icon={spaceIconFor(props.space)}
            title={t(emptyKeys()[0])}
            body={t(emptyKeys()[1])}
          />
        }
      >
        <For each={displayItems()} keyed={(item) => item.id}>
          {(item) => (
            <Show
              when={(() => {
                const cur = item();
                return cur.kind === "message" ? cur : undefined;
              })()}
              fallback={
                <div class="mt-1.5 w-full min-w-0">
                  <ChangeAgentActivityGroup
                    messages={
                      (item() as Extract<PersonalThreadDisplayItem, { kind: "activity-group" }>)
                        .messages
                    }
                    stopped={!props.isWorking}
                  />
                </div>
              }
            >
              {(entry) => {
                const msg = () => entry().message;
                const text = createMemo(() => msg().text);
                const html = createMemo(() =>
                  props.isWorking &&
                  msg().role === "assistant" &&
                  displayItems().at(-1)?.id === entry().id
                    ? streamingMarkdownHTML(text())
                    : markdownHTML(text()),
                );
                const clock = () => formatEpochClock(msg().createdAt);
                const isUser = () => msg().role === "user";
                const timeBadge = () => (
                  <Show when={clock()}>
                    {(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}
                  </Show>
                );
                return (
                  <article
                    class={`${isUser() ? USER_BUBBLE_BASE : ASSISTANT_BUBBLE_BASE}${entry().grouped ? (isUser() ? " mt-0.5" : " mt-1") : " mt-2.5"}`}
                    title={clock() || undefined}
                  >
                    <Show
                      when={isUser()}
                      fallback={
                        <>
                          <div class={MARKDOWN_BODY_CLASS} innerHTML={html()} />
                          {timeBadge()}
                        </>
                      }
                    >
                      <div class={USER_BUBBLE_SURFACE}>
                        <Show when={msg().studioFocus}>
                          {(focus) => <StudioFocusChip focus={focus()} inline />}
                        </Show>
                        <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={html()} />
                        {timeBadge()}
                      </div>
                    </Show>
                    <MessageCopy text={text()} scope={msg().id} user={isUser()} />
                  </article>
                );
              }}
            </Show>
          )}
        </For>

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

        <Show when={statusBubbleKey()}>{(key) => <ChatWorkingBubble label={t(key())} />}</Show>
      </Show>
    </ChatScrollViewport>
  );
}

export function PersonalCodingPanel(props: {
  desktop: DesktopContext;
  controller: PersonalCodingController;
  showExpandedSidebar?: boolean | undefined;
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenCodingSession?: ((space: PersonalCodingSpace, sessionId: string) => void) | undefined;
}) {
  const { signals, board, studio } = props.desktop.core;
  const { workspaceActions } = props.desktop.controllers;
  const { composerRequests, spaceActions } = props.desktop.commands;
  const c = props.controller;

  bindComposerRequestSync({
    request: composerRequests.composerRequest,
    consume: composerRequests.consumeComposerRequest,
    textarea: c.textareaElement,
    onApplyText: (nextText, request, textarea) => {
      if (request.replace || !untrack(c.draft).trim()) {
        c.setDraft(nextText);
        queueMicrotask(() => {
          resizeComposer(textarea);
          if (request.replace) textarea.setSelectionRange(nextText.length, nextText.length);
        });
      }
    },
  });

  return (
    <div class="chat-unified-shell flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <PersonalCodingThread
        sessionKey={c.queueKey()}
        space={c.space()}
        messages={c.messages()}
        queuedCount={c.promptQueue.items().length}
        isAvailable={c.isAvailable()}
        shippedResult={c.shippedResult()}
        isWorking={c.isWorking()}
        pendingForm={c.pendingForm()}
        formSubmitting={c.busyAction() === "replying"}
        onReplyForm={(form, answer) =>
          void c.submitForm((ws) =>
            replyPersonalCodingForm({
              data: [ws, { space: c.space(), sessionId: form.sessionId, formID: form.id, answer }],
            }),
          )
        }
        onCancelForm={(form, message) =>
          void c.submitForm((ws) =>
            cancelPersonalCodingForm({
              data: [
                ws,
                {
                  space: c.space(),
                  sessionId: form.sessionId,
                  formID: form.id,
                  ...(message ? { message } : {}),
                },
              ],
            }),
          )
        }
        onOpenTicket={(ticketID) => workspaceActions.selectTicket(ticketID)}
      />

      <ComposerShell>
        <Show when={c.composerError()}>
          {(msg) => (
            <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
              {msg()}
            </p>
          )}
        </Show>

        <Show when={!c.isWorking() && !c.pendingForm() && c.dirtyFiles().length > 0}>
          <PersonalCodingChangeReceipt
            dirtyFiles={c.dirtyFiles()}
            inlineDiff={c.space() !== "ide"}
            canUndoLast={Boolean(c.view()?.canUndoLast)}
            diffOpen={c.space() !== "ide" && c.diffOpen()}
            activeDiff={c.activeDiff()}
            diffLoading={c.diffLoading()}
            actionBusy={c.busyAction() !== "idle"}
            shipping={c.busyAction() === "shipping"}
            onToggleDiff={() => c.setDiffOpen((open) => !open)}
            onUndoLast={() => void c.undoLast()}
            onDiscard={(path) => void c.discard(path)}
            onOpenFileDiff={(path) => void c.openFileDiff(path)}
            onShipToReview={() => void c.shipToReview()}
          />
        </Show>

        <Show when={c.promptQueue.items().length > 0}>
          <PersonalCodingQueuedStrip
            items={c.promptQueue.items()}
            isAvailable={c.isAvailable()}
            paused={c.queueDrainPaused()}
            onRetry={() => c.setQueueDrainPaused(false)}
            onRemove={(id) => {
              c.setQueueDrainPaused(false);
              c.promptQueue.remove(id);
            }}
          />
        </Show>

        <ComposerFocusStrip
          focus={studio.activeStudioFocus()}
          onClear={() => studio.setActiveStudioFocus(undefined)}
        />

        <UnifiedChatComposer
          layout="stacked"
          onSubmit={(e) => void c.submit(e, false)}
          textareaClass="text-sm"
          textareaRef={c.setTextareaElement}
          value={c.draft()}
          onValueChange={c.setDraft}
          ariaLabel={t("desktop.messageConversationAria")}
          placeholder={
            c.isWorking()
              ? t("desktop.steerPlaceholder")
              : t(
                  c.mode() === "plan"
                    ? "desktop.codingPlanPlaceholder"
                    : "desktop.codingBuildPlaceholder",
                  { space: spaceLabelFor(c.space()) },
                )
          }
          onKeyDown={(e) => {
            if (isCodingModeShortcut(e)) {
              e.preventDefault();
              c.setMode(toggleCodingMode(c.mode()));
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
              c.isWorking()
            ) {
              e.preventDefault();
              void c.submit(undefined, true);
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
                  <span>{t(c.mode() === "plan" ? "desktop.codingModePlan" : "common.build")}</span>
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
                        onSelect={() => option !== c.mode() && c.setMode(option)}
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
                        <Show when={c.mode() === option}>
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
              <Show when={!c.isAvailable()}>
                <span class="min-w-0 truncate font-sans text-[11px] text-ink-faint">
                  {t("desktop.workspaceWaking")}
                </span>
              </Show>
            </>
          }
          onTranscript={(transcript) =>
            dictateIntoTextarea(c.textareaElement(), transcript, {
              fallback: c.draft(),
              onValue: c.setDraft,
            })
          }
          showStop={c.isWorking()}
          stopClass="h-7 min-h-7 flex-none rounded-pill px-2 bg-transparent"
          stopAriaLabel={t("common.stop")}
          onStop={() => void c.stop()}
          extraActions={
            <Show when={c.isWorking() && c.draft().trim().length > 0}>
              <button
                type="button"
                class="inline-flex h-7 max-[760px]:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-pill border border-line-subtle bg-transparent px-2 text-[11px] font-medium text-ink-muted cursor-pointer transition-colors hover:border-line-accent hover:bg-accent/60 hover:text-river-deep"
                aria-label={t("desktop.queueMessageAria")}
                data-tip={t("desktop.queueAfterTurnTip")}
                data-tip-speed="quick"
                onClick={() => void c.submit(undefined, true)}
              >
                {t("desktop.queueShort")}
              </button>
            </Show>
          }
          submitDisabled={!c.draft().trim()}
          submitAriaLabel={t(c.isWorking() ? "desktop.steerMessageAria" : "common.send")}
          submitTip={t(c.isWorking() ? "desktop.steerMessageTip" : "desktop.sendMessage")}
          submitTipKbd="Enter"
        />

        <RunningTasksFooter
          projectID={signals.selectedProjectID()}
          changes={signals.changes()}
          tickets={board.ticketList()}
          codingSessions={props.runningCodingSessions}
          excludeCodingSessionId={c.view()?.sessionId ?? undefined}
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
