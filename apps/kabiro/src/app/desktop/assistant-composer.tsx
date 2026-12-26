import { createMemo, createSignal, Show, untrack } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { VoiceInputButton } from "../../integrations/voice/voice-input";
import { createChangeEffect } from "../../shared/change-effect";
import { t, type TranslationKey } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  composerKeyDown,
  resizeComposer,
} from "../ui/client";
import { Icon } from "../ui/icon";
import {
  ChatInput,
  ComposerShell,
  dictateIntoTextarea,
  STOP_PILL_CLASS,
  setTextareaValue,
} from "./chat-primitives";
import {
  type InterviewReplyTarget,
  isRunningProjectChange,
  useDesktopShell,
} from "./desktop-space-state";
import { buildAgentHint } from "./kabiro-agent-state";
import { StudioFocusChip } from "./studio-focus-chip";

const CHANGE_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  starting: "common.stateStarting",
  active: "common.stateActive",
  cancelling: "desktop.changeStateCancelling",
  cancelled: "common.stateCancelled",
  failed: "common.stateFailed",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
  working: "desktop.changeStateWorking",
  verifying: "desktop.changeStateVerifying",
};

const SHELL_EXTRA =
  "gap-0 mx-2.5 mb-2.5 overflow-hidden rounded-xl [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";

