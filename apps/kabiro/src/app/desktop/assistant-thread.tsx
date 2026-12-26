import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { requirementContentInput } from "#domain/requirement";
import {
  ChangeAgentActivityGroup,
  ChangeAgentMessage,
  ConversationEntryCard,
  conversationQuestion,
} from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { repositoryBrowserURL, repositoryLink } from "../../planning/knowledge/source-link";
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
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

type Entry = ConversationView["entries"][number];

const proposalTicketID = (
  entry: Pick<Entry, "id" | "payload">,
  byID: ReadonlyMap<string, { id: string }>,
) =>
  typeof entry.payload["ticketId"] === "string" && entry.payload["ticketId"].trim()
    ? entry.payload["ticketId"]
    : byID.get(entry.id)?.id;

function reviewRequirements(shell: DesktopShellContextValue, entry: Entry) {
  const { store, assistantTicketID, board, windowState, setError, nav, commands } = shell;
  const epic = store.epicProposals[entry.id];
  if (epic) {
    const ticketID = assistantTicketID();
    nav.openEphemeral({
      id: `epic-proposal:${entry.id}`,
      view: "epic-proposal",
      label: epic.epic.title,
      proposalID: entry.id,
      ...(ticketID ? { ticketID } : {}),
    });
    return void windowState.setAgentOpen(false);
  }
  const existingID = assistantTicketID() ?? proposalTicketID(entry, board.ticketIndex().byID);
  if (existingID) return nav.selectTicket(existingID);
  const raw = entry.payload["ticket"] as { title?: unknown; description?: unknown } | undefined;
  const req = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (
    !raw ||
    typeof raw.title !== "string" ||
    raw.title.length > 200 ||
    typeof raw.description !== "string" ||
    raw.description.length > 10_000 ||
    !req.success
  )
    return;
  const trimmedDesc = raw.description.trim();
  const formattedReq = formatRequirementMarkdown({
    ...req.data,
    summary: req.data.summary.trim() === trimmedDesc ? "" : req.data.summary,
  });
  const description = [trimmedDesc, formattedReq].filter(Boolean).join("\n\n");
  if (description.length > 10_000) return setError(t("desktop.proposalTooLongError"));
  const convId = shell.conversationState.current()?.id;
  commands.project.openTicketDraft({
    id: entry.id,
    title: raw.title,
    description,
    ...(convId ? { conversationId: convId } : {}),
  });
}

function openCitation(
  shell: DesktopShellContextValue,
  c: {
    source: "ticket" | "epic" | "knowledge" | "code" | "attachment";
    id: string;
    commitSha?: string | undefined;
    path?: string | undefined;
  },
) {
  if (c.source === "ticket") return shell.nav.selectTicket(c.id);
  if (c.source === "epic") {
    shell.nav.openBoard();
    return shell.planning.setSelectedEpicID(c.id);
  }
  if (c.source === "attachment")
    return void window.open(
      `/api/attachments/${encodeURIComponent(c.id)}`,
      "_blank",
      "noopener,noreferrer",
    );
  if (c.source === "code") {
    const repo = repositoryBrowserURL(
      shell.board.selectedProject()?.repositoryUrl ?? "",
      shell.bootstrap.forgeOrigins,
    );
    const link =
      repo && c.commitSha && c.path ? repositoryLink(repo, c.commitSha, c.path) : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
    return;
  }
  const pid = shell.selectedProjectID();
  if (pid) shell.nav.navigateTo({ view: "knowledge", projectID: pid, pageID: c.id });
}

const isEditableElement = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  return Boolean(
    el &&
      (el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        el.isContentEditable),
  );
};

const isVisibleThreadHost = (el: HTMLDivElement | undefined) =>
  Boolean(el && el.offsetParent !== null && !el.closest("[hidden],[inert]") && !hasOpenDialog());

