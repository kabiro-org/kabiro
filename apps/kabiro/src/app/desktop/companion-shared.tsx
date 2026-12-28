import { type ComponentProps, createMemo, createSignal, For, omit, Show, untrack } from "solid-js";
import {
  type ConversationEntry,
  type InterviewQuestion,
  unansweredClarification,
} from "#domain/conversation";
import { requirementContentInput } from "#domain/requirement";
import { asRecord } from "#domain/schema-primitives";
import { AgentBlockers } from "../../agents/agent/configuration";
import {
  ConversationEntryCard,
  conversationQuestion,
} from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import type { createPersonalCodingController } from "../../coding/workspace/personal-coding-state";
import { ticketReference } from "../../planning/projects/contracts";
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { interviewReplyLabel } from "./assistant-presentation";
import {
  applyDraftFocus,
  ChatScrollViewport,
  ChatWorkingBubble,
  setTextareaValue,
} from "./chat-primitives";
import {
  buildComposerContextEntries,
  buildProjectMentionCatalog,
  type ComposerQueueEntry,
  companionDraftScope,
  normalizeContextEntries,
  selectRunningBuilds,
} from "./companion-context";
import {
  createStandaloneConversation,
  extractInterviewFormAnswer,
  type StandaloneConversationTarget,
} from "./conversation-commands";
import { indexInterviewAnswers, useDraftText } from "./conversation-state";
import {
  activeOrchestratorConversationId,
  type DesktopShellContextValue,
  type InterviewReplyTarget,
  selectedSessionId,
  useDesktopShell,
} from "./desktop-space-state";
import { type ContextChipEntry, KabiroComposer } from "./kabiro-composer";
import { ThreadSwitcher } from "./thread-switcher";

export type { StandaloneConversationTarget };

export type CompanionBannerActivity = {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly badge?: string | undefined;
  readonly label: string;
  readonly actionLabel?: string | undefined;
  readonly pulse?: boolean | undefined;
  readonly onOpen?: (() => void) | undefined;
  readonly onDismiss?: (() => void) | undefined;
};

const TONE_BG = {
  danger: "bg-danger-surface/80 text-danger",
  warning: "bg-warning-soft/55 text-ink",
  success: "bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] text-ink",
  info: "bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] text-ink",
} as const;
const TONE_DOT = {
  danger: "bg-danger",
  warning: "bg-warning",
  success: "bg-success",
  info: "bg-river-deep",
} as const;

