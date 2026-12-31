import { createMemo, createSignal, onSettled, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import {
  ConversationEntryCard,
  conversationQuestion,
} from "../../agents/conversations/conversation-components";
import { repositoryBrowserURL, repositoryLink } from "../../planning/knowledge/source-link";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { hasOpenDialog } from "../ui/client";
import type { IconName } from "../ui/icon";
import {
  ChatEmptyState,
  ChatScrollViewport,
  ChatWorkingBubble,
  changeStatusLabel,
} from "./chat-primitives";
import { ConversationTranscript, openProposalEntry, proposalTicketID } from "./companion-shared";
import { conversationCommandTarget } from "./conversation-commands";
import {
  type DesktopShellContextValue,
  isRunningProjectChange,
  useDesktopShell,
} from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";

const PROGRESS_LABELS = {
  guidance: "desktop.progressGuidance",
  thinking: "desktop.progressPreparing",
  searching: "desktop.progressSearching",
  reading: "desktop.progressReading",
  validating: "desktop.progressValidating",
} as const;
const WELCOME_STARTERS = [
  ["desktop.starterIdeaLabel", "desktop.starterIdeaPrompt"],
  ["desktop.starterStatusLabel", "desktop.starterStatusPrompt"],
  ["desktop.starterArchitectureLabel", "desktop.starterArchitecturePrompt"],
] as const;

function openCitation(
  s: DesktopShellContextValue,
  c: {
    source: "ticket" | "epic" | "knowledge" | "code" | "attachment";
    id: string;
    commitSha?: string | undefined;
    path?: string | undefined;
  },
) {
  if (c.source === "ticket") return s.nav.selectTicket(c.id);
  if (c.source === "epic") {
    s.nav.openBoard();
    return s.planning.setSelectedEpicID(c.id);
  }
  if (c.source === "attachment")
    return void window.open(
      `/api/attachments/${encodeURIComponent(c.id)}`,
      "_blank",
      "noopener,noreferrer",
    );
  if (c.source === "code") {
    const repo = repositoryBrowserURL(
      s.board.selectedProject()?.repositoryUrl ?? "",
      s.bootstrap.forgeOrigins,
    );
    const link =
      repo && c.commitSha && c.path ? repositoryLink(repo, c.commitSha, c.path) : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
    return;
  }
  const pid = s.selectedProjectID();
  if (pid) void s.nav.openWikiSpace(c.id, pid);
}

export function AssistantThread(p: {
  multiSelection?: Record<string, string[]> | undefined;
  onMultiSelectionChange?: ((entryID: string, ids: string[]) => void) | undefined;
  focusEntryID?: string | undefined;
}) {
  const s = useDesktopShell();
  const isBuild = () => s.presentation.conversationMode() === "build";
  const entries = createMemo(() => {
    const all = s.conversationState.current()?.entries ?? [];
    return p.focusEntryID ? all.filter((entry) => entry.id === p.focusEntryID) : all;
  });
  const messages = createMemo(() =>
    isBuild()
      ? [...s.agentState.agent().messages, ...(s.agentState.agent().admittedMessages ?? [])]
      : [],
  );
  const navigateActivity = () =>
    s.permissions.canDevelopProject()
      ? (message: AgentMessage, kind: "file" | "diff") => {
          const id = s.presentation.threadChange()?.id;
          if (id) void s.commands.runtime.openChatActivity(id, message, kind);
        }
      : undefined;

  const [scrollPulse, setScrollPulse] = createSignal(0);
  const rewindCheckpoint = () => {
    const id = s.presentation.threadChange()?.id;
    return isBuild() && id && s.permissions.canDevelopProject() && s.agentState.agent().canRewind
      ? (messageId: string) =>
          void s.commands.coding
            .rewindAgent(id, messageId)
            .then((ok) => ok && s.ideBridge()?.onAgentTurnComplete())
      : undefined;
  };
  const bumpScroll = () => setScrollPulse((n) => n + 1);
  let threadHostEl: HTMLDivElement | undefined;

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const [el, num] = [e.target as HTMLElement | null, Number(e.key)];
      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        !Number.isInteger(num) ||
        num < 1 ||
        num > 8 ||
        hasOpenDialog() ||
        (el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable)) ||
        !threadHostEl ||
        threadHostEl.offsetParent === null ||
        isBuild() ||
        s.assistantPending() ||
        !s.presentation.pendingInterview()
      )
        return;
      const entry = s.presentation.currentInterviewQuestion();
      const q = entry ? conversationQuestion(entry) : undefined;
      const opt = q?.type === "single-select" ? q.options[num - 1] : undefined;
      if (!entry || !q || !opt) return;
      e.preventDefault();
      bumpScroll();
      void s.commands.conversation.submitInterviewAnswer(entry.id, q, {
        selectedOptionIds: [opt.id],
        customText: "",
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const workingBubble = () => {
    if (s.assistantPending() && !s.conversationState.provisional()) {
      const prog =
        s.conversationState.liveProgress() ?? s.conversationState.current()?.turn?.progress;
      const base =
        prog?.step || t(prog ? PROGRESS_LABELS[prog.phase] : "desktop.progressPreparing");
      return {
        label: prog?.completedLookups
          ? t("desktop.progressWithLookups", { label: base, count: prog.completedLookups })
          : base,
        aria: t("desktop.assistantWorkingAria"),
        steps: prog?.steps,
      };
    }
    const change = s.assistantTicketID() ? s.presentation.threadChange() : undefined;
    return change && isRunningProjectChange(change, change.projectId)
      ? {
          label: changeStatusLabel(change),
          aria: t("desktop.assistantWorkingAria"),
          steps: undefined,
        }
      : undefined;
  };

  const emptyState = ():
    | { loading?: boolean; icon?: IconName; title?: string; body?: string; starters?: boolean }
    | undefined => {
    if (
      s.presentation.visibleConversation().length > 0 ||
      s.conversationState.provisionalUserMessages().length > 0 ||
      s.assistantPending() ||
      ["failed", "stopped"].includes(s.conversationState.current()?.turn?.state ?? "")
    )
      return undefined;
    if (s.assistantContextLoading()) return { loading: true };
    const orch = !s.assistantTicketID() && !isBuild();
    return {
      icon: orch ? "agent" : "ticket",
      ...(orch
        ? {
            title: t("desktop.projectWelcomeHeading", {
              project: s.board.selectedProject()?.name || t("desktop.projectAssistant"),
            }),
          }
        : {}),
      body: !isBuild()
        ? t(s.assistantTicketID() ? "desktop.emptyTicketChat" : "desktop.emptyProjectChat")
        : !s.presentation.agentViewLoaded()
          ? t("desktop.loadingImplementation")
          : s.presentation.threadChange()
            ? buildAgentEmptyMessage(s.agentState.agent())
            : t("desktop.approveRequirementsToBuild"),
      starters: orch,
    };
  };

  return (
    <div
      class="flex min-h-0 flex-1 flex-col"
      ref={(el) => {
        threadHostEl = el;
      }}
    >
      <ChatScrollViewport
        resetKey={s.conversationScopeKey()}
        scrollSignal={scrollPulse}
        ariaLive="polite"
        class="scroll-auto"
      >
        <ConversationTranscript
          hasMoreMessages={
            isBuild()
              ? s.agentState.agent().hasMoreMessages
              : s.conversationState.current()?.hasMore
          }
          onLoadOlder={
            isBuild()
              ? () => s.agentState.loadOlderMessages(s.presentation.threadChange()?.id)
              : s.loadOlderConversation
          }
          entries={entries()}
          messages={p.focusEntryID ? messages() : undefined}
          timeline={p.focusEntryID ? undefined : s.presentation.visibleConversation()}
          state={s.conversationState}
          stopped={buildAgentActivityStopped(s.agentState.agent())}
          working={isBuild() && s.presentation.agentTurnBusy(s.presentation.threadChange()?.id)}
          onNavigate={navigateActivity()}
          onRewind={rewindCheckpoint()}
          onCitation={(citation) => openCitation(s, citation)}
          onRetry={(text) => {
            bumpScroll();
            const target = conversationCommandTarget(s, s.assistantTicketID());
            void (isBuild()
              ? s.commands.coding.sendBuildText(target, text)
              : s.commands.conversation.sendProjectMessage(target, text));
          }}
          renderEntry={(entry, grouped) => (
            <ConversationEntryCard
              entry={entry()}
              grouped={grouped()}
              answered={
                s.presentation.answeredQuestionIDs().has(entry().id) ||
                Boolean(s.presentation.answerSummary(entry().id))
              }
              answerSummary={s.presentation.answerSummary(entry().id)}
              selectedOptionIds={s.presentation.selectedOptionIds(entry().id)}
              requirementCurrent={Boolean(s.detail()?.requirement)}
              requirementApproved={Boolean(s.detail()?.ticket.requirementApprovedAt)}
              requirementVisible={
                s.windowState.desktopSpace() === "ticket" && Boolean(s.assistantTicketID())
              }
              pending={s.assistantPending()}
              answerStorageKey={`interview-answer:${s.bootstrap.session.user.id}:${entry().id}`}
              draftMultiSelected={p.multiSelection?.[entry().id]}
              onDraftMultiChange={
                p.onMultiSelectionChange
                  ? (ids) => p.onMultiSelectionChange?.(entry().id, ids)
                  : undefined
              }
              canAnswer={
                s.presentation.pendingInterview() &&
                s.presentation.currentInterviewQuestion()?.id === entry().id
              }
              onResume={() => {
                s.windowState.setAgentOpen(true);
                s.requestComposer({ focus: true });
              }}
              onAnswer={(e, q) => void s.commands.conversation.answerInterview(e, entry().id, q)}
              onQuickAnswer={(q, a) => {
                bumpScroll();
                void s.commands.conversation.submitInterviewAnswer(entry().id, q, a);
              }}
              createdTicketId={proposalTicketID(entry(), s.board.ticketIndex().byID)}
              onReviewRequirements={() => openProposalEntry(s, entry())}
              onCitation={(c) => openCitation(s, c)}
            />
          )}
        />
        <Show when={workingBubble()}>
          {(w) => <ChatWorkingBubble label={w().label} ariaLabel={w().aria} steps={w().steps} />}
        </Show>
        <Show when={emptyState()}>
          {(empty) => (
            <Show
              when={!empty().loading}
              fallback={
                <div class="agent-empty compact flex-1 flex! flex-col! items-center! justify-center! gap-2 py-5 px-4 text-center">
                  <p class="text-shimmer m-0 text-xs font-medium">
                    {t("desktop.loadingConversation")}
                  </p>
                </div>
              }
            >
              <div class="flex flex-1 flex-col items-center justify-center gap-3">
                <ChatEmptyState
                  icon={empty().icon}
                  title={empty().title}
                  body={empty().body ?? ""}
                />
                <Show when={empty().starters}>
                  <div class="flex flex-wrap items-center justify-center gap-1.5 px-4">
                    {WELCOME_STARTERS.map(([lk, pk]) => (
                      <Button
                        variant="quiet"
                        size="md"
                        class="text-xs"
                        onClick={() =>
                          s.requestComposer({ text: t(pk), replace: true, focus: true })
                        }
                      >
                        {t(lk)}
                      </Button>
                    ))}
                  </div>
                </Show>
              </div>
            </Show>
          )}
        </Show>
      </ChatScrollViewport>
    </div>
  );
}