export function AssistantThread() {
  const shell = useDesktopShell();
  const {
    bootstrap,
    permissions,
    assistantTicketID,
    detail,
    board,
    windowState,
    conversationScopeKey,
    conversationState,
    requestComposer,
    agentState,
    presentation,
    assistantContextLoading,
    assistantPending,
    commands,
  } = shell;

  const isBuild = () => presentation.conversationMode() === "build";
  const navigateActivity = () =>
    permissions.canDevelopProject()
      ? (message: Parameters<typeof commands.runtime.openChatActivity>[0], kind: "file" | "diff") =>
          void commands.runtime.openChatActivity(message, kind)
      : undefined;

  const threadItems = createMemo(() => {
    const items = presentation.visibleConversation();
    return items.map((item, idx) => {
      const prev = items[idx - 1];
      return {
        item,
        grouped:
          item.kind === "conversation" &&
          prev?.kind === "conversation" &&
          prev.entry.actor === item.entry.actor &&
          prev.entry.kind !== "question" &&
          item.entry.kind !== "question",
      };
    });
  });

  const [scrollPulse, setScrollPulse] = createSignal(0);
  const bumpScroll = () => setScrollPulse((n) => n + 1);
  let threadHostEl: HTMLDivElement | undefined;

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isEditableElement(e.target)) return;
      if (!isVisibleThreadHost(threadHostEl)) return;
      if (isBuild() || assistantPending() || !presentation.pendingInterview()) return;
      const num = Number(e.key);
      if (!Number.isInteger(num) || num < 1 || num > 8) return;
      const entry = presentation.currentInterviewQuestion();
      const q = entry ? conversationQuestion(entry) : undefined;
      const opt = q?.type === "single-select" ? q.options[num - 1] : undefined;
      if (!entry || !q || !opt) return;
      e.preventDefault();
      bumpScroll();
      void commands.conversation.submitInterviewAnswer(entry.id, q, {
        selectedOptionIds: [opt.id],
        customText: "",
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const workingBubble = () => {
    if (assistantPending() && !conversationState.provisional()) {
      const p = conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
      const base = p?.step ? p.step : t(p ? PROGRESS_LABELS[p.phase] : "desktop.progressPreparing");
      return {
        label: p?.completedLookups
          ? t("desktop.progressWithLookups", { label: base, count: p.completedLookups })
          : base,
        aria: t("desktop.assistantWorkingAria"),
        steps: p?.steps,
      };
    }
    const change = assistantTicketID() ? presentation.threadChange() : undefined;
    return change && isRunningProjectChange(change, change.projectId)
      ? {
          label: changeStatusLabel(change),
          aria: t("desktop.assistantWorkingAria"),
          steps: undefined,
        }
      : undefined;
  };

  const threadEmptyBody = () => {
    if (!isBuild())
      return t(assistantTicketID() ? "desktop.emptyTicketChat" : "desktop.emptyProjectChat");
    if (!presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
    return presentation.threadChange()
      ? buildAgentEmptyMessage(agentState.agent())
      : t("desktop.approveRequirementsToBuild");
  };

  const emptyState = ():
    | { loading?: boolean; icon?: IconName; title?: string; body?: string; starters?: boolean }
    | undefined => {
    const hasActivity =
      presentation.visibleConversation().length > 0 ||
      conversationState.provisionalUserMessages().length > 0 ||
      assistantPending() ||
      ["failed", "stopped"].includes(conversationState.current()?.turn?.state ?? "");
    if (hasActivity) return undefined;
    if (assistantContextLoading()) return { loading: true };
    const orchestrator = !assistantTicketID() && !isBuild();
    return {
      icon: orchestrator ? ("agent" as const) : ("ticket" as const),
      ...(orchestrator
        ? {
            title: t("desktop.projectWelcomeHeading", {
              project: board.selectedProject()?.name || t("desktop.projectAssistant"),
            }),
          }
        : {}),
      body: threadEmptyBody(),
      starters: orchestrator,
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
        resetKey={conversationScopeKey()}
        scrollSignal={scrollPulse}
        ariaLive="polite"
        class="scroll-auto"
      >
        <For each={threadItems()} keyed={(e) => e.item.id}>
          {(entryItem) => {
            const item = () => entryItem().item;
            return (
              <Switch>
                <Match when={item().kind === "activity-group" ? item() : undefined}>
                  {(cur) => (
                    <ChangeAgentActivityGroup
                      messages={
                        (cur() as Extract<ReturnType<typeof item>, { kind: "activity-group" }>)
                          .messages
                      }
                      stopped={buildAgentActivityStopped(agentState.agent())}
                      onNavigate={navigateActivity()}
                    />
                  )}
                </Match>
                <Match when={item().kind === "change-agent"}>
                  <ChangeAgentMessage
                    message={
                      (item() as Extract<ReturnType<typeof item>, { kind: "change-agent" }>).message
                    }
                    stopped={buildAgentActivityStopped(agentState.agent())}
                    onNavigate={navigateActivity()}
                  />
                </Match>
                <Match when={item().kind === "conversation"}>
                  {(() => {
                    const entry = () =>
                      (item() as Extract<ReturnType<typeof item>, { kind: "conversation" }>).entry;
                    return (
                      <ConversationEntryCard
                        entry={entry()}
                        grouped={entryItem().grouped}
                        answered={
                          presentation.answeredQuestionIDs().has(entry().id) ||
                          Boolean(presentation.answerSummary(entry().id))
                        }
                        answerSummary={presentation.answerSummary(entry().id)}
                        selectedOptionIds={presentation.selectedOptionIds(entry().id)}
                        requirementCurrent={
                          presentation.latestRevision()?.id === entry().requirementRevisionId
                        }
                        requirementApproved={Boolean(
                          detail()?.documentRevisions.find(
                            (r) =>
                              (r.kind === "requirement" || r.id === r.requirementRevisionId) &&
                              r.id === entry().requirementRevisionId,
                          )?.approvedAt,
                        )}
                        requirementVisible={
                          windowState.desktopSpace() === "ticket" && Boolean(assistantTicketID())
                        }
                        pending={assistantPending()}
                        answerStorageKey={`interview-answer:${bootstrap.session.user.id}:${entry().id}`}
                        canAnswer={
                          presentation.pendingInterview() &&
                          presentation.currentInterviewQuestion()?.id === entry().id
                        }
                        onResume={() => {
                          windowState.setAgentOpen(true);
                          requestComposer({ focus: true });
                        }}
                        onAnswer={(e, q) =>
                          void commands.conversation.answerInterview(e, entry().id, q)
                        }
                        onQuickAnswer={(q, a) => {
                          bumpScroll();
                          void commands.conversation.submitInterviewAnswer(entry().id, q, a);
                        }}
                        createdTicketId={proposalTicketID(entry(), board.ticketIndex().byID)}
                        onReviewRequirements={() => reviewRequirements(shell, entry())}
                        onCitation={(c) => openCitation(shell, c)}
                      />
                    );
                  })()}
                </Match>
              </Switch>
            );
          }}
        </For>
        <For each={conversationState.provisionalUserMessages()} keyed={(m) => m.commandId}>
          {(msg) => (
            <ChatMessageBubble
              sender="user"
              text={msg().text}
              showCopy={false}
              articleClass={`first:mt-0 ${msg().state === "failed" ? "opacity-100" : "opacity-85"}`}
              surfaceClass={msg().state === "failed" ? "border-line-danger" : undefined}
              provisionalState={msg().state}
              ariaLabel={t("desktop.provisionalMessageAria")}
              ariaBusy={msg().state === "sending" ? "true" : undefined}
              footer={
                <div
                  class={[
                    "mt-1 flex items-center justify-end gap-2 font-sans text-xs font-medium leading-[1.2] select-none",
                    msg().state === "failed" ? "text-danger" : "text-ink-faint",
                  ]}
                  role="status"
                >
                  <span>
                    {t(
                      msg().state === "failed"
                        ? "desktop.messageSendFailed"
                        : "desktop.messageSending",
                    )}
                  </span>
                  <Show when={msg().state === "failed"}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
                      onClick={() => {
                        const text = msg().text;
                        conversationState.clearProvisionalUserMessage(
                          conversationScopeKey(),
                          msg().commandId,
                        );
                        bumpScroll();
                        void commands.conversation.sendProjectMessage(text);
                      }}
                    >
                      {t("common.retry")}
                    </button>
                  </Show>
                </div>
              }
            />
          )}
        </For>
        <Show when={conversationState.provisional()}>
          {(prov) => (
            <ChatMessageBubble
              sender="assistant"
              text={prov().text}
              streaming
              showCopy={false}
              ariaLabel={t("desktop.assistantStreamingAria")}
              ariaBusy="true"
            />
          )}
        </Show>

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
                    {(
                      [
                        ["desktop.starterIdeaLabel", "desktop.starterIdeaPrompt"],
                        ["desktop.starterStatusLabel", "desktop.starterStatusPrompt"],
                        ["desktop.starterArchitectureLabel", "desktop.starterArchitecturePrompt"],
                      ] as const
                    ).map(([labelKey, promptKey]) => (
                      <Button
                        variant="quiet"
                        size="md"
                        class="text-xs"
                        onClick={() =>
                          requestComposer({ text: t(promptKey), replace: true, focus: true })
                        }
                      >
                        {t(labelKey)}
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