export const CompanionActivityBanner = (p: {
  activity: CompanionBannerActivity;
  class?: string | undefined;
}) => (
  <div
    class={[
      "flex flex-none items-center justify-between gap-2 border-b border-line-subtle/65 px-3.5 py-1.5 text-xs",
      TONE_BG[p.activity.tone],
      p.class,
    ]}
    role={p.activity.tone === "danger" ? "alert" : "status"}
  >
    <button
      type="button"
      class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs text-inherit"
      onClick={() => p.activity.onOpen?.()}
    >
      <span
        class={[
          "size-2 flex-none rounded-full",
          TONE_DOT[p.activity.tone],
          p.activity.pulse ? "animate-pulse motion-reduce:animate-none" : "",
        ]}
        aria-hidden="true"
      />
      {p.activity.badge && (
        <span class="flex-none font-mono font-semibold text-river-deep">{p.activity.badge}</span>
      )}
      <span class={["min-w-0 truncate font-medium", p.activity.pulse ? "text-shimmer" : ""]}>
        {p.activity.label}
      </span>
    </button>
    <div class="flex flex-none items-center gap-1.5">
      {p.activity.actionLabel && p.activity.onOpen && (
        <button
          type="button"
          class="cursor-pointer rounded-pill border border-line-accent/60 bg-accent px-2 py-0.5 text-[11px] font-semibold text-river-deep transition-colors hover:bg-river-deep hover:text-ink-inverse"
          onClick={() => p.activity.onOpen?.()}
        >
          {p.activity.actionLabel}
        </button>
      )}
      {p.activity.onDismiss && (
        <button
          type="button"
          class="inline-grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:text-ink [&_svg]:size-3"
          aria-label={t("common.dismiss")}
          onClick={() => p.activity.onDismiss?.()}
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  </div>
);

export const ticketTitleFor = (s: DesktopShellContextValue, ticketID: string) =>
  s.detail()?.ticket.id === ticketID
    ? s.detail()?.ticket.title
    : s.board.ticketIndex().byID.get(ticketID)?.title;

export function notificationToBanner(
  shell: DesktopShellContextValue,
): CompanionBannerActivity | undefined {
  const notif = shell.store.islandNotification;
  if (!notif) return undefined;
  const clear = () =>
    shell.setStore((s) => {
      s.islandNotification = undefined;
    });
  return {
    tone: notif.tone,
    badge: notif.badge,
    label: notif.title,
    actionLabel: notif.onOpen ? t("desktop.openNotificationAction") : undefined,
    onOpen: notif.onOpen
      ? () => {
          const run = notif.onOpen;
          clear();
          run?.();
        }
      : undefined,
    onDismiss: clear,
  };
}

export async function dispatchQueuedMessage(
  shell: DesktopShellContextValue,
  entry: ComposerQueueEntry,
  stopCurrent = false,
) {
  if (entry.isBuild) {
    if (stopCurrent) await shell.commands.coding.stopAgent();
    return void (await shell.commands.coding.sendBuildText(entry.text));
  }
  if (stopCurrent) await shell.commands.conversation.stopProjectTurn();
  await shell.commands.conversation.sendProjectMessage(
    entry.text,
    undefined,
    entry.contextItems,
    undefined,
    {
      preserveComposer: true,
      ...(entry.targetTicketId !== undefined ? { ticketId: entry.targetTicketId } : {}),
    },
  );
}

export const proposalTicketID = (
  entry: Pick<ConversationEntry, "id" | "payload">,
  byID: ReadonlyMap<string, { id: string }>,
) =>
  typeof entry.payload["ticketId"] === "string" && entry.payload["ticketId"].trim()
    ? entry.payload["ticketId"]
    : byID.get(entry.id)?.id;

export function openProposalEntry(
  s: DesktopShellContextValue,
  entry: ConversationEntry,
  options?: { closeDock?: boolean },
) {
  const epic = s.store.epicProposals[entry.id];
  const rawEpic = asRecord(entry.payload["epicProposal"]);
  const epicTitle =
    epic?.epic.title ?? (typeof rawEpic?.["title"] === "string" ? rawEpic["title"].trim() : "");
  if (epic || epicTitle) {
    const ticketID = s.assistantTicketID();
    s.nav.openEphemeral({
      id: `epic-proposal:${entry.id}`,
      view: "epic-proposal",
      label: epicTitle,
      proposalID: entry.id,
      ...(ticketID ? { ticketID } : {}),
    });
    if (options?.closeDock) s.windowState.setAgentOpen(false);
    return;
  }
  const existingID = s.assistantTicketID() ?? proposalTicketID(entry, s.board.ticketIndex().byID);
  if (existingID) return s.nav.selectTicket(existingID);
  const raw = asRecord(entry.payload["ticket"]);
  const [title, rawDesc] = [
    typeof raw?.["title"] === "string" ? raw["title"].trim() : "",
    typeof raw?.["description"] === "string" ? raw["description"].trim() : "",
  ];
  const req = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!title || title.length > 200 || rawDesc.length > 10_000 || !req.success) return;
  const formattedReq = formatRequirementMarkdown({
    ...req.data,
    summary: req.data.summary.trim() === rawDesc ? "" : req.data.summary,
  });
  const description = [rawDesc, formattedReq].filter(Boolean).join("\n\n");
  if (description.length > 10_000) return s.setError(t("desktop.proposalTooLongError"));
  const convId = activeOrchestratorConversationId(s.store.session, s.conversationState.current());
  s.commands.project.openTicketDraft({
    id: entry.id,
    title,
    description,
    ...(convId ? { conversationId: convId } : {}),
  });
}

export function useCompanionSurface(options: {
  shell: DesktopShellContextValue;
  surface: "island" | "sidebar";
  canConsumeComposerRequest: () => boolean;
}) {
  const { shell: s, surface } = options;
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [multiSelection, setMultiSelection] = createSignal<Record<string, string[]>>({});
  const [draft, setDraft] = useDraftText(() => companionDraftScope(s));

  createChangeEffect(
    () => [s.composerRequest(), textareaEl(), options.canConsumeComposerRequest()] as const,
    ([req, el, active]) => {
      if (!req || !active || !el?.isConnected || el.closest("[hidden],[inert]")) return;
      s.consumeComposerRequest(req.seq);
      if (req.text && (req.replace || !untrack(draft).trim())) {
        setDraft(req.text);
        setTextareaValue(el, req.text, { moveCaretToEnd: Boolean(req.replace) });
      }
      if (req.focus && !el.disabled) el.focus({ preventScroll: true });
    },
  );

  const clearInput = (expected?: string) => {
    if (expected !== undefined && draft().trim() !== expected) return;
    setDraft("");
    const el = textareaEl();
    if (el) {
      setTextareaValue(el, "");
      el.form?.reset();
    }
  };
  const queueScope = () => s.conversationScopeKey();
  const submitInterviewReply = (entryID: string, question: InterviewQuestion, rawText: string) => {
    const selected = multiSelection()[entryID] ?? [];
    if (!rawText && !selected.length) return;
    clearInput();
    setMultiSelection((prev) => {
      if (!(entryID in prev)) return prev;
      const { [entryID]: _, ...rest } = prev;
      return rest;
    });
    void s.commands.conversation.submitInterviewAnswer(entryID, question, {
      selectedOptionIds: question.type === "single-select" && rawText ? [] : selected,
      customText: rawText,
    });
  };
  const submitBuild = (rawText: string, isStartBuild: boolean) => {
    if (
      !s.permissions.canDevelopProject() ||
      s.board.blockersFor(s.assistantTicketID() ?? "").length > 0
    )
      return;
    if (isStartBuild) {
      if (!s.modelRelayConfigured()) return;
      clearInput();
      return void s.commands.coding.startAgent(rawText || undefined);
    }
    if (!rawText) return;
    if (s.presentation.agentTurnBusy()) {
      if (s.composerQueue.enqueue(queueScope(), { text: rawText, isBuild: true })) clearInput();
      return;
    }
    void s.commands.coding.sendBuildText(rawText, () => clearInput(rawText));
  };
  const submitIsland = (rawText: string, targetTicket: string | undefined) => {
    const [prevDraftScope, clear] = [companionDraftScope(s), () => clearInput(rawText)];
    if (targetTicket) {
      const ch = s.changes().find((c) => c.id === targetTicket);
      const isTicketBuild =
        (s.assistantTicketID() === targetTicket && s.presentation.conversationMode() === "build") ||
        ch?.state === "active" ||
        ch?.state === "starting";
      s.setStore((st) => {
        st.chatTarget = { kind: "ticket", ticketID: targetTicket };
        st.islandMode = "peek";
      });
      return void (isTicketBuild
        ? s.commands.coding.sendBuildText(rawText, clear)
        : s.commands.conversation.sendProjectMessage(rawText, undefined, undefined, clear, {
            ticketId: targetTicket,
            prevDraftScope,
          }));
    }
    s.setStore((st) => {
      st.chatTarget = { kind: "orchestrator" };
      st.islandMode = "peek";
    });
    if (s.store.session.kind === "draft") s.conversationState.replace(undefined);
    void s.commands.conversation.sendProjectMessage(rawText, undefined, undefined, clear, {
      ticketId: null,
      prevDraftScope,
    });
  };

  return {
    textareaEl,
    setTextareaEl,
    draft,
    setDraft,
    multiSelection,
    setMultiFor: (entryID: string, ids: string[]) =>
      setMultiSelection((prev) => ({ ...prev, [entryID]: ids })),
    clearInput,
    queueScope,
    runningBuilds: createMemo(() => selectRunningBuilds(s)),
    mentionItems: createMemo(() => buildProjectMentionCatalog(s)),
    voiceContextHint: () =>
      s.board.selectedProject()?.name
        ? t("voice.contextHintProject", { project: s.board.selectedProject()?.name ?? "" })
        : t("voice.contextHintDefault"),
    activeReply(enabled: boolean): InterviewReplyTarget | undefined {
      if (!enabled || !s.presentation.pendingInterview()) return undefined;
      const entry = s.presentation.currentInterviewQuestion();
      const question = entry ? conversationQuestion(entry) : undefined;
      return entry && question
        ? {
            entryID: entry.id,
            question,
            label: interviewReplyLabel(entry.body),
            selectedOptionIds: multiSelection()[entry.id] ?? [],
          }
        : undefined;
    },
    contextEntries(ticketID: string | undefined): ContextChipEntry[] {
      if (!ticketID || surface !== "island") return buildComposerContextEntries(s, !ticketID);
      const title = ticketTitleFor(s, ticketID);
      return normalizeContextEntries([
        {
          item: {
            kind: "ticket",
            id: ticketID,
            label: title ? `${ticketReference(ticketID)} · ${title}` : ticketReference(ticketID),
          },
          passive: true,
        },
        ...s.studio.pinnedContextItems().map((item) => ({ item, passive: false })),
      ]);
    },
    placeholder(opts: {
      isBuild?: boolean | undefined;
      isStartBuild?: boolean | undefined;
      replyQuestion?: InterviewQuestion | undefined;
      activeTicketID?: string | undefined;
      contextItems?: readonly ContextChipEntry[] | undefined;
    }): string {
      if (opts.isStartBuild) return t("desktop.placeholderBuildStartGuidance");
      if (opts.isBuild)
        return t(
          s.agentState.agent().state === "failed"
            ? "desktop.placeholderBuildFailed"
            : "desktop.placeholderBuildDefault",
        );
      if (opts.replyQuestion)
        return opts.replyQuestion.type === "free-text"
          ? opts.replyQuestion.placeholder || t("desktop.writeYourAnswerPlaceholder")
          : t("desktop.customAnswerPlaceholder");
      const first = opts.contextItems?.[0];
      if (first && first.item.kind !== "ticket" && (surface === "island" || first.passive))
        return t("desktop.askAboutContextPlaceholder", { label: first.item.label });
      if (opts.activeTicketID) return t("desktop.placeholderClarifyTicket");
      if (surface !== "island") return t("desktop.placeholderPlanProject");
      const name = s.board.selectedProject()?.name;
      return name
        ? t("desktop.askProjectPlaceholder", { project: name })
        : t("desktop.askOrchestratorPlaceholder");
    },
    submit(
      rawText: string,
      opts: {
        isBuild?: boolean | undefined;
        isStartBuild?: boolean | undefined;
        reply?: Pick<InterviewReplyTarget, "entryID" | "question"> | undefined;
        targetTicketID?: string | undefined;
        onBeforeSend?: (() => void) | undefined;
      },
    ) {
      if (opts.isBuild) return submitBuild(rawText, Boolean(opts.isStartBuild));
      if (opts.reply) return submitInterviewReply(opts.reply.entryID, opts.reply.question, rawText);
      if (!rawText) return;
      const targetTicket = opts.targetTicketID;
      if (
        s.assistantPending() &&
        (surface === "sidebar" || targetTicket === s.assistantTicketID())
      ) {
        const targetTicketId = surface === "island" ? (targetTicket ?? null) : undefined;
        if (
          s.composerQueue.enqueue(queueScope(), {
            text: rawText,
            contextItems: buildComposerContextEntries(s, !targetTicketId).map((e) => e.item),
            ...(targetTicketId !== undefined ? { targetTicketId } : {}),
          })
        ) {
          clearInput();
          s.studio.clearPinnedContextItems();
        }
        return;
      }
      opts.onBeforeSend?.();
      if (surface === "sidebar")
        return void s.commands.conversation.sendProjectMessage(rawText, undefined, undefined, () =>
          clearInput(rawText),
        );
      submitIsland(rawText, targetTicket);
    },
  };
}

export function CompanionThreadSwitcher(
  p: Pick<
    ComponentProps<typeof ThreadSwitcher>,
    | "open"
    | "onOpenChange"
    | "onDockSidebar"
    | "trigger"
    | "triggerClass"
    | "triggerAriaLabel"
    | "triggerTip"
    | "triggerTipKbd"
  > & {
    surface: "island" | "sidebar";
    runningBuilds: ReturnType<typeof selectRunningBuilds>;
    coding?: ReturnType<typeof createPersonalCodingController> | undefined;
  },
) {
  const s = useDesktopShell();
  const isSidebar = () => p.surface === "sidebar";
  return (
    <ThreadSwitcher
      {...omit(p, "surface", "runningBuilds", "coding")}
      side={isSidebar() ? "bottom" : "top"}
      align="start"
      projectID={s.selectedProjectID()}
      projectName={s.board.selectedProject()?.name}
      activeKind={s.store.chatTarget.kind}
      activeTicketID={s.assistantTicketID()}
      activeOrchestratorSessionID={selectedSessionId(s.store.session)}
      activeCodingSessionID={p.coding?.view()?.sessionId}
      needsYou={s.inbox.allNeedsYou()}
      runningBuilds={p.runningBuilds}
      orchestratorSessions={s.sessions()}
      codingSessions={
        p.coding && s.permissions.canDevelopProject() ? p.coding.sessions() : undefined
      }
      codingAvailable={p.coding?.isAvailable()}
      tickets={s.board.ticketList()}
      onSelectOrchestrator={(sessionID) => {
        if (sessionID) void s.commands.space.selectSession(sessionID, { dock: isSidebar() });
        else if (isSidebar())
          void s.commands.space.selectChatTarget(
            { kind: "orchestrator" },
            { openDock: true, sessionID: undefined },
          );
        else
          s.setStore((st) => {
            st.chatTarget = { kind: "orchestrator" };
            st.session = { kind: "latest" };
            st.islandMode = "peek";
          });
      }}
      onNewOrchestrator={() =>
        s.commands.space.startNewSession(isSidebar() ? { dock: true } : undefined)
      }
      onSettleOrchestrator={(id) => void s.commands.space.settleSession(id, true)}
      onSelectTicket={(ticketID) => {
        if (isSidebar() || s.board.changeFor(ticketID))
          return void s.commands.space.selectChatTarget(
            { kind: "ticket", ticketID },
            { openDock: true },
          );
        s.setStore((st) => {
          st.chatTarget = { kind: "ticket", ticketID };
          st.islandMode = "peek";
        });
      }}
      onSelectInboxItem={(item, cross) => {
        if (cross) return void s.inbox.openCrossProject(item);
        if (
          isSidebar() &&
          item.ticketId &&
          (item.target === "conversation" || item.target === "coding")
        )
          return void s.commands.space.selectChatTarget(
            { kind: "ticket", ticketID: item.ticketId },
            { openDock: true },
          );
        void s.inbox.open(item);
      }}
      onArchiveInboxItem={(item) => void s.inbox.client.mark(item, "archive")}
      onSelectCoding={
        s.permissions.canDevelopProject()
          ? (sessionID) => {
              if (sessionID) p.coding?.selectSession(sessionID);
              if (p.coding)
                s.setStore((st) => {
                  st.chatTarget = { kind: "coding" };
                });
              if (s.windowState.desktopSpace() !== "ide") void s.commands.space.openPersonalIDE();
            }
          : undefined
      }
      onNewCoding={
        p.coding && s.permissions.canDevelopProject()
          ? () => {
              s.setStore((st) => {
                st.chatTarget = { kind: "coding" };
              });
              void p.coding?.newSession();
            }
          : undefined
      }
      onRenameCoding={p.coding ? (id, title) => void p.coding?.renameSession(id, title) : undefined}
      onDeleteCoding={p.coding ? (id) => void p.coding?.deleteSession(id) : undefined}
    />
  );
}

export function CompanionComposer(
  p: Omit<
    ComponentProps<typeof KabiroComposer>,
    | "draft"
    | "onDraftChange"
    | "busyMode"
    | "queuedMessages"
    | "editingQueuedId"
    | "onEditingQueuedChange"
    | "onRemoveQueued"
    | "onUpdateQueued"
    | "onSendQueuedNow"
    | "onRemoveContext"
    | "onPinContext"
    | "mentionItems"
    | "skillPicker"
    | "onStarterChip"
    | "topBanner"
    | "voiceContextHint"
    | "onTextareaRef"
  > & { controller: ReturnType<typeof useCompanionSurface>; isBuild?: boolean | undefined },
) {
  const s = useDesktopShell();
  const scope = () => p.controller.queueScope();
  return (
    <KabiroComposer
      {...omit(p, "controller", "isBuild")}
      draft={p.controller.draft()}
      onDraftChange={p.controller.setDraft}
      busyMode="queue"
      queuedMessages={s.composerQueue.items(scope())}
      editingQueuedId={s.composerQueue.editingId(scope())}
      onEditingQueuedChange={(id) => s.composerQueue.setEditingId(scope(), id)}
      onRemoveQueued={(id) => s.composerQueue.remove(scope(), id)}
      onUpdateQueued={(id, text) => s.composerQueue.update(scope(), id, text)}
      onSendQueuedNow={(id) =>
        void s.composerQueue.sendNow(scope(), id, (found) => dispatchQueuedMessage(s, found, true))
      }
      onRemoveContext={(key) => {
        s.studio.dismissPassiveContext(key);
        s.studio.removePinnedContextItem(key);
      }}
      onPinContext={p.isBuild ? undefined : s.studio.pinContextItem}
      mentionItems={p.isBuild ? [] : p.controller.mentionItems()}
      skillPicker={{
        projectID: s.selectedProjectID(),
        workType: p.isBuild ? "build" : "planning",
        scope: companionDraftScope(s),
      }}
      onStarterChip={(chip) =>
        chip.autoSend
          ? p.onSubmit(chip.prompt)
          : applyDraftFocus(p.controller.textareaEl(), chip.prompt, p.controller.setDraft)
      }
      topBanner={
        <AgentBlockers
          projectID={s.selectedProjectID()}
          mode={s.presentation.conversationMode()}
          settingsOpen={s.windowState.desktopSpace() === "settings"}
          onSettings={() => s.nav.openSettings()}
          turn={
            p.isBuild && s.presentation.threadChange()
              ? s.agentState.agent().turn
              : s.conversationState.current()?.turn
          }
        />
      }
      voiceContextHint={p.controller.voiceContextHint()}
      onTextareaRef={p.controller.setTextareaEl}
    />
  );
}

export const CompanionSwitcherTrigger = (p: {
  title: string;
  refCode?: string | undefined;
  subtitle?: string | undefined;
  subtitleClass?: string | undefined;
  badgeCount: number;
}) => (
  <>
    {p.refCode && (
      <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
        {p.refCode}
      </span>
    )}
    <span class="chat-header-title-stack flex min-w-0 flex-1 flex-col">
      <strong class="chat-header-title min-w-0 truncate text-sm font-semibold leading-tight text-ink">
        {p.title}
      </strong>
      {p.subtitle && (
        <span
          class={[
            "chat-header-subtitle truncate text-xs leading-tight text-ink-muted",
            p.subtitleClass,
          ]}
        >
          {p.subtitle}
        </span>
      )}
    </span>
    <NotificationBadge count={p.badgeCount} />
    <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
      <Icon name="chevron" />
    </span>
  </>
);

export function StandaloneConversationPane(p: {
  projectID: string;
  target: StandaloneConversationTarget;
  onSessionCreated: (sessionID: string) => void;
  onSessionsChanged: () => void;
  onTitleChange?: ((title: string | undefined) => void) | undefined;
  onOpenTicket: (ticketID: string) => void;
  onOpenProject: () => void;
}) {
  const conv = createStandaloneConversation({
    projectID: () => p.projectID,
    target: () => p.target,
    onAdmittedSend: () => setDraft(""),
    onSessionCreated: (id) => p.onSessionCreated(id),
    onSessionsChanged: () => p.onSessionsChanged(),
  });
  const [draft, setDraft] = useDraftText(conv.scopeKey);
  const entries = () => (conv.creatingNew() ? [] : (conv.convQuery.data()?.entries ?? []));
  const answers = createMemo(() => indexInterviewAnswers(entries()));
  const activeQuestion = createMemo(() => unansweredClarification(entries()));

  createChangeEffect(
    () => (conv.creatingNew() ? undefined : conv.convQuery.data()?.title?.trim()),
    (title) => p.onTitleChange?.(title),
  );

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ChatScrollViewport resetKey={conv.scopeKey()} ariaLive="polite">
        <For each={entries()} keyed={(e) => e.id}>
          {(entry) => (
            <ConversationEntryCard
              entry={entry()}
              answered={answers().has(entry().id)}
              answerSummary={answers().get(entry().id)?.summary}
              selectedOptionIds={answers().get(entry().id)?.selectedOptionIds}
              requirementApproved={false}
              requirementCurrent={true}
              requirementVisible={false}
              pending={conv.busy()}
              answerStorageKey={`standalone-interview:${entry().id}`}
              canAnswer={activeQuestion()?.id === entry().id}
              onResume={() => conv.send(t("common.continue"))}
              onAnswer={(ev, q: InterviewQuestion) =>
                conv.answer(entry().id, extractInterviewFormAnswer(ev, q))
              }
              onQuickAnswer={(_q, a) => conv.answer(entry().id, a)}
              onReviewRequirements={() => {
                const tid = entry().payload["ticketId"];
                if (typeof tid === "string") p.onOpenTicket(tid);
                else p.onOpenProject();
              }}
              onCitation={(c) => c.source === "ticket" && p.onOpenTicket(c.id)}
            />
          )}
        </For>
        <For each={conv.convState.provisionalUserMessages()} keyed={(m) => m.commandId}>
          {(m) => <ChatMessageBubble sender="user" text={m().text} showCopy={false} />}
        </For>
        <Show when={conv.convState.provisional()}>
          {(prov) => (
            <ChatMessageBubble sender="assistant" text={prov().text} streaming showCopy={false} />
          )}
        </Show>
        <Show when={conv.busy() && !conv.convState.provisional()}>
          <ChatWorkingBubble label={t("desktop.progressPreparing")} />
        </Show>
      </ChatScrollViewport>
      <KabiroComposer
        surface="sidebar"
        ariaLabel={t("desktop.askOrchestratorAria")}
        placeholder={t("desktop.askOrchestratorPlaceholder")}
        draft={draft()}
        onDraftChange={setDraft}
        busy={conv.busy()}
        error={conv.error() || undefined}
        onStop={conv.stop}
        onSubmit={conv.send}
      />
    </div>
  );
}
