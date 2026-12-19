import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { PersonalCodingChangeReceipt } from "../../coding/workspace/personal-coding-form-card";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { type TranslationKey, t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import {
  interviewReplyLabel,
  nextReviewTicketID,
  resolveComposerControls,
  resolveStageContext,
} from "./assistant-presentation";
import {
  bindComposerRequestSync,
  ChatObjectPicker,
  ComposerFocusStrip,
  ComposerShell,
  composerKeyDown,
  createKeyedPromptQueue,
  createPersistedQueueStorage,
  dictateIntoTextarea,
  QueuedMessagesStrip,
  resizeComposer,
  type StoredQueuedItem,
  setTextareaValue,
  UnifiedChatComposer,
} from "./chat-primitives";
import {
  activeIDEFile,
  type DesktopActionsContextValue,
  type DesktopAssistantContextValue,
  type DesktopProjectContextValue,
  type InterviewReplyTarget,
  useDesktopActions,
  useDesktopAssistant,
  useDesktopLayout,
  useDesktopProject,
  useDesktopSession,
} from "./desktop-space-state";
import { buildAgentStatus } from "./kabiro-agent-state";
import { RunningTasksFooter } from "./orchestrator-chrome";
import type { PersonalCodingController } from "./personal-coding-state";
import { isCodingModeShortcut, toggleCodingMode } from "./window-header";

const SHELL_EXTRA =
  "gap-0 has-[.agent-composer[data-drop-target=true]]:border-river-deep has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))] has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)] [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";
const CODING_MODE_TRIGGER =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink transition-colors hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus [&_svg]:size-3 [&_svg]:text-ink-faint";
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
const outboxStorage = createPersistedQueueStorage<StoredQueuedItem>(
  "local",
  "kabiro:chat-outbox:v1",
);
const buildQueueStorage = createPersistedQueueStorage<StoredQueuedItem>(
  "session",
  "kabiro:build-queue:v1",
);

const ContextStrip = (props: { class: string; children: JSX.Element; trailing?: JSX.Element }) => (
  <div
    class={[
      "chat-composer-context-strip flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle text-xs",
      props.class,
    ]}
    role="status"
  >
    <span class="chat-composer-context-label min-w-0 truncate">{props.children}</span>
    {props.trailing}
  </div>
);

function submitBuild(
  event: SubmitEvent,
  deps: { assistant: DesktopAssistantContextValue; actions: DesktopActionsContextValue },
  textarea: HTMLTextAreaElement | undefined,
  ideFile: { path: string } | undefined,
  enqueue: (item: StoredQueuedItem) => void,
) {
  if (!deps.assistant.presentation.canPromptBuild()) {
    event.preventDefault();
    return void deps.actions.commands.codingCommands.startAgent();
  }
  if (deps.assistant.agentState.agent().turn?.purpose === "review") return event.preventDefault();
  if (ideFile && textarea?.value.trim()) {
    const prefix = `[Active file: ${ideFile.path}]\n`;
    if (!textarea.value.startsWith(prefix)) textarea.value = `${prefix}${textarea.value}`;
  }
  if (!deps.assistant.presentation.agentTurnBusy())
    return void deps.actions.commands.codingCommands.promptAgent(event);
  event.preventDefault();
  const text = textarea ? readAttachmentContent(textarea).trim() : "";
  if (!textarea || !text) return;
  enqueue({ id: crypto.randomUUID(), text });
  setTextareaValue(textarea, "", { dispatchInput: true });
  (event.currentTarget as HTMLFormElement).reset();
}

function submitOrchestratorForm(input: {
  event: SubmitEvent;
  project: DesktopProjectContextValue;
  assistant: DesktopAssistantContextValue;
  actions: DesktopActionsContextValue;
  isBuild: boolean;
  textarea: HTMLTextAreaElement | undefined;
  ideFile: { path: string } | undefined;
  reply: InterviewReplyTarget | undefined;
  enqueueBuild: (item: StoredQueuedItem) => void;
  enqueuePlan: (item: StoredQueuedItem) => void;
}) {
  if (input.isBuild)
    return submitBuild(input.event, input, input.textarea, input.ideFile, input.enqueueBuild);
  const { event, project, assistant, actions, reply, enqueuePlan } = input;
  const form = event.currentTarget as HTMLFormElement;
  const field = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  const text = field ? readAttachmentContent(field).trim() : "";
  if (reply) {
    event.preventDefault();
    if (!text && !reply.selectedOptionIds.length) return;
    form.reset();
    return void actions.commands.conversationCommands.submitInterviewAnswer(
      reply.entryID,
      reply.question,
      {
        selectedOptionIds:
          reply.question.type === "single-select" && text ? [] : reply.selectedOptionIds,
        customText: text,
      },
    );
  }
  if (!browserOnline() || assistant.assistantPending()) {
    event.preventDefault();
    if (!text) return;
    const focus = project.studio.activeStudioFocus();
    enqueuePlan({ id: crypto.randomUUID(), text, ...(focus ? { focus } : {}) });
    form.reset();
    return setTextareaValue(field ?? undefined, "", { dispatchInput: true, resize: false });
  }
  void actions.commands.conversationCommands.sendConversationMessage(event);
}

function CodingModeMenu(props: { c: PersonalCodingController }) {
  return (
    <>
      <Menu>
        <MenuTrigger
          type="button"
          class={CODING_MODE_TRIGGER}
          aria-label={t("desktop.codingMode")}
          data-tip={t("desktop.codingModeShiftTabTip")}
          data-tip-speed="quick"
        >
          <span>{t(props.c.mode() === "plan" ? "desktop.codingModePlan" : "common.build")}</span>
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
      <Show when={!props.c.isAvailable()}>
        <span class="min-w-0 truncate font-sans text-[11px] text-ink-faint">
          {t("desktop.workspaceWaking")}
        </span>
      </Show>
    </>
  );
}

function ComposerStatusHeaders(props: {
  coding: PersonalCodingController | undefined;
  isBuild: boolean;
  activeReply: InterviewReplyTarget | undefined;
  dismissedCtx: string;
  onDismissCtx: (key: string) => void;
}) {
  const session = useDesktopSession();
  const project = useDesktopProject();
  const layout = useDesktopLayout();
  const { conversationState, agentState, presentation } = useDesktopAssistant();
  const actions = useDesktopActions();
  const { signals } = project;
  const { windowState } = layout;
  const agent = () => agentState.agent();
  const stageCtx = createMemo(() => {
    if (props.coding || props.activeReply || windowState.chatExpanded()) return undefined;
    const ctx = resolveStageContext({ session, project, layout, actions });
    return ctx && ctx.key !== props.dismissedCtx ? ctx : undefined;
  });
  const buildStatus = createMemo(() => {
    if (!props.isBuild || !presentation.threadChange()) return undefined;
    if (!presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
    return agent().state === "idle" && !presentation.agentCanRun()
      ? t("desktop.buildUnavailable")
      : buildAgentStatus(agent());
  });
  const changeState = () => presentation.threadChange()?.state;
  const dirty = () => props.coding?.view()?.dirtyFiles ?? [];

  return (
    <>
      <Show when={props.coding?.composerError()}>
        {(msg) => (
          <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>
      <Show
        when={
          props.coding &&
          !props.coding.isWorking() &&
          !props.coding.view()?.pendingForm &&
          dirty().length > 0
            ? props.coding
            : undefined
        }
      >
        {(c) => (
          <PersonalCodingChangeReceipt
            dirtyFiles={dirty()}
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
        )}
      </Show>
      <Show when={stageCtx()}>
        {(row) => (
          <ContextStrip
            class="is-viewing bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-ink-muted"
            trailing={
              <span class="inline-flex flex-none items-center gap-1.5">
                <button
                  type="button"
                  class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                  onClick={() => row().onAction()}
                >
                  {row().actionLabel}
                </button>
                <button
                  type="button"
                  class="inline-grid size-4 place-items-center border-0 rounded-pill bg-transparent p-0 text-ink-faint cursor-pointer hover:text-ink [&_svg]:size-2.5"
                  aria-label={t("desktop.dismissContextAria")}
                  onClick={() => props.onDismissCtx(row().key)}
                >
                  <Icon name="close" />
                </button>
              </span>
            }
          >
            {t("desktop.viewingPrefix")}{" "}
            <strong class="font-medium text-ink">{row().emphasis}</strong>
            <Show when={row().subtitle}>
              {(sub) => <span class="chat-composer-context-title text-ink-faint"> · {sub()}</span>}
            </Show>
          </ContextStrip>
        )}
      </Show>
      <Show when={!props.coding && !props.activeReply && !stageCtx() && buildStatus()}>
        {(status) => (
          <ContextStrip class="is-build bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-ink-muted">
            {status()}
          </ContextStrip>
        )}
      </Show>
      <Show when={!props.coding}>
        <div class="assistant-context-row flex w-full flex-col gap-1.5 px-3 pt-2 [&:not(:has(>*))]:hidden">
          <AgentBlockers
            projectID={signals.selectedProjectID()}
            mode={presentation.conversationMode()}
            settingsOpen={windowState.workspaceView() === "settings"}
            onSettings={() => actions.controllers.workspaceActions.openSettings()}
            turn={
              props.isBuild && presentation.threadChange()
                ? agent().turn
                : conversationState.current()?.turn
            }
          />
        </div>
        <Show when={props.isBuild && Boolean(agent().lastError)}>
          <p class="inline-error" role="alert">
            {agent().lastError}
          </p>
        </Show>
        <Show when={props.isBuild && presentation.agentViewLoaded() && !presentation.agentCanRun()}>
          <p class="agent-unavailable m-1 py-2 px-3 border-0 rounded-xs text-ink-muted bg-metadata text-sm">
            {changeState() === "starting"
              ? t("desktop.branchPendingNotice")
              : t("desktop.ticketReadOnlyNotice", {
                  state: t(
                    (changeState() ? CHANGE_STATE_KEYS[changeState() ?? ""] : undefined) ??
                      "desktop.stateUnavailable",
                  ),
                })}
          </p>
        </Show>
      </Show>
    </>
  );
}

const isAltEnter = (e: KeyboardEvent) =>
  e.key === "Enter" &&
  e.altKey &&
  !e.shiftKey &&
  !e.metaKey &&
  !e.ctrlKey &&
  !e.isComposing &&
  e.keyCode !== 229;

/** Single unified composer shell for Personal Coding, Build, and Orchestrator/Planning modes. */
export function AssistantComposer(props: {
  codingController?: PersonalCodingController | undefined;
  showExpandedSidebar?: boolean | undefined;
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenCodingSession?: ((sessionId: string) => void) | undefined;
}) {
  const session = useDesktopSession();
  const project = useDesktopProject();
  const assistant = useDesktopAssistant();
  const actions = useDesktopActions();
  const { signals, board, studio } = project;
  const {
    conversationSelection,
    conversationState,
    agentState,
    presentation,
    assistantContextLoading,
    assistantPending,
  } = assistant;
  const { pending, controllers } = actions;
  const { spaceActions, composerRequests, codingCommands, conversationCommands } = actions.commands;

  const [dismissedCtx, setDismissedCtx] = createSignal("");
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>();

  const coding = () => props.codingController;
  const isBuild = () => !coding() && presentation.conversationMode() === "build";
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingBuildStop = () => isBuild() && presentation.agentTurnBusy();
  const canQueueBuild = () =>
    showingBuildStop() && presentation.canPromptBuild() && !isReviewTurn();
  const stopShownAt = createMemo<number>((prev = 0) =>
    showingBuildStop() ? prev || Date.now() : 0,
  );
  const activeReply = createMemo<InterviewReplyTarget | undefined>(() => {
    if (coding() || !presentation.pendingInterview()) return undefined;
    const entry = presentation.currentInterviewQuestion();
    const question = entry ? conversationQuestion(entry) : undefined;
    return entry && question
      ? {
          entryID: entry.id,
          question,
          selectedOptionIds: [],
          label: interviewReplyLabel(signals.assistantTicketID()),
        }
      : undefined;
  });
  const ideFile = createMemo(() => {
    const file = activeIDEFile();
    return isBuild() && presentation.canPromptBuild() && file?.path && dismissedFile() !== file.path
      ? file
      : undefined;
  });
  const scope = () =>
    agentState.agentCommandScope(
      isBuild() ? "change-prompt" : "project-message",
      isBuild() ? presentation.threadChange()?.id : undefined,
    );
  const inputDisabled = () =>
    coding()
      ? false
      : isBuild()
        ? pending() || assistantContextLoading() || isReviewTurn()
        : assistantContextLoading() || !board.selectedProject();

  const buildQueue = createKeyedPromptQueue<StoredQueuedItem>({
    key: () => presentation.threadChange()?.id ?? "none",
    storage: buildQueueStorage,
    canDrain: () =>
      isBuild() &&
      Boolean(presentation.threadChange()) &&
      presentation.canPromptBuild() &&
      !presentation.agentTurnBusy() &&
      !isReviewTurn() &&
      !pending() &&
      !assistantContextLoading(),
    send: (taken) => codingCommands.sendBuildText(taken.map((i) => i.text).join("\n\n")),
  });
  const outbox = createKeyedPromptQueue<StoredQueuedItem>({
    key: () => conversationSelection.key(),
    storage: outboxStorage,
    canDrain: () =>
      !coding() &&
      !isBuild() &&
      browserOnline() &&
      !assistantPending() &&
      !assistantContextLoading(),
    send: (taken) =>
      conversationCommands.sendProjectMessage(
        taken.map((i) => i.text).join("\n\n"),
        undefined,
        undefined,
        taken.at(-1)?.focus,
      ),
  });

  const notifyReady = bindComposerRequestSync({
    controller: composerRequests,
    textarea: () => coding()?.textareaElement() ?? textareaEl(),
    disabled: inputDisabled,
    blocked: () => !coding() && assistantContextLoading(),
    onApplyText: (nextText, req, el) => {
      const c = coding();
      if (c) {
        if (!req.replace && untrack(c.draft).trim()) return;
        c.setDraft(nextText);
        queueMicrotask(() => {
          resizeComposer(el);
          if (req.replace) el.setSelectionRange(nextText.length, nextText.length);
        });
      } else if ((req.replace || !el.value.trim()) && (!inputDisabled() || !req.replace)) {
        setTextareaValue(el, nextText, {
          dispatchInput: true,
          moveCaretToEnd: Boolean(req.replace),
        });
      }
    },
  });

  const controls = createMemo(() =>
    resolveComposerControls({
      session,
      project,
      assistant,
      actions,
      coding: coding(),
      isBuild: isBuild(),
      canQueueBuild: canQueueBuild(),
      showingBuildStop: showingBuildStop(),
      stopShownAt: stopShownAt(),
      inputDisabled: inputDisabled(),
      reply: activeReply(),
    }),
  );

  const view = createMemo(() => {
    const c = coding();
    if (c) {
      const items = c.promptQueue.items();
      return {
        c,
        items,
        badge: t("desktop.formQueuedCount", { count: items.length }),
        shellClass: undefined,
        formClass: undefined,
        attachments: undefined,
        focus: undefined,
        showVoice: true,
        voiceDisabled: false,
        showQueueBtn: c.isWorking() && c.draft().trim().length > 0,
      };
    }
    const build = isBuild();
    const items = build ? buildQueue.items() : outbox.items();
    return {
      c: undefined,
      items,
      badge: undefined,
      shellClass: `${SHELL_EXTRA} ${presentation.pendingInterview() ? "interview-active min-h-0 p-0" : "p-0"}`,
      formClass: build
        ? "build-composer"
        : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden",
      attachments: {
        scopeKey: scope(),
        privacy: (build || signals.assistantTicketID() ? "send" : "personal") as
          | "send"
          | "personal",
      },
      focus: !build && !signals.assistantTicketID() ? studio.activeStudioFocus() : undefined,
      showVoice: !build || (presentation.canPromptBuild() && !isReviewTurn()),
      voiceDisabled: build ? pending() || assistantContextLoading() : inputDisabled(),
      showQueueBtn: false,
    };
  });

  return (
    <ComposerShell class={view().shellClass}>
      <Show
        when={coding() || !presentation.historicalCoding()}
        fallback={
          <div class="px-3 py-2">
            <div
              class="agent-activity-notice m-0 grid gap-1.5 py-1.5 px-0 text-ink-muted text-xs [&_p]:m-0"
              role="status"
            >
              <p>{t("desktop.historicalCodingNotice")}</p>
              <Show
                when={
                  conversationState.current()?.codingHistory &&
                  !conversationState.current()?.codingHistory?.messagesAvailable
                }
              >
                <p>{t("desktop.historicalCodingUnavailable")}</p>
              </Show>
              <Show when={presentation.retainedCodingDraft()}>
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
                        scope={conversationSelection.key()}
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
                  conversationSelection.setSelections((prev) => ({
                    ...prev,
                    [conversationSelection.scope()]:
                      conversationState.current()?.activeCodingContextId ?? "original",
                  }))
                }
              >
                {t("desktop.returnToActiveCoding")}
              </button>
            </div>
          </div>
        }
      >
        <ComposerStatusHeaders
          coding={coding()}
          isBuild={isBuild()}
          activeReply={activeReply()}
          dismissedCtx={dismissedCtx()}
          onDismissCtx={setDismissedCtx}
        />
        <QueuedMessagesStrip
          messages={view().items}
          pills={Boolean(view().c)}
          badge={view().badge}
          ariaLabel={view().badge}
          statusNote={
            view().c && !view().c?.isAvailable() ? t("desktop.workspaceWaking") : undefined
          }
          paused={view().c?.ui.queueDrainPaused}
          onRetry={view().c ? () => view().c?.patchUi({ queueDrainPaused: false }) : undefined}
          online={view().c || isBuild() ? true : browserOnline()}
          onRemove={(id) => {
            const c = coding();
            if (c) {
              c.patchUi({ queueDrainPaused: false });
              return c.promptQueue.remove(id);
            }
            return isBuild() ? buildQueue.remove(id) : outbox.remove(id);
          }}
        />
        <ComposerFocusStrip
          focus={view().focus}
          onClear={() => studio.setActiveStudioFocus(undefined)}
        />
        <Show when={coding() || !isBuild() || presentation.agentCanRun()}>
          <UnifiedChatComposer
            board={coding() ? undefined : board}
            layout={coding() ? "stacked" : "grid"}
            formClass={view().formClass}
            showDropHint={!isBuild() || presentation.canPromptBuild()}
            onSubmit={(event) => {
              const c = coding();
              if (c) return void c.submit(event, false);
              submitOrchestratorForm({
                event,
                project,
                assistant,
                actions,
                isBuild: isBuild(),
                textarea: textareaEl(),
                ideFile: ideFile(),
                reply: activeReply(),
                enqueueBuild: buildQueue.enqueue,
                enqueuePlan: outbox.enqueue,
              });
            }}
            beforeTextarea={
              <Show when={ideFile()}>
                {(file) => {
                  const name = () => file().path.split("/").pop() ?? file().path;
                  return (
                    <div class="col-span-full flex items-center gap-1.5 mb-1">
                      <span
                        class="inline-flex items-center gap-1 h-6 px-2 border border-line-subtle rounded-pill bg-glass-subtle text-ink-muted text-[11px] font-mono"
                        title={file().path}
                      >
                        <span>@{name()}</span>
                        <button
                          type="button"
                          class="inline-grid place-items-center size-4 border-0 bg-transparent text-ink-faint hover:text-ink cursor-pointer"
                          aria-label={t("desktop.removeFileContextAria", { file: name() })}
                          onClick={() => setDismissedFile(file().path)}
                        >
                          ×
                        </button>
                      </span>
                    </div>
                  );
                }}
              </Show>
            }
            afterTextarea={
              <Show when={coding()}>
                <ChatObjectPicker
                  tickets={board.ticketList()}
                  textarea={() => coding()?.textareaElement()}
                />
              </Show>
            }
            showTextarea={Boolean(coding()) || !isBuild() || presentation.canPromptBuild()}
            textareaKey={coding() ? undefined : scope()}
            textareaClass={coding() ? "text-sm" : undefined}
            value={coding()?.draft()}
            onValueChange={(v) => coding()?.setDraft(v)}
            onKeyDown={(e) => {
              const c = coding();
              if (c && isCodingModeShortcut(e)) {
                e.preventDefault();
                return c.setMode(toggleCodingMode(c.mode()));
              }
              if (c?.isWorking() && isAltEnter(e)) {
                e.preventDefault();
                return void c.submit(undefined, true);
              }
              composerKeyDown(e);
            }}
            attachments={view().attachments}
            textareaRef={(el) => {
              const c = coding();
              if (c) c.setTextareaElement(el);
              else {
                setTextareaEl(el);
                agentState.restoreMessageDraft(el, scope);
              }
              notifyReady();
            }}
            ariaLabel={t(
              activeReply() ? "common.chatCustomAnswerAria" : "desktop.messageConversationAria",
            )}
            placeholder={controls().placeholder}
            disabled={inputDisabled()}
            toolbarStart={
              <Show
                when={coding()}
                fallback={
                  <Show when={!isBuild() || presentation.canPromptBuild()}>
                    <ChatSkillPicker
                      projectID={signals.selectedProjectID()}
                      workType={isBuild() ? "build" : "planning"}
                      changeID={isBuild() ? presentation.threadChange()?.id : undefined}
                      scope={scope()}
                      disabled={isBuild() ? inputDisabled() : assistantPending()}
                    />
                    <ChatObjectPicker
                      tickets={board.ticketList()}
                      textarea={textareaEl}
                      reviewTicketID={nextReviewTicketID(controllers.inboxState.nextInboxItem())}
                      disabled={inputDisabled()}
                    />
                  </Show>
                }
              >
                {(c) => <CodingModeMenu c={c()} />}
              </Show>
            }
            showVoice={view().showVoice}
            voiceDisabled={view().voiceDisabled}
            onTranscript={(tr) => {
              const c = coding();
              if (c)
                dictateIntoTextarea(c.textareaElement(), tr, {
                  fallback: c.draft(),
                  onValue: c.setDraft,
                });
              else dictateIntoTextarea(textareaEl(), tr);
            }}
            stop={controls().stop}
            extraActions={
              <Show when={view().showQueueBtn}>
                <button
                  type="button"
                  class="inline-flex h-7 max-[760px]:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-pill border border-line-subtle bg-transparent px-2 text-[11px] font-medium text-ink-muted cursor-pointer transition-colors hover:border-line-accent hover:bg-accent/60 hover:text-river-deep"
                  aria-label={t("desktop.queueMessageAria")}
                  data-tip={t("desktop.queueAfterTurnTip")}
                  data-tip-speed="quick"
                  onClick={() => void coding()?.submit(undefined, true)}
                >
                  {t("desktop.queueShort")}
                </button>
              </Show>
            }
            submit={controls().submit}
          />
          <Show when={isBuild() && !session.modelRelayConfigured()}>
            <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
              {t("desktop.modelConnectionRequired")}
            </p>
          </Show>
        </Show>
      </Show>
      <RunningTasksFooter
        projectID={signals.selectedProjectID()}
        changes={signals.changes()}
        tickets={board.ticketList()}
        codingSessions={props.runningCodingSessions}
        excludeTicketID={coding() ? undefined : signals.assistantTicketID()}
        excludeCodingSessionId={coding()?.view()?.sessionId ?? undefined}
        variant="chat"
        onOpenThread={(ticketID) =>
          void (coding()
            ? spaceActions.selectChatTarget(
                { kind: "ticket", ticketID },
                { openDock: !props.showExpandedSidebar },
              )
            : spaceActions.openTicketThread(ticketID))
        }
        onOpenCodingSession={props.onOpenCodingSession}
      />
    </ComposerShell>
  );
}
