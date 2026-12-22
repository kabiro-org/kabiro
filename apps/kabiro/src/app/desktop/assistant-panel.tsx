import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Show, untrack } from "solid-js";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { browserOnline, createAsyncRead } from "../realtime/reads";
import { Button } from "../ui/button";
import { NotificationBadge } from "../ui/feedback";
import { Icon, IconBox } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { AssistantComposer } from "./assistant-composer";
import { interviewReplyLabel, resolveChatHeaderIdentity } from "./assistant-presentation";
import { AssistantThread } from "./assistant-thread";
import { changeStatusLabel, useDraftText } from "./chat-primitives";
import {
  type ChatTarget,
  desktopSpaceLabel,
  type InterviewReplyTarget,
  isRunningProjectChange,
  resolveSmartFollowTarget,
  useDesktopShell,
} from "./desktop-space-state";
import { latestAgentToolActivity } from "./kabiro-agent-state";
import { type CodingSwitcherSessions, OrchestratorThreadSwitcher } from "./orchestrator-chrome";
import {
  createPersonalCodingController,
  type PersonalCodingController,
} from "./personal-coding-state";
import { TopDock } from "./top-dock";

const targetRef = (tgt: Exclude<ChatTarget, { readonly kind: "orchestrator" }>) =>
  tgt.kind === "ticket" ? ticketReference(tgt.ticketID) : t("desktop.ide");

