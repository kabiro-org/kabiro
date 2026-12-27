import { type ComponentProps, createMemo, createSignal, For, omit, Show, untrack } from "solid-js";
import {
  type ConversationEntry,
  type InterviewQuestion,
  unansweredClarification,
} from "#domain/conversation";
import { requirementContentInput } from "#domain/requirement";
import { asRecord } from "#domain/schema-primitives";
import { AgentBlockers } from "../../agents/agent/configuration";
import { ConversationEntryCard } from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { createPersonalCodingController } from "../../coding/workspace/personal-coding-state";
import { isActiveTurnState } from "../../planning/tickets/client";
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { resolvedLocale, t } from "../i18n/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import {
  applyDraftFocus,
  ChatScrollViewport,
  ChatWorkingBubble,
  setTextareaValue,
  useDraftText,
} from "./chat-primitives";
import {
  buildComposerContextEntries,
  buildProjectMentionCatalog,
  type ComposerQueueEntry,
  companionDraftScope,
  selectRunningBuilds,
} from "./companion-context";
import {
  conversationScopePayload,
  extractInterviewFormAnswer,
  streamConversationTurn,
} from "./conversation-commands";
import {
  conversationScopeKey,
  createConversationState,
  indexInterviewAnswers,
} from "./conversation-state";
import {
  activeOrchestratorConversationId,
  type DesktopShellContextValue,
  selectedSessionId,
  useDesktopShell,
} from "./desktop-space-state";
import { KabiroComposer } from "./kabiro-composer";
import { createConversationRead } from "./reads";
import { ThreadSwitcher } from "./thread-switcher";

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

export const interviewQuestionPlaceholder = (q: InterviewQuestion) =>
  q.type === "free-text"
    ? q.placeholder || t("desktop.writeYourAnswerPlaceholder")
    : t("desktop.customAnswerPlaceholder");

