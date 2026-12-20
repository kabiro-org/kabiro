import { createMemo, For, Match, Show, Switch } from "solid-js";
import { requirementContentInput } from "#domain/requirement";
import {
  ChangeAgentActivityGroup,
  ChangeAgentMessage,
  ConversationEntryCard,
} from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { PersonalCodingFormCard } from "../../coding/workspace/personal-coding-form-card";
import { repositoryLink } from "../../planning/knowledge/source-link";
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
import {
  cancelPersonalCodingForm,
  replyPersonalCodingForm,
} from "../../platform/server-functions/coding";
import { t } from "../i18n/client";
import { buildPersonalThreadItems } from "./assistant-presentation";
import {
  ChatEmptyState,
  ChatScrollViewport,
  ChatWorkingBubble,
  changeStatusLabel,
} from "./chat-primitives";
import type { ChatSessionAdapter } from "./chat-session-adapter";
import {
  type DesktopShellContextValue,
  isRunningProjectChange,
  useDesktopShell,
} from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";
import type { PersonalCodingController } from "./personal-coding-state";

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
  ticketMap: ReadonlyMap<string, { id: string }>,
) =>
  typeof entry.payload["ticketId"] === "string" && entry.payload["ticketId"].trim()
    ? entry.payload["ticketId"]
    : ticketMap.get(entry.id)?.id;

function reviewRequirements(shell: DesktopShellContextValue, entry: Entry) {
  const { store, assistantTicketID, board, windowState, setError, workspaceActions, commands } =
    shell;
  const epic = store.epicProposals[entry.id];
  if (epic) {
    const ticketID = assistantTicketID();
    workspaceActions.openWorkspaceTab({
      id: `epic-proposal:${entry.id}`,
      view: "epic-proposal",
      label: epic.epic.title,
      proposalID: entry.id,
      ...(ticketID ? { ticketID } : {}),
    });
    return void windowState.setAgentOpen(false);
  }
  const existingID = assistantTicketID() ?? proposalTicketID(entry, board.ticketIndex().byID);
  if (existingID) return workspaceActions.selectTicket(existingID);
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
  commands.projectCommands.openTicketDraft({ id: entry.id, title: raw.title, description });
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
  if (c.source === "ticket") return shell.workspaceActions.selectTicket(c.id);
  if (c.source === "epic") {
    shell.workspaceActions.openBoard();
    return shell.planning.setSelectedEpicID(c.id);
  }
  if (c.source === "attachment")
    return void window.open(
      `/api/attachments/${encodeURIComponent(c.id)}`,
      "_blank",
      "noopener,noreferrer",
    );
  if (c.source === "code") {
    const repo = shell.browserRepository();
    const link =
      repo && c.commitSha && c.path ? repositoryLink(repo, c.commitSha, c.path) : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
    return;
  }
  shell.urlSync.selectKnowledgePage(c.id);
  void shell.knowledge.open(false);
}

