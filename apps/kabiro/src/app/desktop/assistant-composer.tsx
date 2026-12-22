import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { PersonalCodingChangeReceipt } from "../../coding/workspace/personal-coding-form-card";
import { VoiceInputButton } from "../../integrations/voice/voice-input";
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  composerKeyDown,
  resizeComposer,
} from "../ui/client";
import { Icon, IconBox } from "../ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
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
import {
  isCodingModeShortcut,
  type PersonalCodingController,
  toggleCodingMode,
} from "./personal-coding-state";
import { StudioFocusChip } from "./studio-focus-chip";

const CODING_MODE_TRIGGER =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink transition-colors hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus [&_svg]:size-3 [&_svg]:text-ink-faint";
const LABELED_SUBMIT_CLASS =
  "composer-submit primary-button glass-lift inline-flex h-[var(--control-height)] min-h-[var(--control-height)] flex-none cursor-pointer items-center justify-center gap-1 rounded-pill px-3 font-sans text-xs font-medium text-ink-inverse disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3.5";
const SHELL_EXTRA =
  "gap-0 mx-0 mb-0 rounded-none border-x-0 border-b-0 border-t border-line-subtle/60 bg-transparent shadow-none backdrop-filter-none [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";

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

export function AssistantComposer(props: {
  coding: PersonalCodingController | undefined;
  scope: string;
  draft: string;
  setDraft: (v: string) => void;
  activeReply: InterviewReplyTarget | undefined;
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
  const isCoding = () => Boolean(props.coding);
  const isBuild = () => !isCoding() && presentation.conversationMode() === "build";
  const threadChange = () => presentation.threadChange();
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingBuildStop = () => isBuild() && presentation.agentTurnBusy();
  const stopShownAt = createMemo<number>((prev = 0) =>
    showingBuildStop() ? prev || Date.now() : 0,
  );
  const canPrompt = () => isCoding() || !isBuild() || presentation.canPromptBuild();
  const showForm = () =>
    isCoding() || !isBuild() || (permissions.canDevelopProject() && presentation.agentCanRun());
  const inputDisabled = () =>
    isCoding()
      ? false
      : isBuild()
        ? pending() || assistantContextLoading() || isReviewTurn()
        : assistantContextLoading() || !board.selectedProject() || assistantPending();

  let handledSeq = 0;
  createChangeEffect(
    () => [composerRequest(), textareaEl(), !isCoding() && assistantContextLoading()] as const,
    ([req, el, blocked]) => {
      if (!req || req.seq === handledSeq || !el?.isConnected || blocked) return;
      handledSeq = req.seq;
      consumeComposerRequest(req.seq);
      const disabled = untrack(inputDisabled);
      if (req.text) {
        const c = untrack(() => props.coding);
        if (c) {
          if (req.replace || !untrack(c.draft).trim()) {
            c.setDraft(req.text);
            setTextareaValue(el, req.text, { moveCaretToEnd: Boolean(req.replace) });
          }
        } else if (
          (req.replace || !untrack(() => props.draft).trim()) &&
          (!disabled || !req.replace)
        ) {
          props.setDraft(req.text);
          setTextareaValue(el, req.text, { moveCaretToEnd: Boolean(req.replace) });
        }
      }
      if (req.focus && !disabled && !el.disabled) el.focus({ preventScroll: true });
    },
  );

  const clearThreadInput = (expected?: string) => {
    if (expected !== undefined && props.draft.trim() !== expected) return;
    props.setDraft("");
    const el = textareaEl();
    if (el) {
      setTextareaValue(el, "");
      el.form?.reset();
    }
  };

  function submitCoding(c: PersonalCodingController) {
    const text = c.draft().trim();
    if (!text) return;
    const mode = c.mode();
    c.setDraft("");
    setTextareaValue(textareaEl(), "");
    const restore = () => {
      if (!untrack(c.draft).trim()) {
        c.setDraft(text);
        setTextareaValue(textareaEl(), text);
      }
    };
    void c.sendPrompt(
      { text, mode, ...(c.isWorking() ? { delivery: "steer" as const } : {}) },
      restore,
    );
  }

  function submitBuild(rawText: string) {
    if (!permissions.canDevelopProject() || board.blockersFor(assistantTicketID() ?? "").length > 0)
      return;
    if (!presentation.canPromptBuild()) return void commands.coding.startAgent();
    if (isReviewTurn() || !rawText || presentation.agentTurnBusy()) return;
    void commands.coding.sendBuildText(rawText, () => clearThreadInput(rawText));
  }

  function submitPlan(rawText: string) {
    const reply = effectiveReply();
    if (reply) {
      if (!browserOnline() || (!rawText && !reply.selectedOptionIds.length)) return;
      clearThreadInput();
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

  function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (props.coding) return submitCoding(props.coding);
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

  const codingControls = (c: PersonalCodingController) => {
    const working = c.isWorking();
    return {
      placeholder: working
        ? t("desktop.steerPlaceholder")
        : t(
            c.mode() === "plan"
              ? "desktop.codingPlanPlaceholder"
              : "desktop.codingBuildPlaceholder",
            {
              space: t("desktop.ide"),
            },
          ),
      stop: working
        ? {
            aria: t("common.stop"),
            sr: t("common.stop"),
            disabled: false,
            run: () => void c.stop(),
          }
        : undefined,
      submit: {
        show: true,
        cls: working ? LABELED_SUBMIT_CLASS : COMPOSER_PRIMARY_BUTTON_CLASS,
        icon: "send" as const,
        aria: t(working ? "desktop.steerMessageAria" : "common.send"),
        tip: t(working ? "desktop.steerMessageTip" : "desktop.sendMessage"),
        tipKbd: "Enter" as string | undefined,
        title: undefined as string | undefined,
        disabled: !c.draft().trim() || c.busyAction() === "sending" || !c.isAvailable(),
        visibleLabel: working ? t("desktop.steerShort") : undefined,
        srLabel: t("common.send"),
      },
    };
  };

  const threadPlaceholder = () => {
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

  const threadStop = () => {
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

  const threadSubmit = () => {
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

  const controls = createMemo(() =>
    props.coding
      ? codingControls(props.coding)
      : { placeholder: threadPlaceholder(), stop: threadStop(), submit: threadSubmit() },
  );

  const actionCluster = () => (
    <div
      class={[
        "composer-actions flex flex-none items-center gap-1.5",
        !isCoding() && "[grid-area:send] m-0 justify-self-end self-center",
      ]}
    >
      <Show when={isCoding() || !isBuild() || (canPrompt() && !isReviewTurn())}>
        <VoiceInputButton
          compact
          disabled={
            isCoding()
              ? false
              : isBuild()
                ? pending() || assistantContextLoading()
                : inputDisabled()
          }
          onTranscript={(tr) => {
            const c = props.coding;
            dictateIntoTextarea(textareaEl(), tr, {
              fallback: c ? c.draft() : props.draft,
              onValue: c ? c.setDraft : props.setDraft,
            });
          }}
        />
      </Show>
      <Show when={controls().stop}>
        {(s) => (
          <button
            type="button"
            class={STOP_PILL_CLASS}
            disabled={s().disabled}
            aria-label={s().aria}
            data-tip={s().aria}
            onClick={() => s().run()}
          >
            <Icon name="stop" />
            <span class="sr-only">{s().sr}</span>
          </button>
        )}
      </Show>
      <Show when={controls().submit.show}>
        <button
          type="submit"
          class={controls().submit.cls}
          aria-label={controls().submit.aria}
          data-tip={controls().submit.tip}
          data-tip-kbd={controls().submit.tipKbd}
          title={controls().submit.title}
          disabled={controls().submit.disabled}
        >
          <Icon name={controls().submit.icon} />
          <Show
            when={controls().submit.visibleLabel}
            fallback={<span class="sr-only">{controls().submit.srLabel}</span>}
          >
            {(lbl) => lbl()}
          </Show>
        </button>
      </Show>
    </div>
  );

  return (
    <ComposerShell
      class={
        isCoding()
          ? undefined
          : `${SHELL_EXTRA} ${presentation.pendingInterview() ? "interview-active min-h-0 p-0" : "p-0"}`
      }
    >
      <Show when={props.coding}>
        {(c) => (
          <>
            <Show when={c().composerError()}>
              {(msg) => (
                <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
                  {msg()}
                </p>
              )}
            </Show>
            <Show
              when={
                !c().isWorking() &&
                !c().view()?.pendingForm &&
                (c().view()?.dirtyFiles.length ?? 0) > 0
              }
            >
              <PersonalCodingChangeReceipt
                dirtyFiles={c().view()?.dirtyFiles ?? []}
                canUndoLast={Boolean(c().view()?.canUndoLast)}
                diffOpen={c().ui.diffOpen}
                activeDiff={c().ui.activeDiff}
                diffLoading={c().ui.diffLoading}
                actionBusy={c().busyAction() !== "idle"}
                shipping={c().busyAction() === "shipping"}
                onToggleDiff={() => c().patchUi({ diffOpen: !c().ui.diffOpen })}
                onUndoLast={() => void c().undoLast()}
                onDiscard={(path) => void c().discard(path)}
                onOpenFileDiff={(path) => void c().openFileDiff(path)}
                onShipToReview={() => void c().shipToReview()}
              />
            </Show>
          </>
        )}
      </Show>

      <Show when={!isCoding()}>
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
      </Show>

      <Show when={showForm()}>
        <form
          class={
            isCoding()
              ? "flex flex-col"
              : [
                  "agent-composer",
                  isBuild()
                    ? "build-composer"
                    : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden",
                  COMPOSER_FORM_CLASS,
                ]
          }
          onSubmit={onSubmit}
          onReset={() =>
            queueMicrotask(() => {
              const el = textareaEl();
              if (el) resizeComposer(el);
            })
          }
        >
          <Show when={canPrompt()}>
            <Show when={isCoding() ? "coding" : props.scope} keyed>
              {(scopeKey) => {
                const input = (
                  <ChatInput
                    class={isCoding() ? "text-sm" : undefined}
                    ariaLabel={t(
                      !isCoding() && effectiveReply()
                        ? "common.chatCustomAnswerAria"
                        : "desktop.messageConversationAria",
                    )}
                    placeholder={controls().placeholder}
                    disabled={inputDisabled()}
                    value={props.coding ? props.coding.draft() : props.draft}
                    attachments={
                      props.coding
                        ? undefined
                        : {
                            scopeKey,
                            privacy: isBuild() || assistantTicketID() ? "send" : "personal",
                          }
                    }
                    onValueChange={(val) => {
                      const c = props.coding;
                      if (c) return c.setDraft(val);
                      props.setDraft(val);
                    }}
                    onKeyDown={(e) => {
                      const c = props.coding;
                      if (c && isCodingModeShortcut(e)) {
                        e.preventDefault();
                        return c.setMode(toggleCodingMode(c.mode()));
                      }
                      composerKeyDown(e);
                    }}
                    ref={setTextareaEl}
                  />
                );
                return isCoding() ? <div class="px-3 pt-2 pb-1">{input}</div> : input;
              }}
            </Show>
          </Show>
          <div
            class={
              isCoding()
                ? "flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5 min-w-0"
                : "agent-compose-toolbar contents"
            }
          >
            <Show
              when={props.coding}
              fallback={
                <Show when={canPrompt()}>
                  <ChatSkillPicker
                    projectID={selectedProjectID()}
                    workType={isBuild() ? "build" : "planning"}
                    changeID={isBuild() ? threadChange()?.id : undefined}
                    scope={props.scope}
                    textarea={textareaEl}
                    disabled={isBuild() ? inputDisabled() : assistantPending()}
                  />
                </Show>
              }
            >
              {(c) => (
                <div class="flex items-center gap-1.5 min-w-0">
                  <Menu>
                    <MenuTrigger
                      type="button"
                      class={CODING_MODE_TRIGGER}
                      aria-label={t("desktop.codingMode")}
                      data-tip={t("desktop.codingModeShiftTabTip")}
                      data-tip-speed="quick"
                    >
                      <span>
                        {t(c().mode() === "plan" ? "desktop.codingModePlan" : "common.build")}
                      </span>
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
                        {(opt) => (
                          <MenuItem
                            value={opt}
                            class="items-start justify-between gap-2 py-1.5"
                            onSelect={() => opt !== c().mode() && c().setMode(opt)}
                          >
                            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span class="text-xs font-medium leading-tight text-ink">
                                {t(opt === "build" ? "common.build" : "desktop.codingModePlan")}
                              </span>
                              <span class="text-[11px] font-normal leading-tight text-ink-faint">
                                {t(
                                  opt === "build"
                                    ? "desktop.codingModeBuildHint"
                                    : "desktop.codingModePlanHint",
                                )}
                              </span>
                            </span>
                            <Show when={c().mode() === opt}>
                              <IconBox
                                name="check"
                                class="mt-0.5 text-river-deep [&_svg]:size-3.5"
                              />
                            </Show>
                          </MenuItem>
                        )}
                      </For>
                    </MenuContent>
                  </Menu>
                  <Show
                    when={!c().isAvailable()}
                    fallback={
                      <Show when={c().view()?.branch}>
                        {(branch) => (
                          <span class="min-w-0 truncate font-mono text-[11px] text-ink-faint">
                            {branch()}
                          </span>
                        )}
                      </Show>
                    }
                  >
                    <span class="min-w-0 truncate font-sans text-[11px] text-ink-faint">
                      {t("desktop.workspaceWaking")}
                    </span>
                  </Show>
                </div>
              )}
            </Show>
            {actionCluster()}
          </div>
        </form>
        <Show when={isBuild() && !modelRelayConfigured()}>
          <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
            {t("desktop.modelConnectionRequired")}
          </p>
        </Show>
      </Show>
    </ComposerShell>
  );
}
