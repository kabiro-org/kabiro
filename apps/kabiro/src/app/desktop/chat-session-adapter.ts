import { createMemo, createSignal, untrack } from "solid-js";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import { interviewReplyLabel } from "./assistant-presentation";
import {
  type ComposerStopConfig,
  type ComposerSubmitConfig,
  changeStatusLabel,
  composerKeyDown,
  dictateIntoTextarea,
  setTextareaValue,
  type UnifiedChatComposerProps,
} from "./chat-primitives";
import {
  type ComposerRequest,
  type DesktopShellContextValue,
  type InterviewReplyTarget,
  isRunningProjectChange,
} from "./desktop-space-state";
import { buildAgentHint, latestAgentToolActivity } from "./kabiro-agent-state";
import type { PersonalCodingController } from "./personal-coding-state";
import { isCodingModeShortcut, toggleCodingMode } from "./window-header";

const SHELL_EXTRA =
  "gap-0 [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";
const LABELED_SUBMIT_CLASS =
  "composer-submit inline-flex h-7 min-h-7 flex-none cursor-pointer items-center justify-center gap-1 rounded-pill border-0 bg-river-deep [background-image:var(--material-primary-sheen)] px-2.5 font-sans text-xs font-medium text-ink-inverse shadow-none transition-[background-color,filter,transform] duration-150 ease-standard hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] hover:not-disabled:brightness-95 active:not-disabled:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3";
const STOP_PILL_CLASS =
  "h-7 min-h-7 flex-none rounded-pill border border-line-subtle bg-subpane px-2 text-ink-muted hover:border-line-danger hover:bg-danger-surface hover:text-danger";

type PinnedChatStatus = {
  readonly failed: boolean;
  readonly offline?: boolean | undefined;
  readonly running: boolean;
  readonly ticketRunning: boolean;
  readonly text: string;
  readonly detail?: string | undefined;
};
type ManagedComposerProps = Pick<
  UnifiedChatComposerProps,
  | "layout"
  | "formClass"
  | "showTextarea"
  | "textareaKey"
  | "textareaClass"
  | "value"
  | "attachments"
  | "ariaLabel"
  | "placeholder"
  | "disabled"
  | "showVoice"
  | "voiceDisabled"
  | "stop"
  | "submit"
>;

