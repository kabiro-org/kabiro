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
  createKeyedPromptQueue,
  dictateIntoTextarea,
  type StoredQueuedItem,
  setTextareaValue,
  type UnifiedChatComposerProps,
} from "./chat-primitives";
import {
  type ComposerRequest,
  type DesktopAssistantContextValue,
  type DesktopShellContextValue,
  type InterviewReplyTarget,
  isRunningProjectChange,
} from "./desktop-space-state";
import { buildAgentHint, latestAgentToolActivity } from "./kabiro-agent-state";
import type { PersonalCodingController } from "./personal-coding-state";
import { isCodingModeShortcut, toggleCodingMode } from "./window-header";

const QUEUE_STORES = [
  ["plan:", "local", "kabiro:chat-outbox:v1"],
  ["build:", "session", "kabiro:build-queue:v1"],
] as const;

const getStore = (kind: "local" | "session") =>
  typeof window === "undefined" ? undefined : kind === "local" ? localStorage : sessionStorage;

const isQueuedItem = (v: unknown): v is StoredQueuedItem =>
  Boolean(v) &&
  typeof v === "object" &&
  typeof (v as StoredQueuedItem).id === "string" &&
  typeof (v as StoredQueuedItem).text === "string";

const modeQueueStorage = {
  read(): Record<string, readonly StoredQueuedItem[]> {
    const out: Record<string, readonly StoredQueuedItem[]> = {};
    for (const [prefix, kind, key] of QUEUE_STORES) {
      try {
        const parsed = JSON.parse(getStore(kind)?.getItem(key) ?? "null");
        if (!parsed || typeof parsed !== "object") continue;
        for (const [k, list] of Object.entries(parsed as Record<string, unknown>)) {
          const valid = Array.isArray(list) ? list.filter(isQueuedItem) : [];
          if (valid.length) out[`${prefix}${k}`] = valid;
        }
      } catch {
        /* Ignore storage errors. */
      }
    }
    return out;
  },
  write(map: Record<string, readonly StoredQueuedItem[]>) {
    for (const [prefix, kind, key] of QUEUE_STORES) {
      try {
        const s = getStore(kind);
        if (!s) continue;
        const cleaned = Object.fromEntries(
          Object.entries(map)
            .filter(([k, l]) => k.startsWith(prefix) && l.length > 0)
            .map(([k, l]) => [k.slice(prefix.length), l]),
        );
        if (Object.keys(cleaned).length) s.setItem(key, JSON.stringify(cleaned));
        else s.removeItem(key);
      } catch {
        /* Queue stays in memory. */
      }
    }
  },
};

const SHELL_EXTRA =
  "gap-0 has-[.agent-composer[data-drop-target=true]]:border-river-deep has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))] has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)] [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";

const isAltEnter = (e: KeyboardEvent) =>
  e.key === "Enter" &&
  e.altKey &&
  !e.shiftKey &&
  !e.metaKey &&
  !e.ctrlKey &&
  !e.isComposing &&
  e.keyCode !== 229;

export type PinnedChatStatus = {
  readonly failed: boolean;
  readonly offline?: boolean | undefined;
  readonly running: boolean;
  readonly ticketRunning: boolean;
  readonly text: string;
  readonly detail?: string | undefined;
};
const COMPOSER_LABELED_SUBMIT_CLASS =
  "composer-submit inline-flex h-7 min-h-7 flex-none cursor-pointer items-center justify-center gap-1 rounded-pill border-0 bg-river-deep [background-image:var(--material-primary-sheen)] px-2.5 font-sans text-xs font-medium text-ink-inverse shadow-none transition-[background-color,filter,transform] duration-150 ease-standard hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] hover:not-disabled:brightness-95 active:not-disabled:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3";
const COMPOSER_STOP_PILL_CLASS =
  "h-7 min-h-7 flex-none rounded-pill border border-line-subtle bg-subpane px-2 text-ink-muted hover:border-line-danger hover:bg-danger-surface hover:text-danger";
type ControlsSnapshot = {
  placeholder: string;
  stop: ComposerStopConfig;
  submit: ComposerSubmitConfig;
};
type ManagedComposerProps = Pick<
  UnifiedChatComposerProps,
  | "layout"
  | "formClass"
  | "showDropHint"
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