export function enqueueOrchestratorMessage(
  shell: DesktopShellContextValue,
  surface: ReturnType<typeof useCompanionSurface>,
  text: string,
  targetTicketId?: string | null,
) {
  const items = buildComposerContextEntries(shell, !targetTicketId).map((e) => e.item);
  if (
    shell.composerQueue.enqueue(surface.queueScope(), {
      text,
      contextItems: items,
      ...(targetTicketId !== undefined ? { targetTicketId } : {}),
    })
  ) {
    surface.clearInput();
    shell.studio.clearPinnedContextItems();
  }
}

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
  canConsumeComposerRequest: () => boolean;
}) {
  const { shell } = options;
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [multiSelection, setMultiSelection] = createSignal<Record<string, string[]>>({});
  const [draft, setDraft] = useDraftText(() => companionDraftScope(shell));

  createChangeEffect(
    () => [shell.composerRequest(), textareaEl(), options.canConsumeComposerRequest()] as const,
    ([req, el, active]) => {
      if (!req || !active || !el?.isConnected || el.closest("[hidden],[inert]")) return;
      shell.consumeComposerRequest(req.seq);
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
  return {
    textareaEl,
    setTextareaEl,
    draft,
    setDraft,
    multiSelection,
    setMultiFor: (entryID: string, ids: string[]) =>
      setMultiSelection((prev) => ({ ...prev, [entryID]: ids })),
    clearInput,
    submitInterviewReply(entryID: string, question: InterviewQuestion, rawText: string) {
      const selected = multiSelection()[entryID] ?? [];
      if (!rawText && !selected.length) return;
      clearInput();
      setMultiSelection((prev) => {
        if (!(entryID in prev)) return prev;
        const { [entryID]: _, ...rest } = prev;
        return rest;
      });
      void shell.commands.conversation.submitInterviewAnswer(entryID, question, {
        selectedOptionIds: question.type === "single-select" && rawText ? [] : selected,
        customText: rawText,
      });
    },
    queueScope: () => shell.conversationScopeKey(),
    runningBuilds: createMemo(() => selectRunningBuilds(shell)),
    mentionItems: createMemo(() => buildProjectMentionCatalog(shell)),
    voiceContextHint: () =>
      shell.board.selectedProject()?.name
        ? t("voice.contextHintProject", { project: shell.board.selectedProject()?.name ?? "" })
        : t("voice.contextHintDefault"),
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
        if (cross) return void s.inbox.openCrossProject(item, false);
        if (
          isSidebar() &&
          item.ticketId &&
          (item.target === "conversation" || item.target === "coding")
        )
          return void s.commands.space.selectChatTarget(
            { kind: "ticket", ticketID: item.ticketId },
            { openDock: true },
          );
        void s.inbox.open(item, false);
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

export type StandaloneConversationTarget =
  | {
      readonly kind: "orchestrator";
      readonly sessionID?: string | undefined;
      readonly createNew?: boolean | undefined;
    }
  | { readonly kind: "ticket"; readonly ticketID: string };

export function StandaloneConversationPane(p: {
  projectID: string;
  target: StandaloneConversationTarget;
  onSessionCreated: (sessionID: string) => void;
  onSessionsChanged: () => void;
  onTitleChange?: ((title: string | undefined) => void) | undefined;
  onOpenTicket: (ticketID: string) => void;
  onOpenProject: () => void;
}) {
  const [error, setError] = createSignal("");
  const ticketID = () => (p.target.kind === "ticket" ? p.target.ticketID : undefined);
  const sessionID = () => (p.target.kind === "orchestrator" ? p.target.sessionID : undefined);
  const creatingNew = () => p.target.kind === "orchestrator" && Boolean(p.target.createNew);
  const scopeKey = () => conversationScopeKey(p.projectID, ticketID(), sessionID());
  const convQuery = createConversationRead({
    selectedProjectID: () => p.projectID,
    assistantTicketID: ticketID,
    session: () =>
      creatingNew()
        ? { kind: "draft", id: sessionID() ?? "new" }
        : sessionID()
          ? { kind: "session", id: sessionID() as string }
          : { kind: "latest" },
    conversationActive: () => true,
    setSyncError: setError,
    onSuccess: (v) => convState.onPublished(v),
  });
  const convState = createConversationState({
    scopeKey,
    current: convQuery.data,
    setCurrent: convQuery.mutate,
    onEntry: () => {},
  });
  const [draft, setDraft] = useDraftText(scopeKey);
  const busy = () =>
    Boolean(convState.activeStreamTurnId()) || isActiveTurnState(convQuery.data()?.turn?.state);
  const entries = () => (creatingNew() ? [] : (convQuery.data()?.entries ?? []));
  const answers = createMemo(() => indexInterviewAnswers(entries()));
  const activeQuestion = createMemo(() => unansweredClarification(entries()));

  createChangeEffect(
    () => (creatingNew() ? undefined : convQuery.data()?.title?.trim()),
    (title) => p.onTitleChange?.(title),
  );

  const runTurn = async (
    invoke: (signal: AbortSignal) => ReturnType<typeof rpc.sendConversationMessage>,
    opts?: {
      userText?: string;
      commandId?: string;
      onAdmitted?: () => void;
      onResult?: (v: ConversationView) => void;
    },
  ) => {
    setError("");
    const startKey = scopeKey();
    if (opts?.userText && opts.commandId)
      convState.publishProvisionalUserMessage(startKey, {
        commandId: opts.commandId,
        text: opts.userText,
        createdAt: new Date().toISOString(),
        state: "sending",
      });
    try {
      const { value } = await streamConversationTurn({
        convState,
        streamKey: startKey,
        start: invoke,
        onAdmitted: () => opts?.onAdmitted?.(),
      });
      if (opts?.commandId) convState.clearProvisionalUserMessage(startKey, opts.commandId);
      if (scopeKey() === startKey) {
        opts?.onResult?.(value);
        convState.publish(value);
      }
      p.onSessionsChanged();
    } catch (cause) {
      if (opts?.commandId) convState.clearProvisionalUserMessage(startKey, opts.commandId);
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSavedAgentFailed"),
      );
    }
  };

  const send = (text: string) => {
    if (!text || busy()) return;
    const [isNew, commandId] = [creatingNew(), crypto.randomUUID()];
    const scope = isNew
      ? { createNew: true, conversationId: sessionID() ?? crypto.randomUUID() }
      : conversationScopePayload(ticketID(), sessionID());
    void runTurn(
      (signal) =>
        rpc.sendConversationMessage(
          { id: p.projectID, input: { commandId, text, locale: resolvedLocale(), ...scope } },
          signal,
        ),
      {
        userText: text,
        commandId,
        onAdmitted: () => setDraft(""),
        onResult: (r) => isNew && r.id && p.onSessionCreated(r.id),
      },
    );
  };

  const answerQ = (
    questionEntryId: string,
    answer: { selectedOptionIds: string[]; customText: string },
  ) =>
    !busy() &&
    void runTurn((signal) =>
      rpc.answerConversationQuestion(
        {
          id: p.projectID,
          input: {
            commandId: crypto.randomUUID(),
            questionEntryId,
            answer,
            locale: resolvedLocale(),
            ...conversationScopePayload(ticketID(), sessionID()),
          },
        },
        signal,
      ),
    );

  const stop = async () => {
    const turnId = convQuery.data()?.turn?.id ?? convState.activeStreamTurnId();
    if (!turnId) return;
    try {
      const res = await rpc.stopConversationTurn({
        id: p.projectID,
        input: { turnId, ...conversationScopePayload(ticketID(), sessionID()) },
      });
      convState.clearProvisional(scopeKey(), turnId);
      convState.publish(res);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSavedAgentStopped"),
      );
    }
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ChatScrollViewport resetKey={scopeKey()} ariaLive="polite">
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
              pending={busy()}
              answerStorageKey={`standalone-interview:${entry().id}`}
              canAnswer={activeQuestion()?.id === entry().id}
              onResume={() => send(t("common.continue"))}
              onAnswer={(ev, q: InterviewQuestion) =>
                answerQ(entry().id, extractInterviewFormAnswer(ev, q))
              }
              onQuickAnswer={(_q, a) => answerQ(entry().id, a)}
              onReviewRequirements={() => {
                const tid = entry().payload["ticketId"];
                if (typeof tid === "string") p.onOpenTicket(tid);
                else p.onOpenProject();
              }}
              onCitation={(c) => c.source === "ticket" && p.onOpenTicket(c.id)}
            />
          )}
        </For>
        <For each={convState.provisionalUserMessages()} keyed={(m) => m.commandId}>
          {(m) => <ChatMessageBubble sender="user" text={m().text} showCopy={false} />}
        </For>
        <Show when={convState.provisional()}>
          {(prov) => (
            <ChatMessageBubble sender="assistant" text={prov().text} streaming showCopy={false} />
          )}
        </Show>
        <Show when={busy() && !convState.provisional()}>
          <ChatWorkingBubble label={t("desktop.progressPreparing")} />
        </Show>
      </ChatScrollViewport>
      <KabiroComposer
        surface="sidebar"
        ariaLabel={t("desktop.askOrchestratorAria")}
        placeholder={t("desktop.askOrchestratorPlaceholder")}
        draft={draft()}
        onDraftChange={setDraft}
        busy={busy()}
        error={error() || undefined}
        onStop={() => void stop()}
        onSubmit={send}
      />
    </div>
  );
}