export function createChatSessionAdapter(input: {
  shell: DesktopShellContextValue;
  coding: () => PersonalCodingController | undefined;
}) {
  const { shell, coding } = input;
  const {
    permissions,
    board,
    pending,
    commands,
    modelRelayConfigured,
    assistantTicketID,
    studio,
    conversationSelection,
    agentState,
    presentation,
    assistantContextLoading,
    assistantPending,
  } = shell;

  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [threadDraft, setThreadDraft] = createSignal("");

  const mode = createMemo<"coding" | "build" | "plan">(() =>
    coding() ? "coding" : presentation.conversationMode() === "build" ? "build" : "plan",
  );
  const isBuild = () => mode() === "build";
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingBuildStop = () => isBuild() && presentation.agentTurnBusy();
  const stopShownAt = createMemo<number>((prev = 0) =>
    showingBuildStop() ? prev || Date.now() : 0,
  );
  const scope = () =>
    agentState.agentCommandScope(
      isBuild() ? "change-prompt" : "project-message",
      isBuild() ? presentation.threadChange()?.id : undefined,
    );
  createChangeEffect(scope, () => setThreadDraft(""));
  const inputDisabled = () =>
    mode() === "coding"
      ? false
      : isBuild()
        ? pending() || assistantContextLoading() || isReviewTurn()
        : assistantContextLoading() || !board.selectedProject() || assistantPending();

  const activeReply = createMemo<InterviewReplyTarget | undefined>(() => {
    if (mode() !== "plan" || !presentation.pendingInterview()) return undefined;
    const entry = presentation.currentInterviewQuestion();
    const question = entry ? conversationQuestion(entry) : undefined;
    return entry && question
      ? {
          entryID: entry.id,
          question,
          selectedOptionIds: [],
          label: interviewReplyLabel(assistantTicketID()),
        }
      : undefined;
  });

  const draft = () => coding()?.draft() ?? threadDraft();
  const setDraft = (v: string) => (coding() ? coding()?.setDraft(v) : setThreadDraft(v));
  const clearThreadInput = (expected?: string) => {
    const el = textareaEl();
    if (
      expected !== undefined &&
      (el ? readAttachmentContent(el) : threadDraft()).trim() !== expected
    )
      return;
    setThreadDraft("");
    if (el) {
      setTextareaValue(el, "", { dispatchInput: true });
      el.form?.reset();
    }
  };

  function submitCoding(c: PersonalCodingController) {
    const text = c.draft().trim();
    if (!text) return;
    const codingMode = c.mode();
    c.setDraft("");
    setTextareaValue(textareaEl(), "");
    const restore = () => {
      if (!untrack(c.draft).trim()) {
        c.setDraft(text);
        setTextareaValue(textareaEl(), text);
      }
    };
    const delivery = c.isWorking() ? ("steer" as const) : undefined;
    void c.sendPrompt({ text, mode: codingMode, ...(delivery ? { delivery } : {}) }, restore);
  }

  function submitBuild(text: string) {
    if (!permissions.canDevelopProject() || board.blockersFor(assistantTicketID() ?? "").length > 0)
      return;
    if (!presentation.canPromptBuild()) return void commands.codingCommands.startAgent();
    if (isReviewTurn() || !text || presentation.agentTurnBusy()) return;
    void commands.codingCommands.sendBuildText(text, () => clearThreadInput(text));
  }

  function submitPlan(rawText: string) {
    const reply = activeReply();
    if (reply) {
      if (!browserOnline() || (!rawText && !reply.selectedOptionIds.length)) return;
      clearThreadInput();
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
      clearThreadInput(rawText),
    );
  }

  function submit(event?: Event) {
    event?.preventDefault();
    const c = coding();
    if (c) return submitCoding(c);
    const el = textareaEl();
    const rawText = (el ? readAttachmentContent(el) : threadDraft()).trim();
    if (isBuild()) submitBuild(rawText);
    else submitPlan(rawText);
  }

  const pinnedStatus = createMemo<PinnedChatStatus | undefined>(() => {
    if (!browserOnline())
      return {
        failed: false,
        offline: true,
        running: false,
        ticketRunning: false,
        text: t("desktop.offlineStatus"),
      };
    const c = coding();
    if (c) {
      if (c.isWorking())
        return {
          failed: false,
          running: true,
          ticketRunning: false,
          text: t("desktop.sessionStateWorking"),
          detail: c.activeToolLabel(),
        };
      return c.view()?.state === "failed"
        ? {
            failed: true,
            running: false,
            ticketRunning: false,
            text: t("common.chatActivityFailed"),
            detail: c.lastError(),
          }
        : undefined;
    }
    const change = assistantTicketID() ? presentation.threadChange() : undefined;
    if (!change) return undefined;
    if (isRunningProjectChange(change, change.projectId))
      return {
        failed: false,
        running: true,
        ticketRunning: true,
        text: changeStatusLabel(change, false),
        detail: latestAgentToolActivity(agentState.agent().messages),
      };
    return change.state === "failed" ||
      (presentation.agentViewLoaded() && agentState.agent().state === "failed")
      ? {
          failed: true,
          running: false,
          ticketRunning: false,
          text: t("common.chatActivityFailed"),
          detail: agentState.agent().lastError || change.failure,
        }
      : undefined;
  });

  function buildControls(): {
    placeholder: string;
    stop: ComposerStopConfig;
    submit: ComposerSubmitConfig;
  } {
    const [a, canPrompt, busy, relay] = [
      agentState.agent(),
      presentation.canPromptBuild(),
      presentation.agentTurnBusy(),
      modelRelayConfigured(),
    ];
    const disabled =
      pending() ||
      assistantContextLoading() ||
      !presentation.agentViewLoaded() ||
      (!canPrompt && !relay) ||
      board.blockersFor(assistantTicketID() ?? "").length > 0;
    const title = relay ? buildAgentHint(a) : t("desktop.connectModelBeforeImplement");
    return {
      placeholder: t(
        a.state === "failed" ? "desktop.placeholderBuildFailed" : "desktop.placeholderBuildDefault",
      ),
      stop: {
        show: showingBuildStop(),
        disabled: pending(),
        class: STOP_PILL_CLASS,
        ariaLabel: t("desktop.stopCoding"),
        srLabel: t("common.stop"),
        onStop: () => Date.now() - stopShownAt() >= 350 && void commands.codingCommands.stopAgent(),
      },
      submit: canPrompt
        ? {
            show: !busy,
            disabled,
            icon: "send",
            srLabel: t(a.state === "stopped" ? "common.resume" : "common.send"),
            ariaLabel: t("desktop.sendMessage"),
            title,
          }
        : {
            show: !busy,
            disabled,
            icon: "play",
            label: t(a.state === "failed" ? "common.retry" : "common.start"),
            srLabel: t(a.state === "stopped" ? "common.resume" : "common.send"),
            ariaLabel: t(
              a.state === "failed" ? "desktop.retryImplementation" : "desktop.startImplementation",
            ),
            title,
          },
    };
  }

  function planControls(): {
    placeholder: string;
    stop: ComposerStopConfig;
    submit: ComposerSubmitConfig;
  } {
    const [busy, reply] = [assistantPending(), activeReply()];
    return {
      placeholder: reply
        ? reply.question.type === "free-text"
          ? reply.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
          : t("desktop.customAnswerPlaceholder")
        : presentation.conversationPlaceholder(),
      stop: {
        show: busy,
        class: STOP_PILL_CLASS,
        ariaLabel: t("desktop.stopResponse"),
        onStop: () => void commands.conversationCommands.stopProjectTurn(),
      },
      submit: {
        disabled: inputDisabled() || !browserOnline(),
        srLabel: t("common.send"),
        ariaLabel: t("desktop.sendMessage"),
        tip: t("desktop.sendMessage"),
        tipKbd: "Enter",
      },
    };
  }

  const codingComposerConfig = (c: PersonalCodingController, ariaLabel: string) => {
    const working = c.isWorking();
    return {
      composer: {
        layout: "stacked",
        textareaClass: "text-sm",
        value: c.draft(),
        ariaLabel,
        showTextarea: true,
        showVoice: true,
        voiceDisabled: false,
        disabled: false,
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
        stop: {
          show: working,
          class: STOP_PILL_CLASS,
          ariaLabel: t("common.stop"),
          onStop: () => void c.stop(),
        },
        submit: {
          disabled: !c.draft().trim() || c.busyAction() === "sending" || !c.isAvailable(),
          ...(working ? { class: LABELED_SUBMIT_CLASS, label: t("desktop.steerShort") } : {}),
          ariaLabel: t(working ? "desktop.steerMessageAria" : "common.send"),
          tip: t(working ? "desktop.steerMessageTip" : "desktop.sendMessage"),
          tipKbd: "Enter",
        },
      } satisfies ManagedComposerProps,
      shellClass: undefined,
      focus: undefined,
      showComposer: true,
      showModelRelayNote: false,
    };
  };

  const threadComposerConfig = (ariaLabel: string) => {
    const build = isBuild();
    const canPrompt = !build || presentation.canPromptBuild();
    const ticketID = assistantTicketID();
    return {
      composer: {
        layout: "grid",
        ...(build ? buildControls() : planControls()),
        ariaLabel,
        formClass: build
          ? "build-composer"
          : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden",
        textareaKey: scope(),
        showTextarea: canPrompt,
        attachments: {
          scopeKey: scope(),
          privacy: (build || ticketID ? "send" : "personal") as "send" | "personal",
        },
        showVoice: !build || (canPrompt && !isReviewTurn()),
        voiceDisabled: build ? pending() || assistantContextLoading() : inputDisabled(),
        disabled: inputDisabled(),
      } satisfies ManagedComposerProps,
      shellClass: `${SHELL_EXTRA} ${presentation.pendingInterview() ? "interview-active min-h-0 p-0" : "p-0"}`,
      focus: !build && !ticketID ? studio.activeStudioFocus() : undefined,
      showComposer: !build || (permissions.canDevelopProject() && presentation.agentCanRun()),
      showModelRelayNote: build && !modelRelayConfigured(),
    };
  };

  const composerConfig = createMemo(() => {
    const c = coding();
    const ariaLabel = t(
      !c && activeReply() ? "common.chatCustomAnswerAria" : "desktop.messageConversationAria",
    );
    return c ? codingComposerConfig(c, ariaLabel) : threadComposerConfig(ariaLabel);
  });

  return {
    mode,
    coding,
    isBuild,
    scope,
    inputDisabled,
    activeReply,
    pinnedStatus,
    textareaEl,
    setDraft,
    submit,
    composerConfig,
    hasUnsentDraft: () => {
      const c = coding();
      return c
        ? Boolean(c.draft().trim())
        : Boolean(textareaEl()?.isConnected && threadDraft().trim());
    },
    bindTextarea(el: HTMLTextAreaElement, notifyReady: () => void) {
      setTextareaEl(el);
      if (!coding()) agentState.restoreMessageDraft(el, scope, setThreadDraft);
      notifyReady();
    },
    onKeyDown(e: KeyboardEvent) {
      const c = coding();
      if (c && isCodingModeShortcut(e)) {
        e.preventDefault();
        return c.setMode(toggleCodingMode(c.mode()));
      }
      composerKeyDown(e);
    },
    onTranscript: (tr: string) =>
      dictateIntoTextarea(textareaEl(), tr, { fallback: draft(), onValue: setDraft }),
    applyComposerRequest(nextText: string, req: ComposerRequest, el: HTMLTextAreaElement) {
      const c = coding();
      if (c) {
        if (!req.replace && untrack(c.draft).trim()) return;
        c.setDraft(nextText);
        setTextareaValue(el, nextText, { moveCaretToEnd: Boolean(req.replace) });
      } else if ((req.replace || !el.value.trim()) && (!inputDisabled() || !req.replace)) {
        setThreadDraft(nextText);
        setTextareaValue(el, nextText, {
          dispatchInput: true,
          moveCaretToEnd: Boolean(req.replace),
        });
      }
    },
    viewport: createMemo(() => ({
      resetKey: coding()?.sessionKey() ?? conversationSelection.key(),
      ariaLive: coding() ? undefined : ("polite" as const),
      class: coding() ? undefined : "scroll-auto",
    })),
  };
}

export type ChatSessionAdapter = ReturnType<typeof createChatSessionAdapter>;
