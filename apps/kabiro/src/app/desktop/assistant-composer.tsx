import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { PersonalCodingChangeReceipt } from "../../coding/workspace/personal-coding-form-card";
import { VoiceInputButton } from "../../integrations/voice/voice-input";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import { COMPOSER_FORM_CLASS, COMPOSER_PRIMARY_BUTTON_CLASS } from "../ui/client";
import { Icon, IconBox } from "../ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import {
  ChatInput,
  ComposerFocusStrip,
  ComposerShell,
  composerKeyDown,
  dictateIntoTextarea,
  resizeComposer,
  STOP_PILL_CLASS,
  setTextareaValue,
} from "./chat-primitives";
import {
  type InterviewReplyTarget,
  isRunningProjectChange,
  useDesktopShell,
} from "./desktop-space-state";
import { buildAgentHint } from "./kabiro-agent-state";
import type { PersonalCodingController } from "./personal-coding-state";
import { isCodingModeShortcut, toggleCodingMode } from "./window-header";

const CODING_MODE_TRIGGER =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink transition-colors hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus [&_svg]:size-3 [&_svg]:text-ink-faint";
const LABELED_SUBMIT_CLASS =
  "composer-submit inline-flex h-7 min-h-7 flex-none cursor-pointer items-center justify-center gap-1 rounded-pill border-0 bg-river-deep [background-image:var(--material-primary-sheen)] px-2.5 font-sans text-xs font-medium text-ink-inverse shadow-none transition-[background-color,filter,transform] duration-150 ease-standard hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] hover:not-disabled:brightness-95 active:not-disabled:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3";
const SHELL_EXTRA =
  "gap-0 [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";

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

const StopButton = (props: {
  ariaLabel: string;
  srLabel?: string;
  disabled?: boolean;
  onClick: () => void;
}) => (
  <button
    type="button"
    class={STOP_PILL_CLASS}
    disabled={props.disabled}
    aria-label={props.ariaLabel}
    data-tip={props.ariaLabel}
    onClick={() => props.onClick()}
  >
    <Icon name="stop" />
    <span class="sr-only">{props.srLabel ?? props.ariaLabel}</span>
  </button>
);

const resetTextarea = (getEl: () => HTMLTextAreaElement | undefined) => () =>
  queueMicrotask(() => {
    const el = getEl();
    if (el) resizeComposer(el);
  });

function useComposerRequestEffect(opts: {
  textarea: () => HTMLTextAreaElement | undefined;
  disabled: () => boolean;
  blocked: () => boolean;
  onApplyText: (text: string, replace: boolean, el: HTMLTextAreaElement) => void;
}) {
  const { composerRequest, consumeComposerRequest } = useDesktopShell();
  let handledSeq = 0;
  createChangeEffect(
    () => [composerRequest(), opts.textarea(), opts.blocked()] as const,
    ([req, el, blocked]) => {
      if (!req || req.seq === handledSeq || !el?.isConnected || blocked) return;
      handledSeq = req.seq;
      consumeComposerRequest(req.seq);
      const disabled = untrack(opts.disabled);
      if (req.text) opts.onApplyText(req.text, Boolean(req.replace), el);
      if (req.focus && !disabled && !el.disabled) el.focus({ preventScroll: true });
    },
  );
}

