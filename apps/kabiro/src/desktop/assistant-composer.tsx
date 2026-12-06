import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { AgentBlockers } from "../agent/configuration";
import { buildAgentHint, buildAgentStatus } from "../agent-view-state";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { readAttachmentContent } from "../attachments/composer";
import { TextareaAttachments } from "../attachments/ui";
import { conversationQuestion } from "../conversation-components";
import { type TranslationKey, t } from "../i18n/client";
import { Icon } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { ChatSkillPicker } from "../skills/chat-picker";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { insertDictatedText, VoiceInputButton } from "../ui/voice-input";
import { activeIDEFile } from "./ide-coding-bridge";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { ChatObjectPicker, insertTicketIntoComposer } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

const OUTBOX_STORAGE_KEY = "kabiro:chat-outbox:v1";

const COMPOSER_FORM_CLASS =
  "grid min-w-0 min-h-0 grid-cols-[minmax(0,1fr)_auto] [grid-template-areas:'files_files'_'message_message'_'options_options'_'attachments_send'] [&:not(:has(textarea))]:[grid-template-areas:'options_send'] gap-y-0 gap-x-2 mt-0 py-2 px-3 border-0 rounded-xs text-ink-muted bg-transparent text-sm [&>.attachment-composer]:contents [&_.attachment-insert]:contents [&>.agent-compose-toolbar]:contents [&_.attachment-files]:[grid-area:files] [&_.attachment-files]:mb-1.5 [&_.attachment-text-entry]:[grid-area:message] [&_.attachment-text-entry]:mb-1 [&>textarea]:[grid-area:message] [&>textarea]:mb-1 [&_.attachment-toolbar]:[grid-area:attachments] [&_.attachment-toolbar]:flex-nowrap [&_.attachment-count]:flex-1 [&_.attachment-count]:min-w-0 [&_.attachment-help]:ms-auto [&_.attachment-file]:rounded-xs [&_.attachment-add_svg]:size-[14px] [&_.attachment-add:hover:not(:disabled)]:bg-accent [&_.attachment-help>summary]:rounded-xs max-[760px]:[&_.attachment-help>summary]:size-11 pointer-coarse:[&_.attachment-help>summary]:size-11 [&_.attachment-insert>button]:col-span-full [&_.attachment-insert>button]:mt-2 [&_.attachment-insert>.inline-error]:col-span-full [&_.attachment-insert>.inline-error]:mt-2 [&_.attachment-insert>.attachment-transfer-list]:col-span-full [&_.attachment-insert>.attachment-transfer-list]:mt-2 [&_.attachment-strip_.attachment-pending-list]:p-0.5 [&_.attachment-insert-strip_.attachment-add]:size-8 [&_.attachment-insert-strip_.attachment-add]:min-w-8 [&_.attachment-insert-strip_.attachment-add]:min-h-8 [&_.attachment-insert-strip_.attachment-add]:p-0 [&_.attachment-insert-strip_.attachment-add]:rounded-xs [&_.attachment-insert-strip_.attachment-add]:border-transparent [&_.attachment-insert-strip_.attachment-add]:bg-transparent max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-w-11 max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-h-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-w-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-h-11";

const COMPOSER_TEXTAREA_CLASS =
  "w-full min-h-[1.5rem] max-h-[var(--agent-composer-max-height)] py-0.5 px-0 overflow-y-auto resize-none border-0 rounded-none outline-0 text-ink bg-transparent shadow-none font-[inherit] leading-[var(--leading-body)] caret-focus placeholder:text-ink-muted placeholder:opacity-100 max-[760px]:min-h-11 max-[760px]:text-lg pointer-coarse:min-h-11 pointer-coarse:text-lg";

const COMPOSER_PRIMARY_BUTTON_CLASS =
  "agent-control primary inline-flex items-center justify-center gap-1.5 min-w-[var(--control-height)] h-[var(--control-height)] px-2 border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] rounded-pill text-ink-inverse bg-river-deep [background-image:var(--material-primary-sheen)] shadow-primary text-xs transition-[background,transform,opacity] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-deep hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] active:not-disabled:scale-[0.96] motion-reduce:active:not-disabled:transform-none disabled:opacity-45 [&>svg]:size-[var(--control-icon-size)] max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11";

