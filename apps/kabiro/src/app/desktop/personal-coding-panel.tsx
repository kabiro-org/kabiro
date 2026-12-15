import { createEffect, createMemo, createSignal, createStore, For, Show, untrack } from "solid-js";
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
import type { PersonalCodingSpace, PersonalCodingView } from "../../coding/workspace/contracts";
import {
  PersonalCodingChangeReceipt,
  PersonalCodingFormCard,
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
import { buildPersonalThreadItems, type PersonalThreadDisplayItem } from "./assistant-presentation";
import {
  bindComposerRequestSync,
  ChatEmptyState,
  ChatObjectPicker,
  ChatScrollViewport,
  ChatWorkingBubble,
  ComposerFocusStrip,
  composerKeyDown,
  createKeyedPromptQueue,
  dictateIntoTextarea,
  QueuedMessagesStrip,
  resizeComposer,
  UnifiedChatComposer,
} from "./chat-primitives";
import { type DesktopContext, useDesktopWorkspace } from "./desktop-space-state";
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

const CODING_EMPTY_KEYS: Record<PersonalCodingSpace, readonly [TranslationKey, TranslationKey]> = {
  system: ["desktop.codingEmptySystemTitle", "desktop.codingEmptySystemBody"],
  agents: ["desktop.codingEmptyAgentsTitle", "desktop.codingEmptyAgentsBody"],
  ide: ["desktop.codingEmptyIdeTitle", "desktop.codingEmptyIdeBody"],
};

type ScopeUiState = {
  queueDrainPaused: boolean;
  actionError: string;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  shippedResult: { ticketId: string; branch: string } | null;
};
const initialScopeUi = (): ScopeUiState => ({
  queueDrainPaused: false,
  actionError: "",
  diffOpen: false,
  activeDiff: null,
  diffLoading: false,
  shippedResult: null,
});

export function createPersonalCodingController(
  desktop: DesktopContext,
  activeSpace: () => PersonalCodingSpace | undefined,
) {
  const { signals, permissions, studio } = desktop.core;
  const projectID = () => signals.selectedProjectID();
  const wsID = () => desktop.derived.personalWorkspaceID();
  const space = (): PersonalCodingSpace => activeSpace() ?? "ide";
  const scopePair = createMemo(() => `${wsID() ?? ""}:${activeSpace() ?? ""}`);

  const [sessionsBySpace, setSessionsBySpace] = createSignal<
    Partial<Record<PersonalCodingSpace, string>>
  >(() => {
    wsID();
    return {};
  });
  const setSessionForSpace = (s: PersonalCodingSpace, id: string | undefined) =>
    setSessionsBySpace((prev) => {
      const next = { ...prev };
      if (id) next[s] = id;
      else delete next[s];
      return next;
    });

  const [ui, setUi] = createStore<ScopeUiState>(() => {
    scopePair();
    return initialScopeUi();
  }, initialScopeUi());
  const [mode, setMode] = createSignal<CodingComposerMode>("build");
  const [draftsByScope, setDraftsByScope] = createSignal<Record<string, string>>({});
  const [busyAction, setBusyAction] = createSignal<BusyAction>("idle");
  const [freshScopeKey, setFreshScopeKey] = createSignal<string | null>(null);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();

  const draftScopeKey = () => `${wsID() ?? "none"}:${space()}`;
  const draft = () => draftsByScope()[draftScopeKey()] ?? "";
  const setDraft = (value: string) =>
    setDraftsByScope((prev) => ({ ...prev, [draftScopeKey()]: value }));

  const currentScopeKey = createMemo(() => {
    const ws = wsID();
    const s = activeSpace();
    return ws && s ? `${ws}:${s}` : null;
  });
  const isConfirmed = createMemo(
    () => currentScopeKey() !== null && freshScopeKey() === currentScopeKey(),
  );

  const viewQuery = createLiveQuery<
    PersonalCodingView,
    { workspaceID: string; space: PersonalCodingSpace }
  >({
    scope: () => {
      const workspaceID = wsID();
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
      if (next.sessionId && !untrack(() => sessionsBySpace()[scope.space]))
        setSessionForSpace(scope.space, next.sessionId);
      setFreshScopeKey(`${scope.workspaceID}:${scope.space}`);
      setUi((s) => {
        s.actionError = next.lastError ?? "";
      });
    },
  });

  const view = viewQuery.data;
  const error = () => ui.actionError || viewQuery.error();
  const sessionOpts = (s = space()) => {
    const id = sessionsBySpace()[s];
    return { space: s, ...(id ? { sessionId: id } : {}) };
  };
  const applyFreshView = (ws: string, s: PersonalCodingSpace, next: PersonalCodingView) => {
    viewQuery.mutate(next);
    if (next.sessionId) setSessionForSpace(s, next.sessionId);
    setFreshScopeKey(`${ws}:${s}`);
  };
  async function runMutating(
    action: Exclude<BusyAction, "idle">,
    task: (ws: string) => Promise<void>,
    onFailure?: () => void,
  ): Promise<boolean> {
    const ws = wsID();
    if (!ws || busyAction() !== "idle") return false;
    setBusyAction(action);
    setUi((s) => {
      s.actionError = "";
    });
    try {
      await task(ws);
      return true;
    } catch (cause) {
      setUi((s) => {
        s.actionError = errorText(cause);
      });
      onFailure?.();
      return false;
    } finally {
      setBusyAction("idle");
    }
  }
  const runAction = async (task: (ws: string) => Promise<void>, clearError = false) => {
    const ws = wsID();
    if (!ws) return;
    if (clearError)
      setUi((s) => {
        s.actionError = "";
      });
    try {
      await task(ws);
    } catch (cause) {
      setUi((s) => {
        s.actionError = errorText(cause);
      });
    }
  };

  const sendPromptNow = (item: StudioQueuedPrompt, onFailure?: () => void) =>
    runMutating(
      "sending",
      async (ws) => {
        setUi((s) => {
          s.shippedResult = null;
        });
        const s = space();
        applyFreshView(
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
      onFailure,
    );

  const isWorking = () => view()?.state === "working" || busyAction() === "sending";
  const isAvailable = () => Boolean(view()?.available);
  const activeToolLabel = createMemo(() => {
    const list = view()?.messages ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (msg?.role !== "assistant" || !msg.tools.length) continue;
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
      isConfirmed() &&
      !viewQuery.loading() &&
      isAvailable() &&
      !isWorking() &&
      !view()?.pendingForm &&
      busyAction() === "idle",
  );
  const canSteerLive = createMemo(
    () =>
      isConfirmed() &&
      isAvailable() &&
      isWorking() &&
      !view()?.pendingForm &&
      busyAction() === "idle",
  );

  const queueKey = () =>
    `${wsID() ?? "none"}:${space()}:${sessionsBySpace()[space()] ?? "default"}`;
  const promptQueue = createKeyedPromptQueue<QueuedCodingPrompt>({
    key: queueKey,
    mode: "one",
    canDrain: () => Boolean(activeSpace()) && canDispatchLive() && !ui.queueDrainPaused,
    send: ([next]) => {
      if (!next) return Promise.resolve(true);
      setMode(next.mode);
      return sendPromptNow(next);
    },
    onSendFailure: () =>
      setUi((s) => {
        s.queueDrainPaused = true;
      }),
  });

  const requeueFailed = (item: StudioQueuedPrompt) => {
    setUi((s) => {
      s.queueDrainPaused = true;
    });
    promptQueue.enqueue({ ...item, id: crypto.randomUUID() }, true);
  };
  const dispatchOrQueue = (
    item: StudioQueuedPrompt,
    restoreToDraft = false,
    forceQueue = false,
  ) => {
    setUi((s) => {
      s.queueDrainPaused = false;
    });
    if (!forceQueue && canDispatchLive() && !promptQueue.items().length) {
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
      const ws = wsID();
      const cur = view();
      return [
        projectID() ?? "",
        ws && cur && !cur.available && cur.workspaceState === "stopped" ? ws : "",
      ] as const;
    },
    ([nextProject, ws]) => {
      if (nextProject !== lastWakeProject) {
        lastWakeProject = nextProject || undefined;
        autoWakeCount = 0;
        lastWokenWs = undefined;
      }
      if (!ws) {
        lastWokenWs = undefined;
        return;
      }
      if (autoWakeCount >= 2 || ws === lastWokenWs) return;
      lastWokenWs = ws;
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
    view,
    ui,
    setUi,
    activeToolLabel,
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
      setSessionForSpace(targetSpace, sessionId);
      setUi((s) => {
        s.actionError = "";
        s.queueDrainPaused = false;
      });
      const ws = wsID();
      if (ws && activeSpace() === targetSpace)
        void viewQuery.reload({ workspaceID: ws, space: targetSpace });
    },
    newSession: (targetSpace: PersonalCodingSpace = space()) =>
      runAction(async (ws) => {
        setUi((s) => {
          s.shippedResult = null;
          s.queueDrainPaused = false;
        });
        const next = await resetPersonalCoding({ data: [ws, { space: targetSpace }] });
        setSessionForSpace(targetSpace, next.sessionId ?? undefined);
        if (activeSpace() === targetSpace) {
          viewQuery.mutate(next);
          setFreshScopeKey(`${ws}:${targetSpace}`);
        }
      }, true),
    stop: () =>
      runAction(async (ws) =>
        viewQuery.mutate(await stopPersonalCoding({ data: [ws, sessionOpts()] })),
      ),
    undoLast: () =>
      runMutating("undoing", async (ws) => {
        viewQuery.mutate(await undoPersonalCoding({ data: [ws, sessionOpts()] }));
        setUi((s) => {
          s.activeDiff = null;
        });
      }),
    discard: (path?: string) =>
      runMutating("discarding", async (ws) => {
        const next = await discardPersonalCoding({ data: [ws, path ?? null, sessionOpts()] });
        viewQuery.mutate(next);
        setUi((s) => {
          if (!path || s.activeDiff?.path === path) s.activeDiff = null;
          if (!next.dirtyFiles?.length) s.diffOpen = false;
        });
      }),
    async openFileDiff(path: string) {
      if (ui.activeDiff?.path === path)
        return setUi((s) => {
          s.activeDiff = null;
        });
      setUi((s) => {
        s.diffLoading = true;
      });
      try {
        await runAction(async (ws) => {
          const next = await diffPersonalCodingFile({ data: [ws, path] });
          setUi((s) => {
            s.activeDiff = next;
          });
        });
      } finally {
        setUi((s) => {
          s.diffLoading = false;
        });
      }
    },
    shipToReview: () =>
      !(view()?.dirtyFiles.length ?? 0)
        ? Promise.resolve(false)
        : runMutating("shipping", async (ws) => {
            const title = view()?.sessionTitle;
            const res = await shipPersonalCoding({
              data: [ws, { space: space(), ...(title ? { title } : {}) }],
            });
            setUi((s) => {
              s.shippedResult = { ticketId: res.ticketId, branch: res.branch };
              s.diffOpen = false;
              s.activeDiff = null;
            });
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
      const focus = studio.activeStudioFocus();
      await dispatchOrQueue({ text, mode: mode(), ...(focus ? { focus } : {}) }, true, forceQueue);
    },
  };
}

export type PersonalCodingController = ReturnType<typeof createPersonalCodingController>;

export function PersonalCodingThread(props: { controller: PersonalCodingController }) {
  const desktop = useDesktopWorkspace();
  const c = props.controller;
  const messages = () => c.view()?.messages ?? [];
  const pendingForm = () => c.view()?.pendingForm ?? null;
  const displayItems = createMemo(() => buildPersonalThreadItems(messages()));
  const hasQueuedWhileWaking = () => c.promptQueue.items().length > 0 && !c.isAvailable();
  const hasActiveTool = createMemo(() => {
    const last = messages().at(-1);
    return Boolean(
      last?.role === "assistant" &&
        last.tools.some((tool) => tool.status === "running" || tool.status === "pending"),
    );
  });
  const statusBubbleKey = (): TranslationKey | undefined =>
    hasQueuedWhileWaking() && !c.isWorking()
      ? "desktop.workspaceWaking"
      : c.isWorking() && !hasActiveTool()
        ? "desktop.workspaceWorking"
        : undefined;

  return (
    <ChatScrollViewport resetKey={c.queueKey()} itemCount={messages().length}>
      <Show when={c.ui.shippedResult}>
        {(shipped) => (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-surface px-3 py-1.5 text-xs text-[var(--color-success)]">
            <span class="font-medium">
              {t("desktop.workspaceShippedReview")} ({shipped().branch})
            </span>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
              onClick={() => desktop.controllers.workspaceActions.selectTicket(shipped().ticketId)}
            >
              {t("desktop.openTicket")} →
            </button>
          </div>
        )}
      </Show>
      <Show
        when={messages().length > 0 || hasQueuedWhileWaking() || Boolean(pendingForm())}
        fallback={
          <ChatEmptyState
            icon={spaceIconFor(c.space())}
            title={t(CODING_EMPTY_KEYS[c.space()][0])}
            body={t(CODING_EMPTY_KEYS[c.space()][1])}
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
                    stopped={!c.isWorking()}
                  />
                </div>
              }
            >
              {(entry) => {
                const msg = () => entry().message;
                const html = createMemo(() =>
                  c.isWorking() &&
                  msg().role === "assistant" &&
                  displayItems().at(-1)?.id === entry().id
                    ? streamingMarkdownHTML(msg().text)
                    : markdownHTML(msg().text),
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
                    <MessageCopy text={msg().text} scope={msg().id} user={isUser()} />
                  </article>
                );
              }}
            </Show>
          )}
        </For>
        <Show when={pendingForm()}>
          {(form) => (
            <PersonalCodingFormCard
              form={form()}
              submitting={c.busyAction() === "replying"}
              onReply={(answer) =>
                void c.submitForm((ws) =>
                  replyPersonalCodingForm({
                    data: [
                      ws,
                      { space: c.space(), sessionId: form().sessionId, formID: form().id, answer },
                    ],
                  }),
                )
              }
              onCancel={(message) =>
                void c.submitForm((ws) =>
                  cancelPersonalCodingForm({
                    data: [
                      ws,
                      {
                        space: c.space(),
                        sessionId: form().sessionId,
                        formID: form().id,
                        ...(message ? { message } : {}),
                      },
                    ],
                  }),
                )
              }
            />
          )}
        </Show>
        <Show when={statusBubbleKey()}>{(key) => <ChatWorkingBubble label={t(key())} />}</Show>
      </Show>
    </ChatScrollViewport>
  );
}

const CODING_MODE_TRIGGER_CLASS =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus [&_svg]:size-3 [&_svg]:text-ink-faint";

export function PersonalCodingComposerBody(props: {
  desktop: DesktopContext;
  c: PersonalCodingController;
}) {
  const { board, studio } = props.desktop.core;
  const { composerRequests } = props.desktop.commands;
  const c = props.c;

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

  const dirtyFiles = () => c.view()?.dirtyFiles ?? [];
  return (
    <>
      <Show when={c.composerError()}>
        {(msg) => (
          <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>
      <Show when={!c.isWorking() && !c.view()?.pendingForm && dirtyFiles().length > 0}>
        <PersonalCodingChangeReceipt
          dirtyFiles={dirtyFiles()}
          inlineDiff={c.space() !== "ide"}
          canUndoLast={Boolean(c.view()?.canUndoLast)}
          diffOpen={c.space() !== "ide" && c.ui.diffOpen}
          activeDiff={c.ui.activeDiff}
          diffLoading={c.ui.diffLoading}
          actionBusy={c.busyAction() !== "idle"}
          shipping={c.busyAction() === "shipping"}
          onToggleDiff={() =>
            c.setUi((s) => {
              s.diffOpen = !s.diffOpen;
            })
          }
          onUndoLast={() => void c.undoLast()}
          onDiscard={(path) => void c.discard(path)}
          onOpenFileDiff={(path) => void c.openFileDiff(path)}
          onShipToReview={() => void c.shipToReview()}
        />
      </Show>
      <QueuedMessagesStrip
        messages={c.promptQueue.items()}
        pills
        badge={t("desktop.formQueuedCount", { count: c.promptQueue.items().length })}
        ariaLabel={t("desktop.formQueuedCount", { count: c.promptQueue.items().length })}
        statusNote={!c.isAvailable() ? t("desktop.workspaceWaking") : undefined}
        paused={c.ui.queueDrainPaused}
        onRetry={() =>
          c.setUi((s) => {
            s.queueDrainPaused = false;
          })
        }
        onRemove={(id) => {
          c.setUi((s) => {
            s.queueDrainPaused = false;
          });
          c.promptQueue.remove(id);
        }}
      />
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
            return c.setMode(toggleCodingMode(c.mode()));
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
            return void c.submit(undefined, true);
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
        onTranscript={(tr) =>
          dictateIntoTextarea(c.textareaElement(), tr, { fallback: c.draft(), onValue: c.setDraft })
        }
        stop={{
          show: c.isWorking(),
          class: "h-7 min-h-7 flex-none rounded-pill px-2 bg-transparent",
          ariaLabel: t("common.stop"),
          onStop: () => void c.stop(),
        }}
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
        submit={{
          disabled: !c.draft().trim(),
          ariaLabel: t(c.isWorking() ? "desktop.steerMessageAria" : "common.send"),
          tip: t(c.isWorking() ? "desktop.steerMessageTip" : "desktop.sendMessage"),
          tipKbd: "Enter",
        }}
      />
    </>
  );
}