function ChatPanelHeader(props: {
  switcherOpen: boolean;
  onSwitcherOpenChange: (open: boolean) => void;
  ticketImplementationSelected: boolean;
  codingControls: PersonalCodingController | undefined;
  codingSessions: CodingSwitcherSessions;
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onClose: () => void;
}) {
  const shell = useDesktopShell();
  const {
    store,
    selectedProjectID,
    selectedTicketID,
    detail,
    board,
    panes,
    windowState,
    nav,
    inbox,
    presentation,
    commands,
  } = shell;
  const target = () => store.chatTarget;
  const threadTicketID = () =>
    target().kind === "ticket" ? (target() as { ticketID: string }).ticketID : undefined;
  const threadTicket = () => {
    const id = threadTicketID();
    return !id
      ? undefined
      : detail()?.ticket.id === id
        ? detail()?.ticket
        : board.ticketIndex().byID.get(id);
  };
  const isTicketOnStage = () =>
    Boolean(
      threadTicketID() &&
        !windowState.chatExpanded() &&
        !windowState.narrowViewport() &&
        windowState.hasPane("document") &&
        windowState.desktopSpace() === "ticket" &&
        selectedTicketID() === threadTicketID(),
    );
  const backLabel = () => {
    const cross = store.crossProjectReturn;
    return cross
      ? cross.target.kind === "orchestrator"
        ? t("desktop.backToProject", { project: cross.projectName })
        : t("desktop.backToProjectTarget", {
            project: cross.projectName,
            target: targetRef(cross.target),
          })
      : t("desktop.backToOrchestrator");
  };
  const returnToStageLabel = () => {
    if (!windowState.chatExpanded() || !props.onReturnToStage) return undefined;
    const active = windowState.activeEphemeral();
    const id =
      (active?.view === "epic-proposal"
        ? active.ticketID
        : active?.view === "ide"
          ? panes.ide()?.ticketID
          : undefined) ?? selectedTicketID();
    return t("desktop.backToStage", {
      stage: desktopSpaceLabel(windowState.desktopSpace(), {
        ticketRef: id ? ticketReference(id) : undefined,
        draftTitle: active?.view === "ticket-draft" ? active.label : undefined,
      }),
    });
  };
  const statusDot = () => {
    const [cur, c] = [target(), props.codingControls];
    if (cur.kind === "coding" && c)
      return c.isWorking()
        ? "animate-pulse motion-reduce:animate-none bg-river-deep"
        : c.isAvailable()
          ? "bg-[var(--color-success)]"
          : "animate-pulse motion-reduce:animate-none bg-[var(--color-warning)]";
    if (cur.kind === "ticket" && props.ticketImplementationSelected)
      return presentation.agentTurnBusy()
        ? "bg-warning animate-pulse motion-reduce:animate-none"
        : "bg-success";
    return undefined;
  };
  const headerIdentity = () => {
    const [cur, c] = [target(), props.codingControls];
    const v = cur.kind === "coding" && c ? c.view() : undefined;
    const sessionTitle =
      cur.kind === "coding"
        ? v?.sessionTitle?.trim() ||
          (v?.sessionId ? v.sessions.find((s) => s.id === v.sessionId)?.title.trim() : "") ||
          props.codingSessions.sessions()[0]?.title.trim() ||
          undefined
        : undefined;
    return resolveChatHeaderIdentity({
      target: cur,
      companionVisible: Boolean(
        props.split &&
          !windowState.chatExpanded() &&
          !windowState.narrowViewport() &&
          (cur.kind === "ticket"
            ? isTicketOnStage()
            : cur.kind === "coding" && windowState.hasPane("ide")),
      ),
      projectName: board.selectedProject()?.name,
      sessionTitle,
      branch: v?.branch || undefined,
      ticketRef: threadTicketID() ? ticketReference(threadTicketID() ?? "") : undefined,
      ticketTitle: threadTicket()?.title,
      ticketImplementationSelected: props.ticketImplementationSelected,
    });
  };
  const otherAttention = () =>
    inbox.allNeedsYou().filter((i) => !(threadTicketID() && i.ticketId === threadTicketID()))
      .length;
  const reviewInbox = () => {
    const pid = selectedProjectID();
    return threadTicketID()
      ? inbox
          .allNeedsYou()
          .find(
            (i) =>
              (!pid || i.projectId === pid) &&
              i.ticketId === threadTicketID() &&
              i.target === "review",
          )
      : undefined;
  };
  const canNewCoding = () => target().kind === "coding" && props.codingSessions.canCreateSession();
  const showTicketLink = () => Boolean(!reviewInbox() && threadTicketID() && !isTicketOnStage());

  return (
    <WindowChromeBar
      class="chat-unified-header relative"
      start={
        <>
          <Show when={target().kind !== "orchestrator" || Boolean(store.crossProjectReturn)}>
            <Button
              variant="icon"
              size="sm"
              class="chat-header-back"
              aria-label={backLabel()}
              data-tip={backLabel()}
              data-tip-speed="quick"
              onClick={() => {
                props.onSwitcherOpenChange(false);
                void commands.space.goBackChat();
              }}
            >
              <Icon name="arrow-left" />
            </Button>
          </Show>
          <OrchestratorThreadSwitcher
            codingSessions={props.codingSessions}
            open={props.switcherOpen}
            onOpenChange={props.onSwitcherOpenChange}
            triggerAriaLabel={
              target().kind === "orchestrator" ? undefined : t("desktop.openThreadSwitcherAria")
            }
            trigger={
              <>
                <Show when={headerIdentity().ref}>
                  {(ref) => (
                    <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
                      {ref()}
                    </span>
                  )}
                </Show>
                <span class="chat-header-title inline-flex min-w-0 max-w-[260px] items-center gap-1 overflow-hidden">
                  <span class="min-w-0 truncate">{headerIdentity().title}</span>
                  <Show when={headerIdentity().subtitle}>
                    {(sub) => (
                      <span
                        class={[
                          "min-w-0 max-w-[120px] shrink truncate font-normal text-ink-muted",
                          headerIdentity().subtitleMono ? "font-mono text-[11px]" : "text-xs",
                        ]}
                      >
                        · {sub()}
                      </span>
                    )}
                  </Show>
                </span>
                <Show when={statusDot()}>
                  {(cls) => (
                    <span
                      class={["chat-thread-dot flex-none size-[7px] rounded-full", cls()]}
                      aria-hidden="true"
                    />
                  )}
                </Show>
                <NotificationBadge
                  count={otherAttention()}
                  title={t("desktop.unreadAttentionCount", { count: otherAttention() })}
                />
                <IconBox
                  name="chevron"
                  class={`chat-header-chevron ${HEADER_TRIGGER_CHEVRON_CLASS}`}
                />
              </>
            }
          />
        </>
      }
      actions={
        <>
          <Show when={reviewInbox()}>
            {(item) => (
              <Button
                variant="pill"
                size="xs"
                class="flex-none border-success/40 bg-success-soft text-success hover:bg-success hover:text-ink-inverse"
                onClick={() => void inbox.open(item(), false)}
              >
                <span>{t("desktop.reviewReadyShort")}</span>
              </Button>
            )}
          </Show>
          <Show when={showTicketLink() ? threadTicketID() : undefined}>
            {(id) => (
              <Button
                variant="pill"
                size="xs"
                class="chat-header-spec-link flex-none text-ink-muted hover:text-ink"
                aria-label={t("desktop.openTicketAria", { ref: ticketReference(id()) })}
                data-tip={threadTicket()?.title ?? t("common.openTicket")}
                data-tip-speed="quick"
                onClick={() => nav.selectTicket(id())}
              >
                <span>{t("desktop.ticket")}</span>
                <Icon name="arrow-up-right" />
              </Button>
            )}
          </Show>
          <Show
            when={
              target().kind === "orchestrator" &&
              Boolean(store.activeSessionID || shell.conversationState.current()?.id)
            }
          >
            <Button
              variant="icon"
              size="sm"
              class="rounded-pill text-ink-muted hover:text-success"
              aria-label={t("desktop.islandSettleSessionTip")}
              data-tip={t("desktop.islandSettle")}
              data-tip-speed="quick"
              onClick={() => {
                const id = store.activeSessionID ?? shell.conversationState.current()?.id;
                if (id) void commands.space.settleSession(id, true);
              }}
            >
              <Icon name="check" />
            </Button>
          </Show>
          <Show when={target().kind === "orchestrator"}>
            <Button
              variant="icon"
              size="sm"
              class="rounded-pill text-ink-muted hover:text-ink"
              aria-label={t("desktop.islandNewSession")}
              data-tip={t("desktop.islandNewSession")}
              data-tip-speed="quick"
              onClick={() => commands.space.startNewSession({ dock: true })}
            >
              <Icon name="plus" />
            </Button>
          </Show>
          <Show when={canNewCoding()}>
            <Button
              variant="icon"
              size="sm"
              class="chat-header-new-session rounded-pill text-ink-muted hover:text-ink"
              aria-label={t("desktop.workspaceNewSession")}
              data-tip={t("desktop.workspaceNewSession")}
              data-tip-speed="quick"
              onClick={() => props.codingSessions.onNewSession()}
            >
              <Icon name="plus" />
            </Button>
          </Show>
        </>
      }
      windowControls={
        <WindowControlCluster
          hasActions={Boolean(
            canNewCoding() || reviewInbox() || showTicketLink() || target().kind === "orchestrator",
          )}
          extra={
            <Show
              when={returnToStageLabel()}
              fallback={
                <Show when={props.split && props.onExpand}>
                  {(onExpand) => (
                    <Button
                      variant="icon"
                      size="sm"
                      class="window-utility-button rounded-pill"
                      aria-label={t("desktop.expandChatAria")}
                      data-tip={t("desktop.expandToFullWidth")}
                      data-tip-speed="quick"
                      onClick={() => onExpand()()}
                    >
                      <Icon name="expand-window" />
                    </Button>
                  )}
                </Show>
              }
            >
              {(label) => (
                <Button
                  variant="pill"
                  size="xs"
                  class="chat-header-return-stage"
                  data-tip={label()}
                  data-tip-speed="quick"
                  onClick={() => props.onReturnToStage?.()}
                >
                  <Icon name="dock-window" />
                  <span class="max-w-[140px] truncate">{label()}</span>
                </Button>
              )}
            </Show>
          }
          onClose={props.onClose}
          closeLabel={t("desktop.returnToIsland")}
          closeTipKbd={formatShortcut("mod+j")}
        />
      }
    />
  );
}