export function AssistantComposer(props: {
  draft: string;
  onDraftChange: (v: string) => void;
  activeReply: InterviewReplyTarget | undefined;
  onClearMultiSelection?: ((entryID: string) => void) | undefined;
}) {
  const {
    permissions,
    selectedProjectID,
    board,
    pending,
    windowState,
    nav,
    conversationState,
    agentState,
    presentation,
    assistantTicketID,
    assistantContextLoading,
    assistantPending,
    modelRelayConfigured,
    studio,
    composerRequest,
    consumeComposerRequest,
    commands,
  } = useDesktopShell();

  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [skippedEntryID, setSkippedEntryID] = createSignal<string | undefined>();
  const effectiveReply = () => {
    const r = props.activeReply;
    return r && r.entryID !== skippedEntryID() ? r : undefined;
  };
  const isBuild = () => presentation.conversationMode() === "build";
  const threadChange = () => presentation.threadChange();
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingBuildStop = () => isBuild() && presentation.agentTurnBusy();
  const stopShownAt = createMemo<number>((prev = 0) =>
    showingBuildStop() ? prev || Date.now() : 0,
  );
  const canPrompt = () => !isBuild() || presentation.canPromptBuild();
  const showForm = () =>
    !isBuild() || (permissions.canDevelopProject() && presentation.agentCanRun());
  const inputDisabled = () =>
    isBuild()
      ? pending() || assistantContextLoading() || isReviewTurn()
      : assistantContextLoading() || !board.selectedProject() || assistantPending();

  let handledSeq = 0;
  createChangeEffect(
    () => [composerRequest(), textareaEl(), assistantContextLoading()] as const,
    ([req, el, blocked]) => {
      if (!req || req.seq === handledSeq || !el?.isConnected || blocked) return;
      handledSeq = req.seq;
      consumeComposerRequest(req.seq);
      const disabled = untrack(inputDisabled);
      if (
        req.text &&
        (req.replace || !untrack(() => props.draft).trim()) &&
        (!disabled || !req.replace)
      ) {
        props.onDraftChange(req.text);
        setTextareaValue(el, req.text, { moveCaretToEnd: Boolean(req.replace) });
      }
      if (req.focus && !disabled && !el.disabled) el.focus({ preventScroll: true });
    },
  );

  const clearThreadInput = (expected?: string) => {
    if (expected !== undefined && props.draft.trim() !== expected) return;
    props.onDraftChange("");
    const el = textareaEl();
    if (el) {
      setTextareaValue(el, "");
      el.form?.reset();
    }
  };

  function submitBuild(rawText: string) {
    if (!permissions.canDevelopProject() || board.blockersFor(assistantTicketID() ?? "").length > 0)
      return;
    if (!presentation.canPromptBuild()) {
      if (modelRelayConfigured()) void commands.coding.startAgent();
      return;
    }
    if (!rawText || inputDisabled()) return;
    void commands.coding.sendBuildText(rawText, () => clearThreadInput(rawText));
  }

  function submitPlan(rawText: string) {
    const reply = effectiveReply();
    if (reply) {
      if (!browserOnline() || (!rawText && !reply.selectedOptionIds.length)) return;
      clearThreadInput();
      props.onClearMultiSelection?.(reply.entryID);
      return void commands.conversation.submitInterviewAnswer(reply.entryID, reply.question, {
        selectedOptionIds:
          reply.question.type === "single-select" && rawText ? [] : reply.selectedOptionIds,
        customText: rawText,
      });
    }
    if (!rawText || !browserOnline() || assistantPending() || assistantContextLoading()) return;
    setSkippedEntryID(undefined);
    void commands.conversation.sendProjectMessage(rawText, undefined, undefined, () =>
      clearThreadInput(rawText),
    );
  }

  function onSubmit(event: SubmitEvent) {
    event.preventDefault();
    const rawText = props.draft.trim();
    if (isBuild()) submitBuild(rawText);
    else submitPlan(rawText);
  }

  const readOnlyNotice = () => {
    const ch = threadChange();
    if (
      !permissions.canDevelopProject() &&
      isBuild() &&
      ch &&
      isRunningProjectChange(ch, ch.projectId)
    )
      return t("desktop.contributorBuildObservingNotice");
    if (permissions.canDevelopProject() && ch?.state === "starting")
      return t("desktop.branchPendingNotice");
    return t("desktop.ticketReadOnlyNotice", {
      state: t((ch?.state ? CHANGE_STATE_KEYS[ch.state] : undefined) ?? "desktop.stateUnavailable"),
    });
  };

  const placeholder = () => {
    if (isBuild())
      return t(
        agentState.agent().state === "failed"
          ? "desktop.placeholderBuildFailed"
          : "desktop.placeholderBuildDefault",
      );
    const reply = effectiveReply();
    if (!reply) return presentation.conversationPlaceholder();
    return reply.question.type === "free-text"
      ? reply.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
      : t("desktop.customAnswerPlaceholder");
  };

  const stopControl = () => {
    if (isBuild())
      return showingBuildStop()
        ? {
            aria: t("desktop.stopCoding"),
            sr: t("common.stop"),
            disabled: pending(),
            run: () => Date.now() - stopShownAt() >= 350 && void commands.coding.stopAgent(),
          }
        : undefined;
    return assistantPending()
      ? {
          aria: t("desktop.stopResponse"),
          sr: t("desktop.stopResponse"),
          disabled: false,
          run: () => void commands.conversation.stopProjectTurn(),
        }
      : undefined;
  };

  const submitControl = () => {
    if (!isBuild())
      return {
        show: !assistantPending(),
        cls: COMPOSER_PRIMARY_BUTTON_CLASS,
        icon: "send" as const,
        aria: t("desktop.sendMessage"),
        tip: t("desktop.sendMessage"),
        tipKbd: "Enter" as string | undefined,
        title: undefined as string | undefined,
        disabled: inputDisabled() || !browserOnline() || (!props.draft.trim() && !effectiveReply()),
        visibleLabel: undefined as string | undefined,
        srLabel: t("common.send"),
      };
    const isStart = !presentation.canPromptBuild();
    const state = agentState.agent().state;
    const disabled =
      pending() ||
      assistantContextLoading() ||
      !presentation.agentViewLoaded() ||
      (isStart && !modelRelayConfigured()) ||
      board.blockersFor(assistantTicketID() ?? "").length > 0;
    return {
      show: !presentation.agentTurnBusy(),
      cls: COMPOSER_PRIMARY_BUTTON_CLASS,
      icon: (isStart ? "play" : "send") as "play" | "send",
      aria: t(
        isStart
          ? state === "failed"
            ? "desktop.retryImplementation"
            : "desktop.startImplementation"
          : "desktop.sendMessage",
      ),
      tip: undefined as string | undefined,
      tipKbd: undefined as string | undefined,
      title: modelRelayConfigured()
        ? buildAgentHint(agentState.agent())
        : t("desktop.connectModelBeforeImplement"),
      disabled,
      visibleLabel: isStart ? t(state === "failed" ? "common.retry" : "common.start") : undefined,
      srLabel: t(state === "stopped" ? "common.resume" : "common.send"),
    };
  };

  return (
    <ComposerShell
      class={`${SHELL_EXTRA} ${presentation.pendingInterview() ? "interview-active min-h-0 p-0" : "p-0"}`}
    >
      <div class="assistant-context-row flex w-full flex-col gap-0 p-0 [&:not(:has(>*))]:hidden">
        <AgentBlockers
          projectID={selectedProjectID()}
          mode={presentation.conversationMode()}
          settingsOpen={windowState.desktopSpace() === "settings"}
          onSettings={() => nav.openSettings()}
          turn={
            isBuild() && threadChange()
              ? agentState.agent().turn
              : conversationState.current()?.turn
          }
        />
      </div>
      <Show
        when={
          isBuild() &&
          (!permissions.canDevelopProject() ||
            (presentation.agentViewLoaded() && !presentation.agentCanRun()))
        }
      >
        <p class="agent-unavailable m-0 border-b border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] px-3.5 py-2 text-xs leading-[1.45] text-ink-muted">
          {readOnlyNotice()}
        </p>
      </Show>
      <Show when={!isBuild() && effectiveReply()}>
        {(reply) => (
          <div class="flex items-center justify-between gap-2 border-b border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] px-3.5 py-1.5 text-xs text-ink-muted">
            <span class="min-w-0 truncate">
              <strong class="font-medium text-ink">{reply().label}</strong>
            </span>
            <button
              type="button"
              class="flex-none cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
              onClick={() => setSkippedEntryID(reply().entryID)}
            >
              {t("common.skip")}
            </button>
          </div>
        )}
      </Show>
      <Show when={!isBuild() && !assistantTicketID() ? studio.activeStudioFocus() : undefined}>
        {(focus) => (
          <div class="flex items-center gap-1.5 border-b border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] px-3.5 py-1.5">
            <StudioFocusChip
              focus={focus()}
              onClear={() => studio.setActiveStudioFocus(undefined)}
            />
          </div>
        )}
      </Show>

      <Show when={showForm()}>
        <form
          class={[
            "agent-composer",
            isBuild()
              ? "build-composer"
              : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden",
            COMPOSER_FORM_CLASS,
          ]}
          onSubmit={onSubmit}
          onReset={() =>
            queueMicrotask(() => {
              const el = textareaEl();
              if (el) resizeComposer(el);
            })
          }
        >
          <Show when={canPrompt()}>
            <Show when={agentState.agentCommandScope("project-message")} keyed>
              {(scopeKey) => (
                <>
                  <ChatInput
                    ariaLabel={t(
                      effectiveReply()
                        ? "common.chatCustomAnswerAria"
                        : "desktop.messageConversationAria",
                    )}
                    name={isBuild() ? "prompt" : "message"}
                    placeholder={placeholder()}
                    disabled={inputDisabled()}
                    value={props.draft}
                    attachments={
                      !isBuild() && !effectiveReply()
                        ? { scopeKey, privacy: assistantTicketID() ? "send" : "personal" }
                        : undefined
                    }
                    onValueChange={props.onDraftChange}
                    onKeyDown={composerKeyDown}
                    ref={setTextareaEl}
                  />
                  <ChatSkillPicker
                    projectID={selectedProjectID()}
                    workType={isBuild() ? "build" : "planning"}
                    scope={scopeKey}
                    textarea={textareaEl}
                    disabled={inputDisabled()}
                  />
                </>
              )}
            </Show>
          </Show>
          <div class="agent-compose-toolbar contents">
            <div class="composer-actions [grid-area:send] m-0 flex flex-none items-center gap-1.5 self-center justify-self-end">
              <Show when={!isBuild() || (canPrompt() && !isReviewTurn())}>
                <VoiceInputButton
                  compact
                  disabled={isBuild() ? pending() || assistantContextLoading() : inputDisabled()}
                  onTranscript={(tr) =>
                    dictateIntoTextarea(textareaEl(), tr, {
                      fallback: props.draft,
                      onValue: props.onDraftChange,
                    })
                  }
                  contextHint={
                    board.selectedProject()?.name
                      ? t("voice.contextHintProject", {
                          project: board.selectedProject()?.name ?? "",
                        })
                      : t("voice.contextHintDefault")
                  }
                />
              </Show>
              <Show when={stopControl()}>
                {(stop) => (
                  <button
                    type="button"
                    class={STOP_PILL_CLASS}
                    aria-label={stop().aria}
                    disabled={stop().disabled}
                    onClick={() => stop().run()}
                  >
                    <Icon name="stop" />
                    <span class="sr-only">{stop().sr}</span>
                  </button>
                )}
              </Show>
              <Show when={submitControl().show}>
                <button
                  type="submit"
                  class={submitControl().cls}
                  aria-label={submitControl().aria}
                  data-tip={submitControl().tip}
                  data-tip-kbd={submitControl().tipKbd}
                  title={submitControl().title}
                  disabled={submitControl().disabled}
                >
                  <Icon name={submitControl().icon} />
                  <Show
                    when={submitControl().visibleLabel}
                    fallback={<span class="sr-only">{submitControl().srLabel}</span>}
                  >
                    {(label) => <span>{label()}</span>}
                  </Show>
                </button>
              </Show>
            </div>
          </div>
        </form>
      </Show>
    </ComposerShell>
  );
}
