import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { listPersonalCodingSessions } from "../../platform/server-functions/coding";
import { t } from "../i18n/client";
import { createLiveQuery } from "../realtime/reads";
import { Button } from "../ui/button";
import { NotificationBadge } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { AssistantComposer } from "./assistant-composer";
import { AssistantThread } from "./assistant-thread";
import {
  desktopSpaceLabel,
  type InterviewReplyTarget,
  isRunningProjectChange,
  useDesktopWorkspace,
} from "./desktop-space-state";
import { latestAgentToolActivity } from "./kabiro-agent-state";
import {
  changeStatusLabel,
  OrchestratorThreadSwitcher,
  TelegramThreadsSidebar,
} from "./orchestrator-chrome";
import {
  createPersonalCodingController,
  type PersonalCodingController,
  PersonalCodingThread,
} from "./personal-coding-panel";
import {
  type CodingSwitcherSessions,
  resolveChatHeaderIdentity,
  spaceLabelFor,
} from "./window-header";

const HeaderIconBtn = (props: {
  icon: IconName;
  label: string;
  tip?: string;
  class?: string;
  pressed?: boolean;
  onClick: () => void;
}) => (
  <Button
    variant="icon"
    size="sm"
    class={props.class}
    aria-label={props.label}
    aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
    data-tip={props.tip ?? props.label}
    data-tip-speed="quick"
    onClick={props.onClick}
  >
    <Icon name={props.icon} />
  </Button>
);

const codingTriggerDot = (c: PersonalCodingController) =>
  c.isWorking()
    ? { className: "animate-pulse bg-river-deep", label: t("desktop.workspaceWorking") }
    : c.isAvailable()
      ? { className: "bg-[var(--color-success)]", label: t("desktop.workspaceReady") }
      : {
          className: "animate-pulse bg-[var(--color-warning)]",
          label: t("desktop.workspaceWaking"),
        };