function PersonalCodingMessages(props: { c: PersonalCodingController }) {
  const { workspaceActions } = useDesktopShell();
  const messages = () => props.c.view()?.messages ?? [];
  const pendingForm = () => props.c.view()?.pendingForm ?? null;
  const displayItems = createMemo(() => buildPersonalThreadItems(messages()));
  const showWorking = () => {
    const last = messages().at(-1);
    const activeTool =
      last?.role === "assistant" &&
      last.tools.some((tool) => tool.status === "running" || tool.status === "pending");
    return props.c.isWorking() && !activeTool;
  };

  return (
    <>
      <Show when={props.c.ui.shippedResult}>
        {(shipped) => (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-soft px-3 py-1.5 text-xs text-[var(--color-success)]">
            <span class="font-medium">
              {t("desktop.workspaceShippedReview")} ({shipped().branch})
            </span>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
              onClick={() => workspaceActions.selectTicket(shipped().ticketId)}
            >
              {t("desktop.openTicket")} →
            </button>
          </div>
        )}
      </Show>
      <Show
        when={messages().length > 0 || Boolean(pendingForm())}
        fallback={
          <ChatEmptyState
            icon="ide"
            title={t("desktop.codingEmptyIdeTitle")}
            body={t("desktop.codingEmptyIdeBody")}
          />
        }
      >
        <For each={displayItems()} keyed={(item) => item.id}>
          {(item) => (
            <Show
              when={item().kind === "message"}
              fallback={
                <div class="mt-1.5 w-full min-w-0">
                  <ChangeAgentActivityGroup
                    messages={
                      (item() as Extract<ReturnType<typeof item>, { kind: "activity-group" }>)
                        .messages
                    }
                    stopped={!props.c.isWorking()}
                  />
                </div>
              }
            >
              {(() => {
                const m = () => item() as Extract<ReturnType<typeof item>, { kind: "message" }>;
                return (
                  <ChatMessageBubble
                    sender={m().message.role}
                    text={m().message.text}
                    copyScope={m().message.id}
                    streaming={
                      props.c.isWorking() &&
                      m().message.role === "assistant" &&
                      displayItems().at(-1)?.id === m().id
                    }
                    grouped={m().grouped}
                    groupedAssistantMargin="mt-1"
                    timestamp={m().message.createdAt}
                  />
                );
              })()}
            </Show>
          )}
        </For>
        <Show when={pendingForm()}>
          {(form) => {
            const base = () => ({ sessionId: form().sessionId, formID: form().id });
            return (
              <PersonalCodingFormCard
                form={form()}
                submitting={props.c.busyAction() === "replying"}
                onReply={(answer) =>
                  void props.c.submitForm((id) =>
                    replyPersonalCodingForm({ data: { id, input: { ...base(), answer } } }),
                  )
                }
                onCancel={(message) =>
                  void props.c.submitForm((id) =>
                    cancelPersonalCodingForm({
                      data: { id, input: { ...base(), ...(message ? { message } : {}) } },
                    }),
                  )
                }
              />
            );
          }}
        </Show>
        <Show when={showWorking()}>
          <ChatWorkingBubble label={t("desktop.workspaceWorking")} />
        </Show>
      </Show>
    </>
  );
}