export function AssistantPanel(props: {
  split?: boolean | undefined;
  showSidebarDock?: boolean | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  onOpenCommandPalette?: (() => void) | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onCloseWindow?: () => void;
}) {
  const shell = useDesktopShell();
  const {
    permissions,
    store,
    assistantTicketID,
    windowState,
    personalWorkspaceID,
    conversationState,
    agentState,
    assistantPending,
    presentation,
    commands,
  } = shell;
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const isCodingTarget = () => store.chatTarget.kind === "coding";
  const showPersonalCoding = () => isCodingTarget() && permissions.canDevelopProject();
  const coding = createPersonalCodingController(shell, showPersonalCoding);
  const activeCoding = () => (showPersonalCoding() ? coding : undefined);

  const isBuild = () => !activeCoding() && presentation.conversationMode() === "build";
  const threadScope = () =>
    agentState.agentCommandScope(
      isBuild() ? "change-prompt" : "project-message",
      isBuild() ? presentation.threadChange()?.id : undefined,
    );
  const [threadDraft, setThreadDraft] = useDraftText(threadScope);

  const activeReply = createMemo<InterviewReplyTarget | undefined>(() => {
    if (activeCoding() || isBuild() || !presentation.pendingInterview()) return undefined;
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

  const pinnedStatus = createMemo(() => {
    if (!browserOnline()) return { tone: "offline" as const, text: t("desktop.offlineStatus") };
    const c = activeCoding();
    if (c) {
      if (c.isWorking())
        return {
          tone: "running" as const,
          text: t("desktop.sessionStateWorking"),
          detail: c.activeToolLabel(),
        };
      return c.view()?.state === "failed"
        ? { tone: "failed" as const, text: t("common.chatActivityFailed"), detail: c.lastError() }
        : undefined;
    }
    const change = assistantTicketID() ? presentation.threadChange() : undefined;
    if (!change) return undefined;
    if (isRunningProjectChange(change, change.projectId))
      return {
        tone: "running" as const,
        ticketRunning: true,
        text: changeStatusLabel(change),
        detail: latestAgentToolActivity(agentState.agent().messages),
      };
    return change.state === "failed" ||
      (presentation.agentViewLoaded() && agentState.agent().state === "failed")
      ? {
          tone: "failed" as const,
          text: t("common.chatActivityFailed"),
          detail: agentState.agent().lastError || change.failure,
        }
      : undefined;
  });

  const allSessionsQuery = createAsyncRead<
    PersonalCodingSessionSummary[],
    { projectID: string; workspaceID: string }
  >({
    scope: () => {
      const [projectID, workspaceID] = [shell.selectedProjectID(), personalWorkspaceID()];
      return projectID && workspaceID && permissions.canDevelopProject() && !showPersonalCoding()
        ? { projectID, workspaceID }
        : undefined;
    },
    readSource: ({ projectID, workspaceID }) => ({
      projectId: projectID,
      scope: "personal-coding" as const,
      resourceId: workspaceID,
    }),
    fetch: ({ workspaceID }, signal) => rpc.listPersonalCodingSessions(workspaceID, signal),
    fallbackError: "",
  });

  const activateCoding = () =>
    !isCodingTarget() &&
    void commands.space.selectChatTarget({ kind: "coding" }, { openDock: Boolean(props.split) });

  createChangeEffect(
    () => {
      const ide = shell.panes.ide();
      return {
        projectID: shell.selectedProjectID(),
        agentOpen: windowState.agentOpen(),
        space: windowState.desktopSpace(),
        ideOpen: windowState.hasPane("ide"),
        selectedTicketID: shell.selectedTicketID(),
        ideIsTicketWorkspace: Boolean(
          windowState.desktopSpace() === "ide" && (ide?.changeID || ide?.ticketID),
        ),
      };
    },
    (cur, prev) => {
      if (!prev || prev.projectID !== cur.projectID) return;
      const currentTarget = untrack(() => store.chatTarget);
      const hasUnsentDraft = Boolean(
        untrack(() => (activeCoding()?.draft() ?? threadDraft()).trim()),
      );
      const hasActiveStream =
        Boolean(untrack(conversationState.provisional)) ||
        untrack(assistantPending) ||
        Boolean(untrack(activeCoding)?.isWorking());
      if (
        currentTarget.kind === "coding" &&
        !cur.ideOpen &&
        cur.space !== "ide" &&
        !hasUnsentDraft &&
        !hasActiveStream
      ) {
        void commands.space.selectChatTarget({ kind: "orchestrator" });
        return;
      }
      const next = resolveSmartFollowTarget({
        splitChatOpen: Boolean(
          untrack(() => props.split) && cur.agentOpen && !untrack(windowState.chatExpanded),
        ),
        space: cur.space,
        selectedTicketID: cur.selectedTicketID,
        ideIsTicketWorkspace: cur.ideIsTicketWorkspace,
        canDevelop: untrack(permissions.canDevelopProject),
        currentTarget,
        hasUnsentDraft,
        hasActiveReply: Boolean(untrack(activeReply)),
        hasActiveStream,
      });
      if (next) void commands.space.selectChatTarget(next);
    },
    { defer: true },
  );

  const codingSessions: CodingSwitcherSessions = {
    sessions: () =>
      (showPersonalCoding() ? coding.view()?.sessions : allSessionsQuery.data()) ?? [],
    activeSessionId: () => (showPersonalCoding() ? coding.view()?.sessionId : undefined),
    canCreateSession: () => Boolean(coding.workspaceReady() || personalWorkspaceID()),
    onSelectSession: (sessionId) => {
      coding.selectSession(sessionId);
      activateCoding();
    },
    onNewSession: () => {
      activateCoding();
      void coding.newSession();
    },
  };

  return (
    <section
      class={[
        "agent-panel chat-surface",
        assistantTicketID() ? "chat-surface-ticket" : "chat-surface-full",
        "@container relative z-auto inset-auto flex size-full min-w-0 min-h-0 m-0 flex-col p-0 border-0 rounded-none text-ink bg-transparent shadow-none [backdrop-filter:none] transform-none animate-none selection:text-ink selection:bg-accent-strong",
      ]}
      aria-label={
        assistantTicketID()
          ? t("desktop.ticketThreadAria", { ref: ticketReference(assistantTicketID() ?? "") })
          : t("desktop.orchestratorChatAria")
      }
    >
      <Show when={props.showSidebarDock}>
        <TopDock
          variant="sidebar-bar"
          onOpenShortcuts={props.onOpenShortcuts}
          onOpenCommandPalette={props.onOpenCommandPalette}
        />
      </Show>
      <ChatPanelHeader
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        ticketImplementationSelected={Boolean(
          assistantTicketID() && assistantTicketID() === presentation.threadChange()?.id,
        )}
        codingControls={activeCoding()}
        codingSessions={codingSessions}
        split={props.split}
        onExpand={props.onExpand}
        onReturnToStage={props.onReturnToStage}
        onClose={() => {
          if (props.onCloseWindow) props.onCloseWindow();
          else if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
          else windowState.closeChat();
        }}
      />
      <Show when={store.islandNotification}>
        {(pulse) => (
          <div
            class={[
              "flex flex-none items-center justify-between gap-2 border-b border-line-subtle px-3 py-1.5 text-xs",
              pulse().tone === "danger"
                ? "bg-danger-surface/80 text-danger"
                : "bg-subpane text-ink",
            ]}
            role={pulse().tone === "danger" ? "alert" : "status"}
          >
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                class={[
                  "size-1.5 flex-none rounded-full",
                  pulse().tone === "danger"
                    ? "bg-danger"
                    : pulse().tone === "success"
                      ? "bg-success"
                      : "bg-river-deep",
                ]}
                aria-hidden="true"
              />
              <Show when={pulse().badge}>
                {(b) => (
                  <span class="flex-none font-mono font-semibold text-river-deep">{b()}</span>
                )}
              </Show>
              <span class="min-w-0 truncate font-medium">{pulse().title}</span>
            </div>
            <div class="flex flex-none items-center gap-1">
              <Show when={pulse().onOpen}>
                {(open) => (
                  <button
                    type="button"
                    class="cursor-pointer rounded-pill border border-line-accent bg-accent px-2 py-0.5 text-xs font-medium text-river-deep hover:bg-river-deep hover:text-ink-inverse"
                    onClick={() => {
                      const run = open();
                      shell.setStore((s) => {
                        s.islandNotification = undefined;
                      });
                      run();
                    }}
                  >
                    {t("desktop.openNotificationAction")}
                  </button>
                )}
              </Show>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0.5 text-ink-muted hover:text-ink [&_svg]:size-3"
                aria-label={t("common.dismiss")}
                onClick={() =>
                  shell.setStore((s) => {
                    s.islandNotification = undefined;
                  })
                }
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
        )}
      </Show>
      <Show when={pinnedStatus()}>
        {(meta) => (
          <div
            class={[
              "pinned-live-status-bar flex flex-none items-center justify-between gap-2 border-b border-line-subtle px-3 py-1.5 text-xs",
              meta().tone === "failed"
                ? "bg-danger-surface/75 text-danger"
                : meta().tone === "offline"
                  ? "bg-warning-soft/55 text-warning"
                  : "bg-subpane text-ink",
            ]}
            role="status"
          >
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                class={[
                  "size-1.5 flex-none rounded-full",
                  meta().tone === "failed"
                    ? "bg-danger"
                    : meta().tone === "offline"
                      ? "bg-warning"
                      : "bg-river-deep animate-pulse motion-reduce:animate-none",
                ]}
                aria-hidden="true"
              />
              <span
                class={["flex-none font-medium", { "text-shimmer": meta().tone === "running" }]}
              >
                {meta().text}
              </span>
              <Show when={meta().detail}>
                {(d) => (
                  <span class="min-w-0 truncate font-mono text-[11px] text-ink-faint" title={d()}>
                    · {d()}
                  </span>
                )}
              </Show>
            </div>
            <Show when={meta().ticketRunning && permissions.canDevelopProject()}>
              <button
                type="button"
                class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border border-line-subtle bg-subpane px-2 text-[11px] font-medium text-river-deep hover:border-line-accent"
                onClick={() =>
                  void commands.space.openTicketIDE(true, presentation.threadChange()?.id)
                }
              >
                <span>{t("desktop.ide")}</span>
                <span aria-hidden="true">↗</span>
              </button>
            </Show>
          </div>
        )}
      </Show>
      <div
        class={[
          "chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0",
          !props.split ? "w-full max-w-[52rem] mx-auto px-3 py-0 @max-[520px]:p-0" : "p-0",
        ]}
      >
        <AssistantThread coding={activeCoding()} />
        <AssistantComposer
          coding={activeCoding()}
          scope={threadScope()}
          draft={threadDraft()}
          setDraft={setThreadDraft}
          activeReply={activeReply()}
        />
      </div>
    </section>
  );
}