function PinnedLiveStatusBar(props: {
  showPersonalCoding: boolean;
  codingControls: PersonalCodingController | undefined;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, permissions } = desktop.core;
  const { agentState, presentation } = desktop;
  const [planOpen, setPlanOpen] = createSignal(() => {
    signals.assistantTicketID();
    return false;
  });

  const ticketChange = () =>
    signals.assistantTicketID() && !props.showPersonalCoding
      ? presentation.threadChange()
      : undefined;

  const statusMeta = createMemo(() => {
    if (props.showPersonalCoding && props.codingControls) {
      if (props.codingControls.isWorking())
        return {
          failed: false,
          running: true,
          ticketRunning: false,
          text: t("desktop.sessionStateWorking"),
          detail: props.codingControls.activeToolLabel(),
        };
      return props.codingControls.view()?.state === "failed"
        ? {
            failed: true,
            running: false,
            ticketRunning: false,
            text: t("common.chatActivityFailed"),
            detail: props.codingControls.lastError(),
          }
        : undefined;
    }
    const change = ticketChange();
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

  const todos = () => (statusMeta()?.ticketRunning ? (agentState.agent().todos ?? []) : []);
  const doneTodos = () => todos().filter((i) => i.status === "completed").length;

  return (
    <Show when={statusMeta()}>
      {(meta) => (
        <div
          class={`pinned-live-status-bar flex flex-none flex-col border-b border-line-subtle px-3 py-1.5 text-xs ${
            meta().failed
              ? "bg-danger-surface/75 text-danger"
              : "bg-[color-mix(in_srgb,var(--material-chrome)_44%,transparent)] text-ink"
          }`}
          role="status"
        >
          <div class="flex min-w-0 items-center justify-between gap-2">
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                class={`size-1.5 flex-none rounded-full ${
                  meta().failed
                    ? "bg-danger"
                    : "bg-river-deep animate-pulse shadow-[0_0_0_2px_var(--color-river-soft)]"
                }`}
                aria-hidden="true"
              />
              <span class={`flex-none font-medium ${meta().running ? "text-shimmer" : ""}`}>
                {meta().text}
              </span>
              <Show when={todos().length > 0}>
                <span class="flex-none font-mono text-[11px] text-ink-muted">
                  · {t("desktop.pinnedPlanProgress", { done: doneTodos(), total: todos().length })}
                </span>
              </Show>
              <Show when={meta().detail}>
                {(detail) => (
                  <span
                    class="min-w-0 truncate font-mono text-[11px] text-ink-faint"
                    title={detail()}
                  >
                    · {detail()}
                  </span>
                )}
              </Show>
            </div>
            <div class="flex flex-none items-center gap-1.5">
              <Show when={todos().length > 0}>
                <button
                  type="button"
                  class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border border-line-subtle bg-card/70 px-2 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink"
                  aria-expanded={planOpen() ? "true" : "false"}
                  onClick={() => setPlanOpen((o) => !o)}
                >
                  <span>{t("desktop.pinnedPlanToggle")}</span>
                  <span
                    class={`text-[9px] transition-transform ${planOpen() ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  >
                    ▾
                  </span>
                </button>
              </Show>
              <Show when={meta().ticketRunning && permissions.canDevelopProject()}>
                <button
                  type="button"
                  class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border border-line-subtle bg-card/70 px-2 text-[11px] font-medium text-river-deep transition-colors hover:border-line-accent hover:bg-accent/60"
                  onClick={() =>
                    void desktop.commands.spaceActions.openTicketIDE(true, ticketChange()?.id)
                  }
                >
                  <span>{t("desktop.ide")}</span>
                  <span aria-hidden="true">↗</span>
                </button>
              </Show>
            </div>
          </div>
          <Show when={planOpen() && todos().length > 0}>
            <ul class="m-0 mt-1.5 grid max-h-36 list-none gap-1 overflow-y-auto border-t border-line-subtle/75 pt-1.5 p-0">
              <For each={todos()} keyed={(item) => item.id}>
                {(item) => (
                  <li class="flex min-w-0 items-start gap-1.5 text-[11.5px] leading-[1.35]">
                    <span
                      class={`mt-0.5 inline-flex size-3 flex-none items-center justify-center [&_svg]:size-3 ${
                        item().status === "completed"
                          ? "text-success"
                          : item().status === "in_progress"
                            ? "text-river-deep"
                            : "text-ink-faint"
                      }`}
                      aria-hidden="true"
                    >
                      <Switch fallback={<span class="size-1.5 rounded-full bg-current" />}>
                        <Match when={item().status === "completed"}>
                          <Icon name="check" />
                        </Match>
                        <Match when={item().status === "in_progress"}>
                          <span class="size-1.5 rounded-full bg-river-deep animate-pulse" />
                        </Match>
                      </Switch>
                    </span>
                    <span
                      class={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
                        item().status === "completed" || item().status === "cancelled"
                          ? "text-ink-faint line-through"
                          : item().status === "in_progress"
                            ? "font-medium text-ink"
                            : "text-ink-muted"
                      }`}
                    >
                      {item().content}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      )}
    </Show>
  );
}

function ChatPanelHeader(props: {
  switcherOpen: boolean;
  onSwitcherOpenChange: (open: boolean) => void;
  showExpandedSidebar: boolean;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  ticketImplementationSelected: boolean;
  codingControls: PersonalCodingController | undefined;
  codingSessions: CodingSwitcherSessions;
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onClose: () => void;
  onHeaderContextMenu?: ((event: MouseEvent) => void) | undefined;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, board, windowState } = desktop.core;
  const { presentation, derived } = desktop;
  const { spaceActions } = desktop.commands;

  const target = () => signals.chatTarget();
  const threadTicketID = () => {
    const cur = target();
    return cur.kind === "ticket" ? cur.ticketID : undefined;
  };
  const threadTicket = () => {
    const id = threadTicketID();
    return !id
      ? undefined
      : signals.detail()?.ticket.id === id
        ? signals.detail()?.ticket
        : board.ticketList().find((c) => c.id === id);
  };
  const activeCodingSpace = () => {
    const cur = target();
    return cur.kind === "coding" ? cur.space : undefined;
  };
  const isTicketOnStage = () =>
    Boolean(
      threadTicketID() &&
        !windowState.chatExpanded() &&
        !windowState.narrowViewport() &&
        windowState.hasPane("document") &&
        windowState.workspaceView() === "ticket" &&
        signals.selectedTicketID() === threadTicketID(),
    );
  const isCompanionVisible = () => {
    if (!props.split || windowState.chatExpanded() || windowState.narrowViewport()) return false;
    const cur = target();
    return cur.kind === "ticket"
      ? isTicketOnStage()
      : cur.kind === "coding" &&
          (cur.space === "ide"
            ? windowState.hasPane("ide")
            : windowState.hasPane("document") && windowState.workspaceView() === cur.space);
  };
  const targetRef = (
    tgt: { kind: "ticket"; ticketID: string } | { kind: "coding"; space: PersonalCodingSpace },
  ) => (tgt.kind === "ticket" ? ticketReference(tgt.ticketID) : spaceLabelFor(tgt.space));
  const backTargetLabel = () => {
    const cross = signals.crossProjectReturn();
    if (signals.chatHistory().length === 0 && cross)
      return cross.target.kind === "orchestrator"
        ? t("desktop.backToProject", { project: cross.projectName })
        : t("desktop.backToProjectTarget", {
            project: cross.projectName,
            target: targetRef(cross.target),
          });
    const back = spaceActions.chatBackTarget();
    return !back || back.kind === "orchestrator"
      ? t("desktop.backToOrchestrator")
      : t("desktop.backToTarget", { target: targetRef(back) });
  };
  const returnToStageLabel = () => {
    if (!windowState.chatExpanded() || !props.onReturnToStage) return undefined;
    const tab = windowState.activeWorkspaceTab();
    const id = tab?.ticketID ?? signals.selectedTicketID();
    return t("desktop.backToStage", {
      stage: desktopSpaceLabel(windowState.desktopSpace(), {
        ticketRef: id ? ticketReference(id) : undefined,
        draftTitle: tab?.view === "ticket-draft" ? tab.label : undefined,
      }),
    });
  };
  const codingTitle = () => {
    const cur = target();
    if (cur.kind !== "coding") return undefined;
    const c = props.codingControls;
    if (c && c.space() === cur.space) {
      const v = c.view();
      const title =
        v?.sessionTitle?.trim() ||
        (v?.sessionId ? v.sessions.find((s) => s.id === v.sessionId)?.title.trim() : "");
      if (title) return title;
    }
    return props.codingSessions.sessionsFor(cur.space)[0]?.title.trim() || undefined;
  };
  const statusDot = () => {
    const cur = target();
    if (cur.kind === "coding" && props.codingControls)
      return codingTriggerDot(props.codingControls);
    if (cur.kind === "ticket" && props.ticketImplementationSelected) {
      const busy = presentation.agentTurnBusy();
      return {
        className: busy ? "bg-warning animate-pulse" : "bg-success",
        label: t(busy ? "desktop.codingAgentWorking" : "desktop.codingAgent"),
      };
    }
    return undefined;
  };
  const headerTitleContent = () => {
    const cur = target();
    const c = props.codingControls;
    const id = resolveChatHeaderIdentity({
      target: cur,
      companionVisible: isCompanionVisible(),
      sessionTitle: codingTitle(),
      branch:
        cur.kind === "coding" && c && c.space() === cur.space
          ? c.view()?.branch || undefined
          : undefined,
      ticketRef: threadTicketID() ? ticketReference(threadTicketID() ?? "") : undefined,
      ticketTitle: threadTicket()?.title,
      ticketImplementationSelected: props.ticketImplementationSelected,
    });
    return (
      <>
        <span
          class="chat-header-sparkle inline-grid size-4 flex-none place-items-center text-river-deep [&_svg]:size-[15px]"
          aria-hidden="true"
        >
          <Icon name={id.icon} />
        </span>
        <Show when={id.ref}>
          {(ref) => (
            <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
              {ref()}
            </span>
          )}
        </Show>
        <span class="chat-header-title inline-flex min-w-0 max-w-[260px] items-center gap-1 overflow-hidden">
          <span class="min-w-0 truncate">{id.title}</span>
          <Show when={id.subtitle}>
            {(sub) => (
              <>
                <span class="flex-none font-normal text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <span
                  class={`min-w-0 max-w-[120px] shrink truncate font-normal text-ink-muted ${id.subtitleMono ? "font-mono text-[11px]" : "text-xs"}`}
                >
                  {sub()}
                </span>
              </>
            )}
          </Show>
        </span>
        <Show when={statusDot()}>
          {(dot) => (
            <span
              class={`chat-thread-dot flex-none size-[7px] rounded-full ${dot().className}`}
              title={dot().label}
              aria-hidden="true"
            />
          )}
        </Show>
      </>
    );
  };

  const otherAttention = () =>
    derived.allNeedsYouItems().filter((i) => !(threadTicketID() && i.ticketId === threadTicketID()))
      .length;
  const reviewInbox = () =>
    threadTicketID()
      ? derived
          .needsYouItems()
          .find((i) => i.ticketId === threadTicketID() && i.target === "review")
      : undefined;
  const canNewCoding = () =>
    Boolean(activeCodingSpace() && props.codingSessions.canCreateSession());
  const sidebarExpanded = () => props.showExpandedSidebar && props.sidebarOpen;

  return (
    <WindowChromeBar
      class="chat-unified-header relative"
      onContextMenu={props.onHeaderContextMenu}
      start={
        <>
          <Show when={props.showExpandedSidebar}>
            <HeaderIconBtn
              icon="agent-panel"
              class="chat-header-sidebar-toggle"
              label={t("desktop.toggleThreadsSidebarAria")}
              pressed={props.sidebarOpen}
              onClick={props.onToggleSidebar}
            />
          </Show>
          <Show
            when={
              (target().kind !== "orchestrator" || Boolean(signals.crossProjectReturn())) &&
              !sidebarExpanded()
            }
          >
            <HeaderIconBtn
              icon="arrow-left"
              class="chat-header-back"
              label={backTargetLabel()}
              onClick={() => {
                props.onSwitcherOpenChange(false);
                void spaceActions.goBackChat();
              }}
            />
          </Show>
          <Show
            when={
              sidebarExpanded() && signals.chatHistory().length === 0
                ? signals.crossProjectReturn()
                : undefined
            }
          >
            {(cross) => (
              <Button
                variant="pill"
                size="xs"
                class="chat-header-cross-project-back flex-none text-river-deep"
                aria-label={backTargetLabel()}
                data-tip={backTargetLabel()}
                data-tip-speed="quick"
                onClick={() => void spaceActions.goBackChat()}
              >
                <Icon name="arrow-left" />
                <span class="max-w-[120px] truncate">{cross().projectName}</span>
              </Button>
            )}
          </Show>
          <Show
            when={!sidebarExpanded()}
            fallback={
              <div class="inline-flex min-w-0 items-center gap-1.5 px-1 font-sans text-sm font-semibold text-ink">
                {headerTitleContent()}
              </div>
            }
          >
            <OrchestratorThreadSwitcher
              codingSessions={props.codingSessions}
              open={props.switcherOpen}
              onOpenChange={props.onSwitcherOpenChange}
              triggerAriaLabel={
                target().kind === "orchestrator" ? undefined : t("desktop.openThreadSwitcherAria")
              }
              trigger={
                <>
                  {headerTitleContent()}
                  <NotificationBadge
                    count={otherAttention()}
                    title={t("desktop.unreadAttentionCount", { count: otherAttention() })}
                  />
                  <span
                    class={`chat-header-chevron ${HEADER_TRIGGER_CHEVRON_CLASS}`}
                    aria-hidden="true"
                  >
                    <Icon name="chevron" />
                  </span>
                </>
              }
            />
          </Show>
          <Show when={reviewInbox()}>
            {(item) => (
              <Button
                variant="pill"
                size="xs"
                class="flex-none border-success/40 bg-success-soft text-success hover:bg-success hover:text-ink-inverse"
                onClick={() => void derived.openInboxFromHome(item(), false)}
              >
                <span>{t("desktop.reviewReadyShort")}</span>
              </Button>
            )}
          </Show>
          <Show when={threadTicketID() && !isTicketOnStage() ? threadTicketID() : undefined}>
            {(id) => (
              <Button
                variant="pill"
                size="xs"
                class="chat-header-spec-link flex-none text-ink-muted hover:text-ink"
                aria-label={t("desktop.openTicketAria", { ref: ticketReference(id()) })}
                data-tip={threadTicket()?.title ?? t("common.openTicket")}
                data-tip-speed="quick"
                onClick={() => desktop.controllers.workspaceActions.selectTicket(id())}
              >
                <span>{t("desktop.ticket")}</span>
                <Icon name="arrow-up-right" />
              </Button>
            )}
          </Show>
        </>
      }
      actions={
        <Show when={canNewCoding() ? activeCodingSpace() : undefined}>
          {(space) => (
            <HeaderIconBtn
              icon="plus"
              class="chat-header-new-session rounded-pill text-ink-muted hover:text-ink"
              label={t("desktop.workspaceNewSession")}
              onClick={() => props.codingSessions.onNewSession(space())}
            />
          )}
        </Show>
      }
      windowControls={
        <WindowControlCluster
          hasActions={canNewCoding()}
          extra={
            <Show
              when={returnToStageLabel()}
              fallback={
                <Show when={props.split && props.onExpand}>
                  {(onExpand) => (
                    <HeaderIconBtn
                      icon="expand-window"
                      class="window-utility-button rounded-pill"
                      label={t("desktop.expandChatAria")}
                      tip={t("desktop.expandToFullWidth")}
                      onClick={() => onExpand()()}
                    />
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
          closeLabel={t("desktop.closeAssistant")}
          closeTipKbd="⌘J"
        />
      }
    />
  );
}

export function AssistantPanel(props: {
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onCloseWindow?: () => void;
  onHeaderContextMenu?: (event: MouseEvent) => void;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, permissions, windowState, conversationSelection } = desktop.core;
  const { presentation, derived } = desktop;
  const { composerRequests, spaceActions } = desktop.commands;

  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const [replyTarget, setReplyTarget] = createSignal<InterviewReplyTarget | undefined>((prev) => {
    conversationSelection.key();
    return presentation.pendingInterview() ? prev : undefined;
  });
  const threadTicketID = () => signals.assistantTicketID();
  const codingSpace = () => {
    const cur = signals.chatTarget();
    return cur.kind === "coding" ? cur.space : undefined;
  };
  const showPersonalCoding = () => Boolean(codingSpace() && permissions.canDevelopProject());
  const coding = createPersonalCodingController(desktop, () =>
    showPersonalCoding() ? codingSpace() : undefined,
  );

  const allCodingSessionsQuery = createLiveQuery<
    PersonalCodingSessionSummary[],
    { projectID: string; workspaceID: string }
  >({
    scope: () => {
      const [projectID, workspaceID] = [signals.selectedProjectID(), derived.personalWorkspaceID()];
      return projectID && workspaceID && permissions.canDevelopProject()
        ? { projectID, workspaceID }
        : undefined;
    },
    staleCacheKey: ({ workspaceID }) => `personal-coding-sessions:${workspaceID}`,
    readSource: ({ projectID, workspaceID }) => ({
      projectId: projectID,
      scope: "personal-coding" as const,
      resourceId: workspaceID,
    }),
    fetch: ({ workspaceID }, signal) =>
      listPersonalCodingSessions({ data: [workspaceID], ...(signal ? { signal } : {}) }),
    fallbackError: "",
  });

  const preloadedBySpace = createMemo(() => {
    const grouped: Partial<Record<PersonalCodingSpace, PersonalCodingSessionSummary[]>> = {};
    for (const s of allCodingSessionsQuery.data() ?? []) {
      const list = grouped[s.space] ?? [];
      list.push(s);
      grouped[s.space] = list;
    }
    return grouped;
  });

  const allRunningCodingSessions = createMemo<PersonalCodingSessionSummary[]>(() => {
    const merged = new Map<string, PersonalCodingSessionSummary>();
    for (const s of allCodingSessionsQuery.data() ?? []) merged.set(s.id, s);
    if (showPersonalCoding()) for (const s of coding.view()?.sessions ?? []) merged.set(s.id, s);
    return [...merged.values()].filter((s) => s.state === "working");
  });

  const showExpandedSidebar = () => !props.split && !windowState.narrowViewport();
  const activateCodingSpace = (space: PersonalCodingSpace) => {
    if (codingSpace() !== space)
      void spaceActions.selectChatTarget(
        { kind: "coding", space },
        { openDock: !showExpandedSidebar() },
      );
  };

  const codingSessions: CodingSwitcherSessions = {
    sessionsFor: (space) =>
      showPersonalCoding() && coding.space() === space
        ? (coding.view()?.sessions ?? [])
        : (preloadedBySpace()[space] ?? []),
    activeSpace: () => (showPersonalCoding() ? coding.space() : undefined),
    activeSessionId: () => (showPersonalCoding() ? coding.view()?.sessionId : undefined),
    canCreateSession: () => Boolean(coding.workspaceReady() || derived.personalWorkspaceID()),
    onSelectSession: (space, sessionId) => {
      coding.selectSession(space, sessionId);
      activateCodingSpace(space);
    },
    onNewSession: (space) => {
      activateCodingSpace(space);
      void coding.newSession(space);
    },
  };

  return (
    <section
      class={`agent-panel chat-surface ${threadTicketID() ? "chat-surface-ticket" : "chat-surface-full"} @container relative z-auto inset-auto flex size-full min-w-0 min-h-0 m-0 flex-col p-0 border-0 rounded-none text-ink bg-transparent shadow-none [backdrop-filter:none] transform-none animate-none selection:text-ink selection:bg-accent-strong`}
      aria-label={
        threadTicketID()
          ? t("desktop.ticketThreadAria", { ref: ticketReference(threadTicketID() ?? "") })
          : t("desktop.orchestratorChatAria")
      }
    >
      <ChatPanelHeader
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        showExpandedSidebar={showExpandedSidebar()}
        sidebarOpen={sidebarOpen()}
        onToggleSidebar={() => setSidebarOpen((o) => !o)}
        ticketImplementationSelected={Boolean(
          threadTicketID() && threadTicketID() === presentation.threadChange()?.ticketId,
        )}
        codingControls={showPersonalCoding() ? coding : undefined}
        codingSessions={codingSessions}
        split={props.split}
        onExpand={props.onExpand}
        onReturnToStage={props.onReturnToStage}
        onHeaderContextMenu={props.onHeaderContextMenu}
        onClose={() => (props.onCloseWindow ? props.onCloseWindow() : derived.collapseChat())}
      />
      <div class="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <Show when={showExpandedSidebar() && sidebarOpen()}>
          <TelegramThreadsSidebar codingSessions={codingSessions} />
        </Show>
        <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PinnedLiveStatusBar
            showPersonalCoding={showPersonalCoding()}
            codingControls={showPersonalCoding() ? coding : undefined}
          />
          <div
            class={`chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0 ${
              !props.split ? "w-full max-w-[52rem] mx-auto px-3 py-0 @max-[520px]:p-0" : "p-0"
            }`}
          >
            <Show
              when={showPersonalCoding()}
              fallback={
                <AssistantThread
                  onRequestCustomReply={(next) => {
                    setReplyTarget(next);
                    composerRequests.requestComposer({ focus: true });
                  }}
                />
              }
            >
              <PersonalCodingThread controller={coding} />
            </Show>
            <AssistantComposer
              codingController={showPersonalCoding() ? coding : undefined}
              showExpandedSidebar={showExpandedSidebar()}
              runningCodingSessions={allRunningCodingSessions()}
              onOpenCodingSession={codingSessions.onSelectSession}
              replyTarget={replyTarget()}
              onClearReplyTarget={() => setReplyTarget(undefined)}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