type QueuedItem = { id: string; text: string; studioFocus?: StudioFocus | undefined };
type QueuedMap = Record<string, ReadonlyArray<QueuedItem>>;

function readPersistedOutbox(): QueuedMap {
  try {
    const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: QueuedMap = {};
    for (const [key, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter(
        (item): item is QueuedItem =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string" &&
          typeof (item as { text?: unknown }).text === "string",
      );
      if (valid.length > 0) out[key] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

function persistOutbox(map: QueuedMap): void {
  try {
    const cleaned: QueuedMap = {};
    for (const [key, list] of Object.entries(map)) {
      if (list.length > 0) cleaned[key] = list;
    }
    if (Object.keys(cleaned).length === 0) localStorage.removeItem(OUTBOX_STORAGE_KEY);
    else localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    /* Outbox remains active in memory. */
  }
}

function hasDockDragType(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes(DOCK_DRAG_MIME));
}

function createComposerTicketDrop(model: AssistantPanelModel) {
  const [dropTarget, setDropTarget] = createSignal(false);

  const onDragEnter = (event: DragEvent) => {
    if (!hasDockDragType(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(true);
  };

  const onDragOver = (event: DragEvent) => {
    if (!hasDockDragType(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDropTarget(true);
  };

  const onDragLeave = (event: DragEvent) => {
    if (!dropTarget()) return;
    const container = event.currentTarget as HTMLElement;
    const related = event.relatedTarget as Node | null;
    if (!related || !container.contains(related)) {
      setDropTarget(false);
    }
  };

  const onDrop = (event: DragEvent) => {
    setDropTarget(false);
    if (!hasDockDragType(event)) return;
    const payload = readDockDragPayload(event);
    if (payload?.kind !== "ticket") return;
    const ticket = model.ticketList().find((candidate) => candidate.id === payload.ticketID);
    if (!ticket) return;
    event.preventDefault();
    event.stopPropagation();
    const form = event.currentTarget as HTMLFormElement;
    const textarea = form.querySelector<HTMLTextAreaElement>("textarea");
    if (!textarea) return;
    insertTicketIntoComposer(textarea, ticket);
  };

  return { dropTarget, onDragEnter, onDragOver, onDragLeave, onDrop };
}

const CHANGE_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  starting: "desktop.changeStateStarting",
  active: "desktop.changeStateActive",
  cancelling: "desktop.changeStateCancelling",
  cancelled: "desktop.changeStateCancelled",
  failed: "desktop.changeStateFailed",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
  working: "desktop.changeStateWorking",
  verifying: "desktop.changeStateVerifying",
};

function localizeChangeState(state: string | undefined): string {
  const key = state ? CHANGE_STATE_KEYS[state] : undefined;
  return t(key ?? "desktop.stateUnavailable");
}

function HistoricalCodingNotice(props: { model: AssistantPanelModel }) {
  return (
    <div
      class="agent-activity-notice m-0 grid gap-1.5 py-1.5 px-0 text-ink-muted text-xs [&_p]:m-0"
      role="status"
    >
      <p>{t("desktop.historicalCodingNotice")}</p>
      <Show
        when={
          props.model.conversation()?.codingHistory &&
          !props.model.conversation()?.codingHistory?.messagesAvailable
        }
      >
        <p>{t("desktop.historicalCodingUnavailable")}</p>
      </Show>
      <Show when={props.model.retainedCodingDraft()}>
        {(draft) => (
          <Collapsible class="conversation-retained-draft [&_p]:max-h-32 [&_p]:overflow-auto [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere]">
            <CollapsibleTrigger class="text-sm text-ink-muted">
              {t("desktop.unsentDraft")}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <p>{draft()}</p>
              <CopyButton
                class="quiet-button"
                value={draft()}
                scope={props.model.assistantKey()}
                accessibleLabel={t("desktop.copyRetainedDraft")}
              />
            </CollapsiblePanel>
          </Collapsible>
        )}
      </Show>
      <button
        type="button"
        class="quiet-button"
        onClick={() =>
          props.model.setConversationSelections((previous) => ({
            ...previous,
            [props.model.conversationScope()]:
              props.model.conversation()?.activeCodingContextId ?? "original",
          }))
        }
      >
        {t("desktop.returnToActiveCoding")}
      </button>
    </div>
  );
}

function BuildComposerSection(props: { model: AssistantPanelModel }) {
  const drop = createComposerTicketDrop(props.model);
  let buildTextarea: HTMLTextAreaElement | undefined;
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>(undefined);
  const attachedIDEFile = createMemo(() => {
    const file = activeIDEFile();
    if (!file?.path || dismissedFile() === file.path) return undefined;
    return file;
  });
  const attachedIDEFileName = () => {
    const path = attachedIDEFile()?.path;
    return path ? (path.split("/").pop() ?? path) : "";
  };
  const reviewTicketID = () => {
    const next = props.model.nextInboxItem?.();
    return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
  };
  const showingStop = () => props.model.agentNeedsResolution() || props.model.agentTurnBusy();
  const [stopGuardActive, setStopGuardActive] = createSignal(false);
  let wasShowingStop = untrack(showingStop);
  createEffect(showingStop, (active) => {
    if (active && !wasShowingStop) {
      wasShowingStop = true;
      setStopGuardActive(true);
      const timer = setTimeout(() => setStopGuardActive(false), 350);
      return () => clearTimeout(timer);
    }
    wasShowingStop = active;
    if (!active) setStopGuardActive(false);
  });
  return (
    <>
      <Show
        when={
          props.model.agent().lastError &&
          !props.model.agent().codingPause &&
          !(
            props.model.agent().stopPending &&
            props.model.agent().lastError?.startsWith("Stop remains unconfirmed.")
          )
        }
      >
        <p class="inline-error" role="alert">
          {props.model.agent().lastError}
        </p>
      </Show>
      <Show when={props.model.agent().codingPause}>
        <p class="agent-activity-notice m-0 py-1.5 px-0 text-ink-muted text-xs" role="status">
          {t("desktop.codingPausedNotice")}
        </p>
      </Show>
      <Show when={props.model.agentViewLoaded() && !props.model.agentCanRun()}>
        <p class="agent-unavailable m-1 py-2 px-3 border-0 rounded-xs text-ink-muted bg-metadata text-sm">
          {props.model.threadChange()?.state === "branch-pending"
            ? t("desktop.branchPendingNotice")
            : t("desktop.ticketReadOnlyNotice", {
                state: localizeChangeState(props.model.threadChange()?.state),
              })}
        </p>
      </Show>
      <Show when={props.model.agentCanRun() && !props.model.agent().codingPause}>
        <form
          class={`agent-composer build-composer ${COMPOSER_FORM_CLASS}`}
          data-drop-target={drop.dropTarget() ? "true" : undefined}
          onDragEnter={drop.onDragEnter}
          onDragOver={drop.onDragOver}
          onDragLeave={drop.onDragLeave}
          onDrop={drop.onDrop}
          onSubmit={(event) => {
            if (!props.model.canPromptBuild()) {
              event.preventDefault();
              void props.model.startAgent();
            } else {
              const file = attachedIDEFile();
              if (file && buildTextarea?.value.trim()) {
                const prefix = `[Active file: ${file.path}]\n`;
                if (!buildTextarea.value.startsWith(prefix)) {
                  buildTextarea.value = `${prefix}${buildTextarea.value}`;
                }
              }
              void props.model.promptAgent(event);
            }
          }}
          onReset={(event) => {
            const input = event.currentTarget.querySelector("textarea");
            queueMicrotask(() => {
              if (input) resizeComposer(input);
            });
          }}
        >
          <Show when={drop.dropTarget() && props.model.canPromptBuild()}>
            <span
              class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
              role="status"
            >
              {t("desktop.dropTicketToReference")}
            </span>
          </Show>
          <Show when={props.model.canPromptBuild() ? attachedIDEFile() : undefined}>
            {(file) => (
              <div class="col-span-full flex items-center gap-1.5 mb-1">
                <span
                  class="inline-flex items-center gap-1 h-6 px-2 border border-line-subtle rounded-pill bg-glass-subtle text-ink-muted text-[11px] font-mono"
                  title={file().path}
                >
                  <span>@{attachedIDEFileName()}</span>
                  <button
                    type="button"
                    class="inline-grid place-items-center size-4 border-0 bg-transparent text-ink-faint hover:text-ink cursor-pointer"
                    aria-label={`Remove ${attachedIDEFileName()} context`}
                    onClick={() => setDismissedFile(file().path)}
                  >
                    ×
                  </button>
                </span>
              </div>
            )}
          </Show>
          <Show when={props.model.canPromptBuild()}>
            <TextareaAttachments
              disabled={props.model.pending() || props.model.assistantContextLoading()}
              scopeKey={props.model.agentCommandScope(
                "change-prompt",
                props.model.threadChange()?.id,
              )}
            >
              <textarea
                rows={1}
                class={COMPOSER_TEXTAREA_CLASS}
                onKeyDown={composerKeyDown}
                onInput={(event) => resizeComposer(event.currentTarget)}
                ref={(element) => {
                  buildTextarea = element;
                  props.model.restoreMessageDraft(element, () =>
                    props.model.agentCommandScope("change-prompt", props.model.threadChange()?.id),
                  );
                }}
                name="message"
                aria-label={t("desktop.messageConversationAria")}
                placeholder={
                  props.model.codingWriterBlocked()
                    ? t("desktop.placeholderWriterBlocked")
                    : props.model.agent().state === "failed"
                      ? t("desktop.placeholderBuildFailed")
                      : props.model.agent().state === "stopped"
                        ? t("desktop.placeholderBuildDefault")
                        : props.model.agentTurnBusy()
                          ? t("desktop.placeholderBuildBusy")
                          : t("desktop.placeholderBuildDefault")
                }
                disabled={props.model.pending() || props.model.assistantContextLoading()}
              />
            </TextareaAttachments>
          </Show>
          <div class="agent-compose-toolbar contents">
            <Show when={props.model.canPromptBuild()}>
              <ChatSkillPicker
                projectID={props.model.selectedProjectID()}
                workType="build"
                changeID={props.model.threadChange()?.id}
                scope={props.model.agentCommandScope(
                  "change-prompt",
                  props.model.threadChange()?.id,
                )}
                disabled={props.model.pending() || props.model.assistantContextLoading()}
              />
              <ChatObjectPicker
                tickets={props.model.ticketList()}
                reviewTicketID={reviewTicketID()}
                disabled={props.model.pending() || props.model.assistantContextLoading()}
              />
            </Show>
            <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
              <Show when={props.model.canPromptBuild()}>
                <VoiceInputButton
                  compact
                  disabled={props.model.pending() || props.model.assistantContextLoading()}
                  onTranscript={(transcript) => {
                    if (buildTextarea) {
                      insertDictatedText(buildTextarea, transcript);
                      resizeComposer(buildTextarea);
                    }
                  }}
                />
              </Show>
              <Show
                when={showingStop()}
                fallback={
                  <button
                    type="submit"
                    class={COMPOSER_PRIMARY_BUTTON_CLASS}
                    aria-label={
                      !props.model.canPromptBuild()
                        ? props.model.agent().state === "failed"
                          ? t("desktop.retryImplementation")
                          : t("desktop.startImplementation")
                        : t("desktop.sendMessage")
                    }
                    disabled={
                      props.model.pending() ||
                      props.model.assistantContextLoading() ||
                      props.model.codingWriterBlocked() ||
                      !props.model.agentViewLoaded() ||
                      props.model.agentNeedsResolution() ||
                      Boolean(props.model.agent().commitOperation) ||
                      props.model.agent().stopPending ||
                      (!props.model.canPromptBuild() && !props.model.modelRelayConfigured()) ||
                      props.model.blockersFor(props.model.assistantTicketID() ?? "").length > 0
                    }
                    title={
                      !props.model.modelRelayConfigured()
                        ? t("desktop.connectModelBeforeImplement")
                        : buildAgentHint(props.model.agent())
                    }
                  >
                    <Icon name={props.model.canPromptBuild() ? "send" : "play"} />
                    <Show
                      when={!props.model.canPromptBuild()}
                      fallback={
                        <span class="sr-only">
                          {props.model.agent().state === "stopped"
                            ? t("common.resume")
                            : t("common.send")}
                        </span>
                      }
                    >
                      {props.model.agent().state === "failed"
                        ? t("common.retry")
                        : t("common.start")}
                    </Show>
                  </button>
                }
              >
                <button
                  type="button"
                  class="agent-control inline-flex items-center justify-center gap-1.5 h-8 px-2 border border-line-subtle rounded-xs text-ink-muted bg-card-hover text-xs [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
                  aria-label={
                    props.model.agentNeedsResolution()
                      ? t("desktop.stopUnresolvedTurn")
                      : t("desktop.stopCoding")
                  }
                  disabled={props.model.pending() || props.model.agent().stopPending}
                  data-stop-guard={stopGuardActive() ? "true" : undefined}
                  onClick={() => {
                    if (stopGuardActive()) return;
                    void props.model.stopAgent();
                  }}
                >
                  <Icon name="stop" />
                  <span class="sr-only">
                    {props.model.agentNeedsResolution()
                      ? t("desktop.stopUnresolvedTurn")
                      : t("common.stop")}
                  </span>
                </button>
              </Show>
            </div>
          </div>
        </form>
        <Show when={!props.model.modelRelayConfigured()}>
          <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
            {t("desktop.modelConnectionRequired")}
          </p>
        </Show>
      </Show>
    </>
  );
}

function ConversationComposerForm(props: {
  model: AssistantPanelModel;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: (() => void) | undefined;
}) {
  const drop = createComposerTicketDrop(props.model);
  let chatTextarea: HTMLTextAreaElement | undefined;
  const [queuedByThread, setQueuedByThread] = createSignal<QueuedMap>(readPersistedOutbox());
  const [browserOnline, setBrowserOnline] = createSignal(
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  const [dispatchingQueue, setDispatchingQueue] = createSignal(false);

  if (typeof window !== "undefined") {
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    onCleanup(() => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    });
  }

  createEffect(queuedByThread, (map) => {
    persistOutbox(map);
  });

  const threadKey = () => props.model.assistantKey();
  const queuedMessages = () => queuedByThread()[threadKey()] ?? [];

  function removeQueued(id: string) {
    const key = threadKey();
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: (previous[key] ?? []).filter((item) => item.id !== id),
    }));
  }

  // Offline-first outbox & Linear immediacy: flush the next queued message as soon as online and idle.
  createEffect(
    () =>
      [
        browserOnline(),
        props.model.assistantPending(),
        props.model.assistantContextLoading(),
        dispatchingQueue(),
        threadKey(),
        queuedMessages().length,
      ] as const,
    ([online, pending, loading, dispatching, key, count]) => {
      if (
        !online ||
        pending ||
        loading ||
        count === 0 ||
        dispatching ||
        !props.model.sendProjectMessage
      )
        return;
      const batch = queuedByThread()[key] ?? [];
      if (batch.length === 0) return;
      const combinedText = batch.map((item) => item.text).join("\n\n");
      const queuedFocus = batch[batch.length - 1]?.studioFocus;
      setDispatchingQueue(true);
      setQueuedByThread((previous) => ({
        ...previous,
        [key]: (previous[key] ?? []).slice(batch.length),
      }));
      void props.model
        .sendProjectMessage(combinedText, queuedFocus)
        .then((sent) => {
          if (sent === false) {
            setQueuedByThread((previous) => ({
              ...previous,
              [key]: [...batch, ...(previous[key] ?? [])],
            }));
          }
        })
        .catch(() => {
          // Restore at front of outbox if dispatch failed before admission.
          setQueuedByThread((previous) => ({
            ...previous,
            [key]: [...batch, ...(previous[key] ?? [])],
          }));
        })
        .finally(() => {
          setDispatchingQueue(false);
        });
    },
  );

  const reviewTicketID = () => {
    const next = props.model.nextInboxItem?.();
    return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
  };

  async function handleSubmit(event: SubmitEvent) {
    const target = props.replyTarget;
    if (!target) {
      if (!browserOnline() || props.model.assistantPending()) {
        event.preventDefault();
        const form = event.currentTarget as HTMLFormElement;
        const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
        const queuedText = input ? readAttachmentContent(input).trim() : "";
        if (!queuedText) return;
        const key = threadKey();
        const currentFocus = props.model.activeStudioFocus?.();
        setQueuedByThread((previous) => ({
          ...previous,
          [key]: [
            ...(previous[key] ?? []),
            {
              id: crypto.randomUUID(),
              text: queuedText,
              ...(currentFocus ? { studioFocus: currentFocus } : {}),
            },
          ],
        }));
        form.reset();
        if (input) {
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return;
      }
      await props.model.sendConversationMessage(event);
      return;
    }
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const customText = input ? readAttachmentContent(input).trim() : "";
    if (!customText && target.selectedOptionIds.length === 0) return;
    props.onClearReplyTarget?.();
    form.reset();
    await props.model.submitInterviewAnswer(target.entryID, target.question, {
      selectedOptionIds:
        target.question.type === "single-select" && customText ? [] : target.selectedOptionIds,
      customText,
    });
  }

  return (
    <>
      <Show when={!props.model.assistantTicketID() && props.model.activeStudioFocus?.()}>
        {(focus) => (
          <div class="flex items-center gap-1.5 px-3 pt-2.5 pb-0">
            <StudioFocusChip focus={focus()} onClear={() => props.model.clearStudioFocus?.()} />
          </div>
        )}
      </Show>
      <Show when={queuedMessages().length > 0}>
        <div
          class="chat-queued-strip grid gap-1 mb-1.5 py-1.5 px-2.5 border border-line-accent rounded-sm bg-[color-mix(in_srgb,var(--material-accent)_65%,var(--material-card))]"
          role="status"
          aria-label={t("desktop.queuedMessagesAria")}
        >
          <span class="chat-queued-badge text-river-deep font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.04em] uppercase">
            {browserOnline() ? t("desktop.queuedSendsNext") : t("desktop.offlineSendsOnline")}
          </span>
          <ul class="chat-queued-list grid gap-1 m-0 p-0 list-none">
            <For each={queuedMessages()} keyed={(item) => item.id}>
              {(item) => (
                <li class="chat-queued-item flex items-center justify-between gap-2 text-xs text-ink">
                  <span class="chat-queued-text min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                    {item().text}
                  </span>
                  <button
                    type="button"
                    class="chat-queued-remove inline-grid place-items-center flex-none size-5 min-h-0 p-0 border-0 rounded-xs bg-transparent text-ink-muted cursor-pointer hover:bg-chrome-hover hover:text-ink [&_svg]:size-3"
                    aria-label={t("desktop.removeQueuedMessageAria")}
                    data-tip={t("desktop.removeFromQueueTip")}
                    data-tip-speed="quick"
                    onClick={() => removeQueued(item().id)}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
      <form
        class={`agent-composer conversation-composer relative z-[4] flex-none [&[hidden]]:hidden ${COMPOSER_FORM_CLASS}`}
        data-drop-target={drop.dropTarget() ? "true" : undefined}
        onDragEnter={drop.onDragEnter}
        onDragOver={drop.onDragOver}
        onDragLeave={drop.onDragLeave}
        onDrop={drop.onDrop}
        onSubmit={(event) => void handleSubmit(event)}
        onReset={(event) => {
          const input = event.currentTarget.querySelector("textarea");
          queueMicrotask(() => {
            if (input) resizeComposer(input);
          });
        }}
      >
        <Show when={drop.dropTarget()}>
          <span
            class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
            role="status"
          >
            {t("desktop.dropTicketToReference")}
          </span>
        </Show>
        <TextareaAttachments
          disabled={props.model.assistantContextLoading() || !props.model.selectedProject()}
          scopeKey={props.model.agentCommandScope("project-message")}
          privacy={props.model.assistantTicketID() ? "send" : "personal"}
        >
          <textarea
            rows={1}
            class={COMPOSER_TEXTAREA_CLASS}
            onKeyDown={composerKeyDown}
            onInput={(event) => resizeComposer(event.currentTarget)}
            ref={(element) => {
              chatTextarea = element;
              props.model.restoreMessageDraft(element, () =>
                props.model.agentCommandScope("project-message"),
              );
            }}
            name="message"
            aria-label={
              props.replyTarget
                ? t("desktop.customInterviewAnswerAria")
                : t("desktop.messageConversationAria")
            }
            placeholder={
              props.replyTarget
                ? props.replyTarget.question.type === "free-text"
                  ? props.replyTarget.question.placeholder ||
                    t("desktop.writeYourAnswerPlaceholder")
                  : t("desktop.customAnswerPlaceholder")
                : props.model.assistantPending()
                  ? t("desktop.queueNextMessagePlaceholder")
                  : props.model.conversationPlaceholder()
            }
            disabled={props.model.assistantContextLoading() || !props.model.selectedProject()}
          />
        </TextareaAttachments>
        <div class="agent-compose-toolbar contents">
          <ChatSkillPicker
            projectID={props.model.selectedProjectID()}
            workType="planning"
            scope={props.model.agentCommandScope("project-message")}
            disabled={props.model.assistantPending()}
          />
          <ChatObjectPicker
            tickets={props.model.ticketList()}
            reviewTicketID={reviewTicketID()}
            disabled={props.model.assistantContextLoading() || !props.model.selectedProject()}
          />
          <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
            <VoiceInputButton
              compact
              disabled={props.model.assistantContextLoading() || !props.model.selectedProject()}
              onTranscript={(transcript) => {
                if (chatTextarea) {
                  insertDictatedText(chatTextarea, transcript);
                  resizeComposer(chatTextarea);
                }
              }}
            />
            <Show when={props.model.assistantPending() && props.model.stopProjectTurn}>
              <button
                type="button"
                class="agent-control inline-flex items-center justify-center gap-1.5 h-8 px-2 border border-line-subtle rounded-xs text-ink-muted bg-card-hover text-xs cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
                aria-label={t("desktop.stopResponse")}
                data-tip={t("desktop.stopResponse")}
                onClick={() => {
                  void props.model.stopProjectTurn?.();
                }}
              >
                <Icon name="stop" />
                <span class="sr-only">{t("desktop.stopResponse")}</span>
              </button>
            </Show>
            <button
              type="submit"
              class={COMPOSER_PRIMARY_BUTTON_CLASS}
              aria-label={
                props.model.assistantPending()
                  ? t("desktop.queueMessageAria")
                  : t("desktop.sendMessage")
              }
              data-tip={
                props.model.assistantPending()
                  ? t("desktop.queueNextMessageTip")
                  : t("desktop.sendMessage")
              }
              data-tip-kbd="Enter"
              disabled={props.model.assistantContextLoading() || !props.model.selectedProject()}
            >
              <Icon name="send" />
              <span class="sr-only">
                {props.model.assistantPending() ? t("desktop.queueShort") : t("common.send")}
              </span>
            </button>
          </div>
        </div>
      </form>
    </>
  );
}

export function AssistantComposer(props: {
  model: AssistantPanelModel;
  ticketImplementationSelected: boolean;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: () => void;
}) {
  // Seamlessly bind ANY open interview question to the ONE bottom composer (zero Pause/mode switch).
  const activeReplyTarget = createMemo<InterviewReplyTarget | undefined>(() => {
    if (props.replyTarget) return props.replyTarget;
    if (!props.model.pendingInterview()) return undefined;
    const entry = props.model.currentInterviewQuestion();
    if (!entry) return undefined;
    const question = conversationQuestion(entry);
    if (!question) return undefined;
    const ticketID = props.model.assistantTicketID();
    return {
      entryID: entry.id,
      question,
      selectedOptionIds: [],
      label: ticketID
        ? t("desktop.replyingToTicketQuestion", { ref: ticketReference(ticketID) })
        : t("desktop.replyingToQuestion"),
    };
  });

  // Decoupled Ticket context pill: shown ONLY when viewing a Ticket that differs from the current Chat thread.
  const viewingOtherTicket = createMemo(() => {
    if (activeReplyTarget()) return undefined;
    if (props.model.workspaceView() !== "ticket") return undefined;
    const selectedID = props.model.selectedTicketID();
    if (!selectedID || selectedID === props.model.assistantTicketID()) return undefined;
    const ticket = props.model.ticketList().find((candidate) => candidate.id === selectedID);
    return {
      id: selectedID,
      ref: ticketReference(selectedID),
      title: ticket?.title,
    };
  });

  const buildStatusLine = createMemo(() => {
    if (props.model.conversationMode() !== "build" || !props.model.threadChange()) return undefined;
    if (props.model.agent().stopPending) return t("desktop.stopSavedWaiting");
    if (!props.model.agentViewLoaded()) return t("desktop.loadingImplementation");
    if (props.model.agent().state === "idle" && !props.model.agentCanRun())
      return t("desktop.buildUnavailable");
    return buildAgentStatus(props.model.agent());
  });

  return (
    <div
      class={`agent-input-shell pointer-events-auto flex flex-col shrink-0 gap-1 mt-0 mx-3.5 mb-3.5 border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)] transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0 has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)] has-[.agent-composer[data-drop-target=true]]:border-river-deep has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))] has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)] [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden ${
        activeReplyTarget() ? "interview-active min-h-0 p-1" : "p-0"
      }`}
    >
      <Show when={props.model.historicalCoding()}>
        <HistoricalCodingNotice model={props.model} />
      </Show>
      <Show when={!props.model.historicalCoding()}>
        {/* Only show explicit reply banner if user explicitly triggered custom reply with selections */}
        <Show when={props.replyTarget}>
          {(target) => (
            <div
              class="chat-composer-context-strip is-reply flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-accent rounded-sm bg-river-soft text-xs text-river-deep"
              role="status"
            >
              <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                {target().label}
              </span>
              <Show when={props.onClearReplyTarget}>
                <button
                  type="button"
                  class="chat-composer-context-action inline-grid place-items-center size-5 min-w-5 min-h-5 p-0 border-0 rounded-full bg-transparent text-inherit cursor-pointer [&_svg]:size-3"
                  aria-label={t("desktop.cancelCustomAnswerAria")}
                  onClick={() => props.onClearReplyTarget?.()}
                >
                  <Icon name="close" />
                </button>
              </Show>
            </div>
          )}
        </Show>

        <Show when={!props.replyTarget && viewingOtherTicket()}>
          {(ticket) => (
            <div
              class="chat-composer-context-strip is-viewing flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-subtle rounded-sm bg-glass-subtle text-xs text-ink-muted"
              role="status"
            >
              <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                {t("desktop.viewingPrefix")} <strong>{ticket().ref}</strong>
                <Show when={ticket().title}>
                  {(title) => (
                    <span class="chat-composer-context-title text-ink-faint"> · {title()}</span>
                  )}
                </Show>
              </span>
              <button
                type="button"
                class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                onClick={() => props.model.openTicketThread(ticket().id)}
              >
                {t("desktop.switchToThread")}
              </button>
            </div>
          )}
        </Show>

        <Show when={!activeReplyTarget() && !viewingOtherTicket() && buildStatusLine()}>
          {(status) => (
            <div
              class="chat-composer-context-strip is-build flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-subtle rounded-sm bg-glass-subtle text-xs text-ink-muted"
              role="status"
            >
              <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                {status()}
              </span>
              <Show when={props.model.agent().stopPending}>
                <button
                  type="button"
                  class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                  disabled={props.model.pending()}
                  onClick={() => void props.model.checkStopStatus()}
                >
                  {t("desktop.checkStatus")}
                </button>
              </Show>
            </div>
          )}
        </Show>

        <div class="assistant-context-row mb-2 flex w-full flex-col gap-1.5 [&:not(:has(>*))]:hidden">
          <AgentBlockers
            projectID={props.model.selectedProjectID()}
            mode={props.model.conversationMode()}
            settingsOpen={props.model.workspaceView() === "settings"}
            onSettings={() => props.model.openSettings()}
            turn={
              props.model.preparingImplementation()
                ? undefined
                : props.model.conversationMode() === "build" && props.model.threadChange()
                  ? props.model.agent().turn
                  : props.model.conversation()?.turn
            }
          />
        </div>

        <Show
          when={
            props.model.restoredMessageScope() ===
            props.model.agentCommandScope(
              props.model.conversationMode() === "build" ? "change-prompt" : "project-message",
              props.model.conversationMode() === "build"
                ? props.model.threadChange()?.id
                : props.model.assistantTicketID(),
            )
          }
        >
          <p
            class="agent-activity-notice m-0 py-1.5 px-0 text-ink-muted text-xs"
            role="status"
            aria-label={t("desktop.messageRecoveryAria")}
          >
            {t("desktop.previousSendUnconfirmed")}
          </p>
        </Show>

        <Show when={props.model.conversationMode() === "build"}>
          <BuildComposerSection model={props.model} />
        </Show>
        <Show when={props.model.conversationMode() !== "build"}>
          <ConversationComposerForm
            model={props.model}
            replyTarget={activeReplyTarget()}
            onClearReplyTarget={props.onClearReplyTarget}
          />
        </Show>
      </Show>
      <RunningTasksFooter
        projectID={props.model.selectedProjectID()}
        changes={props.model.changes()}
        tickets={props.model.ticketList()}
        excludeTicketID={props.model.assistantTicketID()}
        variant="chat"
        onOpenThread={(ticketID) => props.model.openTicketThread(ticketID)}
      />
    </div>
  );
}