/** Polymorphic session adapter unifying Personal Coding, Build Agent, and Orchestrator/Planning. */
export function createChatSessionAdapter(input: {
  shell: DesktopShellContextValue;
  assistant: DesktopAssistantContextValue;
  coding: () => PersonalCodingController | undefined;
}) {
  const { shell, assistant, coding } = input;
  const {
    permissions,
    board,
    pending,
    commands,
    modelRelayConfigured,
    assistantTicketID,
    store,
    studio,
  } = shell;
  const {
    conversationSelection,
    agentState,
    presentation,
    assistantContextLoading,
    assistantPending,
  } = assistant;

  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [threadDraft, setThreadDraft] = createSignal("");
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>();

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
        : assistantContextLoading() || !board.selectedProject();

  const ideFile = createMemo(() => {
    const file = store.activeIDEFile;
    return isBuild() && presentation.canPromptBuild() && file?.path && dismissedFile() !== file.path
      ? file
      : undefined;
  });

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

  const queue = createKeyedPromptQueue<StoredQueuedItem>({
    key: () =>
      mode() === "coding"
        ? `coding:${coding()?.queueKey() ?? "none"}`
        : isBuild()
          ? `build:${presentation.threadChange()?.id ?? "none"}`
          : `plan:${conversationSelection.key()}`,
    storage: modeQueueStorage,
    mode: () => (mode() === "coding" ? "one" : "all"),
    canDrain: () => {
      if (mode() === "coding") {
        const c = coding();
        return Boolean(c?.canSendLive(false) && !c.ui.queueDrainPaused);
      }
      if (isBuild())
        return (
          Boolean(presentation.threadChange()) &&
          presentation.canPromptBuild() &&
          !presentation.agentTurnBusy() &&
          !isReviewTurn() &&
          !pending() &&
          !assistantContextLoading()
        );
      return browserOnline() && !assistantPending() && !assistantContextLoading();
    },
    send: (taken, key) => {
      if (key.startsWith("coding:")) {
        const [c, next] = [coding(), taken[0]];
        if (!c || !next) return Promise.resolve(true);
        const codingMode = next.codingMode ?? c.mode();
        c.setMode(codingMode);
        return c.sendPrompt({ text: next.text, mode: codingMode });
      }
      const joined = taken.map((i) => i.text).join("\n\n");
      return key.startsWith("build:")
        ? commands.codingCommands.sendBuildText(joined)
        : commands.conversationCommands.sendProjectMessage(joined, undefined, taken.at(-1)?.focus);
    },
    onSendFailure: (key) => {
      if (key.startsWith("coding:")) coding()?.patchUi({ queueDrainPaused: true });
    },
  });

  const draft = () => coding()?.draft() ?? threadDraft();
  const setDraft = (v: string) => (coding() ? coding()?.setDraft(v) : setThreadDraft(v));

  const clearThreadInput = (expectedText?: string) => {
    const el = textareaEl();
    if (
      expectedText !== undefined &&
      (el ? readAttachmentContent(el) : threadDraft()).trim() !== expectedText
    )
      return;
    setThreadDraft("");
    if (el) {
      setTextareaValue(el, "", { dispatchInput: true });
      el.form?.reset();
    }
  };

  const submitCoding = (c: PersonalCodingController, forceQueue: boolean) => {
    const text = c.draft().trim();
    if (!text) return;
    const codingMode = c.mode();
    c.setDraft("");
    setTextareaValue(textareaEl(), "");
    c.patchUi({ queueDrainPaused: false });
    const requeue = () => {
      c.patchUi({ queueDrainPaused: true });
      queue.enqueue({ id: crypto.randomUUID(), text, codingMode }, true);
    };
    if (!forceQueue && c.canSendLive(false) && !queue.items().length)
      return void c.sendPrompt({ text, mode: codingMode }, () => {
        if (!untrack(c.draft).trim()) {
          c.setDraft(text);
          return setTextareaValue(textareaEl(), text);
        }
        requeue();
      });
    if (!forceQueue && c.canSendLive(true))
      return void c.sendPrompt({ text, mode: codingMode, delivery: "steer" }, requeue);
    queue.enqueue({ id: crypto.randomUUID(), text, codingMode });
  };

  const submitBuild = (rawText: string) => {
    if (!permissions.canDevelopProject() || board.blockersFor(assistantTicketID() ?? "").length > 0)
      return;
    if (!presentation.canPromptBuild()) return void commands.codingCommands.startAgent();
    if (isReviewTurn()) return;
    const file = ideFile();
    const prefix = file ? `[Active file: ${file.path}]\n` : "";
    const text = prefix && rawText && !rawText.startsWith(prefix) ? `${prefix}${rawText}` : rawText;
    if (!text) return;
    if (presentation.agentTurnBusy()) {
      queue.enqueue({ id: crypto.randomUUID(), text });
      return clearThreadInput();
    }
    void commands.codingCommands.sendBuildText(text, () => clearThreadInput(rawText));
  };

  const submitPlan = (rawText: string) => {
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
    if (!rawText) return;
    if (!browserOnline() || assistantPending()) {
      const focus = studio.activeStudioFocus();
      queue.enqueue({ id: crypto.randomUUID(), text: rawText, ...(focus ? { focus } : {}) });
      return clearThreadInput();
    }
    if (!assistantContextLoading())
      void commands.conversationCommands.sendProjectMessage(rawText, undefined, undefined, () =>
        clearThreadInput(rawText),
      );
  };

  function submit(event?: Event, forceQueue = false) {
    event?.preventDefault();
    const c = coding();
    if (c) return submitCoding(c, forceQueue);
    const el = textareaEl();
    const rawText = (el ? readAttachmentContent(el) : threadDraft()).trim();
    if (isBuild()) submitBuild(rawText);
    else submitPlan(rawText);
  }

  const codingPinnedStatus = (c: PersonalCodingController): PinnedChatStatus | undefined => {
    if (!c.isAvailable() && queue.items().length > 0 && !c.isWorking())
      return {
        failed: false,
        running: true,
        ticketRunning: false,
        text: t("desktop.workspaceWaking"),
      };
    if (c.isWorking())
      return {
        failed: false,
        running: true,
        ticketRunning: false,
        text: t("desktop.sessionStateWorking"),
        detail: c.activeToolLabel(),
      };
    if (c.view()?.state === "failed")
      return {
        failed: true,
        running: false,
        ticketRunning: false,
        text: t("common.chatActivityFailed"),
        detail: c.lastError(),
      };
    return undefined;
  };

  const ticketPinnedStatus = (): PinnedChatStatus | undefined => {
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
    const agentFailed = presentation.agentViewLoaded() && agentState.agent().state === "failed";
    return change.state === "failed" || agentFailed
      ? {
          failed: true,
          running: false,
          ticketRunning: false,
          text: t("common.chatActivityFailed"),
          detail: agentState.agent().lastError || change.failure,
        }
      : undefined;
  };

  const pinnedStatus = createMemo<PinnedChatStatus | undefined>(() => {
    if (!browserOnline())
      return {
        failed: false,
        offline: true,
        running: false,
        ticketRunning: false,
        text: t("desktop.offlineStatus"),
        detail: t("desktop.offlineSendsOnline"),
      };
    const c = coding();
    return c ? codingPinnedStatus(c) : ticketPinnedStatus();
  });

  const buildSubmit = (
    a: ReturnType<typeof agentState.agent>,
    canPrompt: boolean,
    busy: boolean,
    canQueue: boolean,
    relay: boolean,
  ): ComposerSubmitConfig => {
    const disabled =
      pending() ||
      assistantContextLoading() ||
      !presentation.agentViewLoaded() ||
      (!canPrompt && !relay) ||
      board.blockersFor(assistantTicketID() ?? "").length > 0;
    if (canQueue) {
      return {
        show: true,
        disabled,
        icon: "send",
        class: COMPOSER_LABELED_SUBMIT_CLASS,
        label: t("desktop.queueShort"),
        srLabel: t("desktop.queueShort"),
        ariaLabel: t("desktop.queueMessageAria"),
        tip: t("desktop.queueNextMessageTip"),
        tipKbd: "Enter",
      };
    }
    const title = relay ? buildAgentHint(a) : t("desktop.connectModelBeforeImplement");
    if (canPrompt) {
      return {
        show: !busy,
        disabled,
        icon: "send",
        srLabel: t(a.state === "stopped" ? "common.resume" : "common.send"),
        ariaLabel: t("desktop.sendMessage"),
        title,
      };
    }
    const failed = a.state === "failed";
    return {
      show: !busy,
      disabled,
      icon: "play",
      label: t(failed ? "common.retry" : "common.start"),
      srLabel: t(a.state === "stopped" ? "common.resume" : "common.send"),
      ariaLabel: t(failed ? "desktop.retryImplementation" : "desktop.startImplementation"),
      title,
    };
  };

  const codingControls = (c: PersonalCodingController): ControlsSnapshot => {
    const working = c.isWorking();
    return {
      placeholder: working
        ? t("desktop.steerPlaceholder")
        : t(
            c.mode() === "plan"
              ? "desktop.codingPlanPlaceholder"
              : "desktop.codingBuildPlaceholder",
            { space: t("desktop.ide") },
          ),
      stop: {
        show: working,
        class: COMPOSER_STOP_PILL_CLASS,
        ariaLabel: t("common.stop"),
        onStop: () => void c.stop(),
      },
      submit: {
        disabled: !c.draft().trim() || c.busyAction() === "sending",
        ...(working
          ? { class: COMPOSER_LABELED_SUBMIT_CLASS, label: t("desktop.steerShort") }
          : {}),
        ariaLabel: t(working ? "desktop.steerMessageAria" : "common.send"),
        tip: t(working ? "desktop.steerMessageTip" : "desktop.sendMessage"),
        tipKbd: "Enter",
      },
    };
  };

  const planControls = (): ControlsSnapshot => {
    const [busy, reply] = [assistantPending(), activeReply()];
    const queueing = !reply && (busy || !browserOnline());
    const placeholder = reply
      ? reply.question.type === "free-text"
        ? reply.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
        : t("desktop.customAnswerPlaceholder")
      : queueing
        ? t("desktop.queueNextMessagePlaceholder")
        : presentation.conversationPlaceholder();
    return {
      placeholder,
      stop: {
        show: busy,
        class: COMPOSER_STOP_PILL_CLASS,
        ariaLabel: t("desktop.stopResponse"),
        onStop: () => void commands.conversationCommands.stopProjectTurn(),
      },
      submit: {
        disabled: inputDisabled() || (Boolean(reply) && !browserOnline()),
        ...(queueing
          ? { class: COMPOSER_LABELED_SUBMIT_CLASS, label: t("desktop.queueShort") }
          : {}),
        srLabel: t(queueing ? "desktop.queueShort" : "common.send"),
        ariaLabel: t(queueing ? "desktop.queueMessageAria" : "desktop.sendMessage"),
        tip: t(queueing ? "desktop.queueNextMessageTip" : "desktop.sendMessage"),
        tipKbd: "Enter",
      },
    };
  };

  const controls = createMemo((): ControlsSnapshot => {
    const c = coding();
    if (c) return codingControls(c);
    if (!isBuild()) return planControls();
    const [a, canPrompt, busy, relay] = [
      agentState.agent(),
      presentation.canPromptBuild(),
      presentation.agentTurnBusy(),
      modelRelayConfigured(),
    ];
    return {
      placeholder: t(
        a.state === "failed"
          ? "desktop.placeholderBuildFailed"
          : a.state !== "stopped" && busy
            ? "desktop.queueNextMessagePlaceholder"
            : "desktop.placeholderBuildDefault",
      ),
      stop: {
        show: showingBuildStop(),
        disabled: pending(),
        class: COMPOSER_STOP_PILL_CLASS,
        ariaLabel: t("desktop.stopCoding"),
        srLabel: t("common.stop"),
        onStop: () => Date.now() - stopShownAt() >= 350 && void commands.codingCommands.stopAgent(),
      },
      submit: buildSubmit(
        a,
        canPrompt,
        busy,
        showingBuildStop() && canPrompt && !isReviewTurn(),
        relay,
      ),
    };
  });

  const composerConfig = createMemo(() => {
    const [c, ctrl] = [coding(), controls()];
    const shared = {
      ...ctrl,
      ariaLabel: t(
        !c && activeReply() ? "common.chatCustomAnswerAria" : "desktop.messageConversationAria",
      ),
    };
    if (c)
      return {
        composer: {
          ...shared,
          layout: "stacked",
          textareaClass: "text-sm",
          value: c.draft(),
          showTextarea: true,
          showDropHint: true,
          showVoice: true,
          voiceDisabled: false,
          disabled: false,
        } satisfies ManagedComposerProps,
        shellClass: undefined,
        focus: undefined,
        showQueueBtn: c.isWorking() && c.draft().trim().length > 0,
        showComposer: true,
        historicalNotice: false,
        showModelRelayNote: false,
      };
    const build = isBuild();
    const canPrompt = !build || presentation.canPromptBuild();
    return {
      composer: {
        ...shared,
        layout: "grid",
        formClass: build
          ? "build-composer"
          : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden",
        textareaKey: scope(),
        showTextarea: canPrompt,
        showDropHint: canPrompt,
        attachments: {
          scopeKey: scope(),
          privacy: (build || assistantTicketID() ? "send" : "personal") as "send" | "personal",
        },
        showVoice: !build || (presentation.canPromptBuild() && !isReviewTurn()),
        voiceDisabled: build ? pending() || assistantContextLoading() : inputDisabled(),
        disabled: inputDisabled(),
      } satisfies ManagedComposerProps,
      shellClass: `${SHELL_EXTRA} ${presentation.pendingInterview() ? "interview-active min-h-0 p-0" : "p-0"}`,
      focus: !build && !assistantTicketID() ? studio.activeStudioFocus() : undefined,
      showQueueBtn: false,
      showComposer: !build || (permissions.canDevelopProject() && presentation.agentCanRun()),
      historicalNotice: presentation.historicalCoding(),
      showModelRelayNote: build && !modelRelayConfigured(),
    };
  });

  return {
    mode,
    coding,
    isBuild,
    scope,
    inputDisabled,
    activeReply,
    hasUnsentDraft: () => {
      const c = coding();
      if (c) return Boolean(c.draft().trim());
      return Boolean(textareaEl()?.isConnected && threadDraft().trim());
    },
    pinnedStatus,
    ideFile,
    dismissIdeFile: (path: string) => setDismissedFile(path),
    textareaEl,
    bindTextarea(el: HTMLTextAreaElement, notifyReady: () => void) {
      setTextareaEl(el);
      if (!coding()) agentState.restoreMessageDraft(el, scope, setThreadDraft);
      notifyReady();
    },
    setDraft,
    submit,
    onKeyDown(e: KeyboardEvent) {
      const c = coding();
      if (c && isCodingModeShortcut(e)) {
        e.preventDefault();
        return c.setMode(toggleCodingMode(c.mode()));
      }
      if (c?.isWorking() && isAltEnter(e)) {
        e.preventDefault();
        return submit(undefined, true);
      }
      composerKeyDown(e);
    },
    onTranscript: (transcript: string) =>
      dictateIntoTextarea(textareaEl(), transcript, { fallback: draft(), onValue: setDraft }),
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
    queueProps: createMemo(() => {
      const [c, messages] = [coding(), queue.items()];
      const badge = c ? t("desktop.formQueuedCount", { count: messages.length }) : undefined;
      return {
        messages,
        pills: Boolean(c),
        badge,
        ariaLabel: badge,
        statusNote: c && !c.isAvailable() ? t("desktop.workspaceWaking") : undefined,
        paused: c?.ui.queueDrainPaused,
        onRetry: c ? () => c.patchUi({ queueDrainPaused: false }) : undefined,
        online: mode() === "plan" ? browserOnline() : true,
        onRemove(id: string) {
          if (c) c.patchUi({ queueDrainPaused: false });
          queue.remove(id);
        },
      };
    }),
    composerConfig,
    viewport: createMemo(() => ({
      resetKey: coding()?.queueKey() ?? conversationSelection.key(),
      itemCount: coding()
        ? (coding()?.view()?.messages.length ?? 0)
        : presentation.visibleConversation().length,
      ariaLive: coding() ? undefined : ("polite" as const),
      class: coding() ? undefined : "scroll-auto",
    })),
    queuedCount: () => queue.items().length,
  };
}

export type ChatSessionAdapter = ReturnType<typeof createChatSessionAdapter>;