function CodingComposer(props: { c: PersonalCodingController }) {
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const working = () => props.c.isWorking();
  const dirty = () => props.c.view()?.dirtyFiles ?? [];

  useComposerRequestEffect({
    textarea: textareaEl,
    disabled: () => false,
    blocked: () => false,
    onApplyText: (text, replace, el) => {
      if (!replace && untrack(props.c.draft).trim()) return;
      props.c.setDraft(text);
      setTextareaValue(el, text, { moveCaretToEnd: replace });
    },
  });

  function submit(e: SubmitEvent) {
    e.preventDefault();
    const text = props.c.draft().trim();
    if (!text) return;
    const codingMode = props.c.mode();
    props.c.setDraft("");
    setTextareaValue(textareaEl(), "");
    const restore = () => {
      if (!untrack(props.c.draft).trim()) {
        props.c.setDraft(text);
        setTextareaValue(textareaEl(), text);
      }
    };
    const delivery = working() ? ("steer" as const) : undefined;
    void props.c.sendPrompt({ text, mode: codingMode, ...(delivery ? { delivery } : {}) }, restore);
  }

  return (
    <ComposerShell>
      <Show when={props.c.composerError()}>
        {(msg) => (
          <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>
      <Show when={!working() && !props.c.view()?.pendingForm && dirty().length > 0}>
        <PersonalCodingChangeReceipt
          dirtyFiles={dirty()}
          canUndoLast={Boolean(props.c.view()?.canUndoLast)}
          diffOpen={props.c.ui.diffOpen}
          activeDiff={props.c.ui.activeDiff}
          diffLoading={props.c.ui.diffLoading}
          actionBusy={props.c.busyAction() !== "idle"}
          shipping={props.c.busyAction() === "shipping"}
          onToggleDiff={() => props.c.patchUi({ diffOpen: !props.c.ui.diffOpen })}
          onUndoLast={() => void props.c.undoLast()}
          onDiscard={(path) => void props.c.discard(path)}
          onOpenFileDiff={(path) => void props.c.openFileDiff(path)}
          onShipToReview={() => void props.c.shipToReview()}
        />
      </Show>
      <form class="flex flex-col" onSubmit={submit} onReset={resetTextarea(textareaEl)}>
        <div class="px-3 pt-2 pb-1">
          <ChatInput
            class="text-sm"
            ariaLabel={t("desktop.messageConversationAria")}
            placeholder={
              working()
                ? t("desktop.steerPlaceholder")
                : t(
                    props.c.mode() === "plan"
                      ? "desktop.codingPlanPlaceholder"
                      : "desktop.codingBuildPlaceholder",
                    { space: t("desktop.ide") },
                  )
            }
            value={props.c.draft()}
            onValueChange={props.c.setDraft}
            onKeyDown={(e) => {
              if (isCodingModeShortcut(e)) {
                e.preventDefault();
                return props.c.setMode(toggleCodingMode(props.c.mode()));
              }
              composerKeyDown(e);
            }}
            ref={setTextareaEl}
          />
        </div>
        <div class="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5 min-w-0">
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
                  {t(props.c.mode() === "plan" ? "desktop.codingModePlan" : "common.build")}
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
                      onSelect={() => opt !== props.c.mode() && props.c.setMode(opt)}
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
                      <Show when={props.c.mode() === opt}>
                        <IconBox name="check" class="mt-0.5 text-river-deep [&_svg]:size-3.5" />
                      </Show>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
            <Show
              when={!props.c.isAvailable()}
              fallback={
                <Show when={props.c.view()?.branch}>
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
          <div class="composer-actions flex flex-none items-center gap-1.5">
            <VoiceInputButton
              compact
              onTranscript={(tr) =>
                dictateIntoTextarea(textareaEl(), tr, {
                  fallback: props.c.draft(),
                  onValue: props.c.setDraft,
                })
              }
            />
            <Show when={working()}>
              <StopButton ariaLabel={t("common.stop")} onClick={() => void props.c.stop()} />
            </Show>
            <button
              type="submit"
              class={working() ? LABELED_SUBMIT_CLASS : COMPOSER_PRIMARY_BUTTON_CLASS}
              aria-label={t(working() ? "desktop.steerMessageAria" : "common.send")}
              data-tip={t(working() ? "desktop.steerMessageTip" : "desktop.sendMessage")}
              data-tip-kbd="Enter"
              disabled={
                !props.c.draft().trim() ||
                props.c.busyAction() === "sending" ||
                !props.c.isAvailable()
              }
            >
              <Icon name="send" />
              <Show when={working()} fallback={<span class="sr-only">{t("common.send")}</span>}>
                {t("desktop.steerShort")}
              </Show>
            </button>
          </div>
        </div>
      </form>
    </ComposerShell>
  );
}

function ThreadComposerActions(props: {
  isBuild: boolean;
  canPrompt: boolean;
  isReviewTurn: boolean;
  inputDisabled: boolean;
  buildDisabled: boolean;
  showingBuildStop: boolean;
  stopShownAt: number;
  onVoice: (tr: string) => void;
}) {
  const {
    pending,
    assistantContextLoading,
    assistantPending,
    agentState,
    presentation,
    modelRelayConfigured,
    commands,
  } = useDesktopShell();
  const buildHint = () =>
    modelRelayConfigured()
      ? buildAgentHint(agentState.agent())
      : t("desktop.connectModelBeforeImplement");

  return (
    <div class="composer-actions flex flex-none items-center gap-1.5 [grid-area:send] m-0 justify-self-end self-center">
      <Show when={!props.isBuild || (props.canPrompt && !props.isReviewTurn)}>
        <VoiceInputButton
          compact
          disabled={props.isBuild ? pending() || assistantContextLoading() : props.inputDisabled}
          onTranscript={props.onVoice}
        />
      </Show>
      <Show when={props.isBuild ? props.showingBuildStop : assistantPending()}>
        <StopButton
          disabled={props.isBuild ? pending() : false}
          ariaLabel={t(props.isBuild ? "desktop.stopCoding" : "desktop.stopResponse")}
          srLabel={t(props.isBuild ? "common.stop" : "desktop.stopResponse")}
          onClick={() =>
            props.isBuild
              ? Date.now() - props.stopShownAt >= 350 && void commands.codingCommands.stopAgent()
              : void commands.conversationCommands.stopProjectTurn()
          }
        />
      </Show>
      <Show when={!props.isBuild || !presentation.agentTurnBusy()}>
        {(() => {
          const isStart = () => props.isBuild && !presentation.canPromptBuild();
          const state = () => agentState.agent().state;
          return (
            <button
              type="submit"
              class={COMPOSER_PRIMARY_BUTTON_CLASS}
              aria-label={t(
                isStart()
                  ? state() === "failed"
                    ? "desktop.retryImplementation"
                    : "desktop.startImplementation"
                  : "desktop.sendMessage",
              )}
              data-tip={props.isBuild ? undefined : t("desktop.sendMessage")}
              data-tip-kbd={props.isBuild ? undefined : "Enter"}
              title={props.isBuild ? buildHint() : undefined}
              disabled={
                props.isBuild ? props.buildDisabled : props.inputDisabled || !browserOnline()
              }
            >
              <Icon name={isStart() ? "play" : "send"} />
              <Show
                when={isStart()}
                fallback={
                  <span class="sr-only">
                    {t(props.isBuild && state() === "stopped" ? "common.resume" : "common.send")}
                  </span>
                }
              >
                {t(state() === "failed" ? "common.retry" : "common.start")}
              </Show>
            </button>
          );
        })()}
      </Show>
    </div>
  );
}

function ThreadComposer(props: {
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
    workspaceActions,
    conversationState,
    agentState,
    presentation,
    assistantTicketID,
    assistantContextLoading,
    assistantPending,
    modelRelayConfigured,
    studio,
    commands,
  } = useDesktopShell();

  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const isBuild = () => presentation.conversationMode() === "build";
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingBuildStop = () => isBuild() && presentation.agentTurnBusy();
  const stopShownAt = createMemo<number>((prev = 0) =>
    showingBuildStop() ? prev || Date.now() : 0,
  );
  const inputDisabled = () =>
    isBuild()
      ? pending() || assistantContextLoading() || isReviewTurn()
      : assistantContextLoading() || !board.selectedProject() || assistantPending();

  useComposerRequestEffect({
    textarea: textareaEl,
    disabled: inputDisabled,
    blocked: assistantContextLoading,
    onApplyText: (text, replace, el) => {
      if ((replace || !el.value.trim()) && (!untrack(inputDisabled) || !replace)) {
        props.setDraft(text);
        setTextareaValue(el, text, { dispatchInput: true, moveCaretToEnd: replace });
      }
    },
  });

  const clearInput = (expected?: string) => {
    const el = textareaEl();
    if (
      expected !== undefined &&
      (el ? readAttachmentContent(el) : props.draft).trim() !== expected
    )
      return;
    props.setDraft("");
    if (el) {
      setTextareaValue(el, "", { dispatchInput: true });
      el.form?.reset();
    }
  };

  const submitBuild = (rawText: string) => {
    if (!permissions.canDevelopProject() || board.blockersFor(assistantTicketID() ?? "").length > 0)
      return;
    if (!presentation.canPromptBuild()) return void commands.codingCommands.startAgent();
    if (isReviewTurn() || !rawText || presentation.agentTurnBusy()) return;
    void commands.codingCommands.sendBuildText(rawText, () => clearInput(rawText));
  };

  const submitPlan = (rawText: string) => {
    const reply = props.activeReply;
    if (reply) {
      if (!browserOnline() || (!rawText && !reply.selectedOptionIds.length)) return;
      clearInput();
      const selectedOptionIds =
        reply.question.type === "single-select" && rawText ? [] : reply.selectedOptionIds;
      return void commands.conversationCommands.submitInterviewAnswer(
        reply.entryID,
        reply.question,
        { selectedOptionIds, customText: rawText },
      );
    }
    if (!rawText || !browserOnline() || assistantPending() || assistantContextLoading()) return;
    void commands.conversationCommands.sendProjectMessage(rawText, undefined, undefined, () =>
      clearInput(rawText),
    );
  };

  const threadChange = () => presentation.threadChange();
  const canPrompt = () => !isBuild() || presentation.canPromptBuild();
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
  const buildDisabled = () =>
    pending() ||
    assistantContextLoading() ||
    !presentation.agentViewLoaded() ||
    (!presentation.canPromptBuild() && !modelRelayConfigured()) ||
    board.blockersFor(assistantTicketID() ?? "").length > 0;
  const placeholder = () => {
    if (isBuild())
      return t(
        agentState.agent().state === "failed"
          ? "desktop.placeholderBuildFailed"
          : "desktop.placeholderBuildDefault",
      );
    const reply = props.activeReply;
    if (!reply) return presentation.conversationPlaceholder();
    return reply.question.type === "free-text"
      ? reply.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
      : t("desktop.customAnswerPlaceholder");
  };

  return (
    <ComposerShell
      class={`${SHELL_EXTRA} ${presentation.pendingInterview() ? "interview-active min-h-0 p-0" : "p-0"}`}
    >
      <div class="assistant-context-row flex w-full flex-col gap-1.5 px-3 pt-2 [&:not(:has(>*))]:hidden">
        <AgentBlockers
          projectID={selectedProjectID()}
          mode={presentation.conversationMode()}
          settingsOpen={windowState.workspaceView() === "settings"}
          onSettings={() => workspaceActions.openSettings()}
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
        <p class="agent-unavailable m-0 border-t border-line-subtle bg-subpane px-3 py-2.5 text-xs leading-[1.45] text-ink-muted">
          {readOnlyNotice()}
        </p>
      </Show>
      <ComposerFocusStrip
        focus={!isBuild() && !assistantTicketID() ? studio.activeStudioFocus() : undefined}
        onClear={() => studio.setActiveStudioFocus(undefined)}
      />
      <Show when={!isBuild() || (permissions.canDevelopProject() && presentation.agentCanRun())}>
        <form
          class={[
            "agent-composer",
            isBuild()
              ? "build-composer"
              : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden",
            COMPOSER_FORM_CLASS,
          ]}
          onSubmit={(e) => {
            e.preventDefault();
            const el = textareaEl();
            const rawText = (el ? readAttachmentContent(el) : props.draft).trim();
            if (isBuild()) submitBuild(rawText);
            else submitPlan(rawText);
          }}
          onReset={resetTextarea(textareaEl)}
        >
          <Show when={canPrompt()}>
            <Show when={props.scope} keyed>
              {(scopeKey) => (
                <ChatInput
                  ariaLabel={t(
                    props.activeReply
                      ? "common.chatCustomAnswerAria"
                      : "desktop.messageConversationAria",
                  )}
                  placeholder={placeholder()}
                  disabled={inputDisabled()}
                  initialAttachmentValue={untrack(() => props.draft)}
                  attachments={{
                    scopeKey,
                    privacy: isBuild() || assistantTicketID() ? "send" : "personal",
                  }}
                  onValueChange={() => {
                    const el = textareaEl();
                    props.setDraft(el ? readAttachmentContent(el) : "");
                  }}
                  ref={setTextareaEl}
                />
              )}
            </Show>
          </Show>
          <div class="agent-compose-toolbar contents">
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
            <ThreadComposerActions
              isBuild={isBuild()}
              canPrompt={canPrompt()}
              isReviewTurn={isReviewTurn()}
              inputDisabled={inputDisabled()}
              buildDisabled={buildDisabled()}
              showingBuildStop={showingBuildStop()}
              stopShownAt={stopShownAt()}
              onVoice={(tr) =>
                dictateIntoTextarea(textareaEl(), tr, {
                  fallback: props.draft,
                  onValue: props.setDraft,
                })
              }
            />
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

export function AssistantComposer(props: {
  coding: PersonalCodingController | undefined;
  scope: string;
  draft: string;
  setDraft: (v: string) => void;
  activeReply: InterviewReplyTarget | undefined;
}) {
  return (
    <Show
      when={props.coding}
      fallback={
        <ThreadComposer
          scope={props.scope}
          draft={props.draft}
          setDraft={props.setDraft}
          activeReply={props.activeReply}
        />
      }
    >
      {(c) => <CodingComposer c={c()} />}
    </Show>
  );
}