export function AssistantThread(props: { session: ChatSessionAdapter }) {
  const shell = useDesktopShell();
  const {
    bootstrap,
    permissions,
    assistantTicketID,
    detail,
    board,
    windowState,
    conversationState,
    agentState,
    presentation,
    assistantContextLoading,
    assistantPending,
    commands,
  } = shell;

  const navigateActivity = () =>
    permissions.canDevelopProject()
      ? (
          message: Parameters<typeof commands.runtimeNavigation.openChatActivity>[0],
          kind: "file" | "diff",
        ) => void commands.runtimeNavigation.openChatActivity(message, kind)
      : undefined;

  const threadItems = createMemo(() => {
    const items = presentation.visibleConversation();
    return items.map((item, idx) => {
      const prev = items[idx - 1];
      const grouped =
        item.kind === "conversation" &&
        prev?.kind === "conversation" &&
        prev.entry.actor === item.entry.actor &&
        prev.entry.kind !== "question" &&
        item.entry.kind !== "question";
      return { item, grouped };
    });
  });

  const threadWorking = () => {
    if (assistantPending() && !conversationState.provisional()) return true;
    const change = assistantTicketID() ? presentation.threadChange() : undefined;
    return Boolean(change && isRunningProjectChange(change, change.projectId));
  };
  const workingLabel = () => {
    if (assistantPending()) {
      const p = conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
      if (!p) return t("desktop.progressPreparing");
      const label = t(PROGRESS_LABELS[p.phase]);
      return p.completedLookups
        ? t("desktop.progressWithLookups", { label, count: p.completedLookups })
        : label;
    }
    const change = presentation.threadChange();
    return change ? changeStatusLabel(change, false) : t("desktop.codingAgentWorking");
  };
  const emptyMessage = () =>
    assistantContextLoading()
      ? t("desktop.loadingConversation")
      : presentation.conversationMode() === "build"
        ? !presentation.agentViewLoaded()
          ? t("desktop.loadingImplementation")
          : presentation.threadChange()
            ? buildAgentEmptyMessage(agentState.agent())
            : t("desktop.approveRequirementsToBuild")
        : t(assistantTicketID() ? "desktop.emptyTicketChat" : "desktop.emptyProjectChat");

  return (
    <ChatScrollViewport {...props.session.viewport()}>
      <Show
        when={!props.session.coding()}
        fallback={
          <Show when={props.session.coding()}>{(c) => <PersonalCodingMessages c={c()} />}</Show>
        }
      >
        <For each={threadItems()} keyed={(e) => e.item.id}>
          {(entryItem) => {
            const item = () => entryItem().item;
            return (
              <Switch>
                <Match when={item().kind === "activity-group" ? item() : undefined}>
                  {(group) => (
                    <ChangeAgentActivityGroup
                      messages={
                        (group() as Extract<ReturnType<typeof item>, { kind: "activity-group" }>)
                          .messages
                      }
                      stopped={buildAgentActivityStopped(agentState.agent())}
                      onNavigate={navigateActivity()}
                    />
                  )}
                </Match>
                <Match when={item().kind === "change-agent" ? item() : undefined}>
                  {(msg) => (
                    <ChangeAgentMessage
                      message={
                        (msg() as Extract<ReturnType<typeof item>, { kind: "change-agent" }>)
                          .message
                      }
                      stopped={buildAgentActivityStopped(agentState.agent())}
                      onNavigate={navigateActivity()}
                    />
                  )}
                </Match>
                <Match when={item().kind === "conversation" ? item() : undefined}>
                  {(conv) => {
                    const entry = () =>
                      (conv() as Extract<ReturnType<typeof item>, { kind: "conversation" }>).entry;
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
                          windowState.workspaceView() === "ticket" && Boolean(assistantTicketID())
                        }
                        pending={assistantPending()}
                        answerStorageKey={`interview-answer:${bootstrap.session.user.id}:${entry().id}`}
                        canAnswer={
                          presentation.pendingInterview() &&
                          presentation.currentInterviewQuestion()?.id === entry().id
                        }
                        onResume={() => windowState.setAgentOpen(true)}
                        onAnswer={(e, q) =>
                          void commands.conversationCommands.answerInterview(e, entry().id, q)
                        }
                        onQuickAnswer={(q, a) =>
                          void commands.conversationCommands.submitInterviewAnswer(entry().id, q, a)
                        }
                        createdTicketId={proposalTicketID(entry(), board.ticketIndex().byID)}
                        onReviewRequirements={() => reviewRequirements(shell, entry())}
                        onCitation={(c) => openCitation(shell, c)}
                      />
                    );
                  }}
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
                <span
                  class={[
                    "mt-0.5 block text-end font-sans text-[10.5px] font-medium leading-[1.2]",
                    msg().state === "failed" ? "text-danger" : "text-ink-faint",
                  ]}
                  role="status"
                >
                  {t(
                    msg().state === "failed"
                      ? "desktop.messageSendFailed"
                      : "desktop.messageSending",
                  )}
                </span>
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
        <Show when={threadWorking()}>
          <ChatWorkingBubble label={workingLabel()} ariaLabel={t("desktop.assistantWorkingAria")} />
        </Show>
        <Show
          when={
            !presentation.visibleConversation().length &&
            !conversationState.provisionalUserMessages().length &&
            !assistantPending() &&
            !["failed", "stopped"].includes(conversationState.current()?.turn?.state ?? "")
          }
        >
          <Show
            when={!assistantContextLoading()}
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
                icon={assistantTicketID() || props.session.isBuild() ? "ticket" : "agent"}
                title={
                  !assistantTicketID() && !props.session.isBuild()
                    ? t("desktop.projectWelcomeHeading", {
                        project: board.selectedProject()?.name || t("desktop.projectAssistant"),
                      })
                    : undefined
                }
                body={emptyMessage()}
              />
              <Show when={!assistantTicketID() && !props.session.isBuild()}>
                <div class="flex flex-wrap items-center justify-center gap-1.5 px-4">
                  {(
                    [
                      ["desktop.starterIdeaLabel", "desktop.starterIdeaPrompt"],
                      ["desktop.starterStatusLabel", "desktop.starterStatusPrompt"],
                      ["desktop.starterArchitectureLabel", "desktop.starterArchitecturePrompt"],
                    ] as const
                  ).map(([labelKey, promptKey]) => (
                    <button
                      type="button"
                      class="quiet-button text-xs"
                      onClick={() =>
                        commands.composerRequests.requestComposer({
                          text: t(promptKey),
                          replace: true,
                          focus: true,
                        })
                      }
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
              </Show>
            </div>
          </Show>
        </Show>
      </Show>
    </ChatScrollViewport>
  );
}
