import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { listPersonalCodingSessions } from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { t } from "../i18n/client";
import { createChangeEffect, createLiveQuery } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { AssistantComposer } from "./assistant-composer";
import { AssistantThread } from "./assistant-thread";
import { desktopSpaceLabel } from "./desktop-space-state";
import { latestAgentToolActivity } from "./kabiro-agent-state";
import {
  type DesktopContext,
  type InterviewReplyTarget,
  isRunningProjectChange,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import { OrchestratorThreadSwitcher, TelegramThreadsSidebar } from "./orchestrator-chrome";
import {
  type PendingCodingSessionAction,
  type PersonalCodingHeaderControls,
  PersonalCodingPanel,
} from "./personal-coding-panel";
import {
  type CodingSwitcherSessions,
  resolveChatHeaderIdentity,
  spaceLabelFor,
} from "./window-header";

function codingTriggerDot(controls: PersonalCodingHeaderControls): {
  className: string;
  label: string;
} {
  if (controls.isWorking()) {
    return { className: "animate-pulse bg-river-deep", label: t("desktop.workspaceWorking") };
  }
  if (controls.isAvailable()) {
    return { className: "bg-[var(--color-success)]", label: t("desktop.workspaceReady") };
  }
  return {
    className: "animate-pulse bg-[var(--color-warning)]",
    label: t("desktop.workspaceWaking"),
  };
}

function PinnedLiveStatusBar(props: {
  desktop: DesktopContext;
  showPersonalCoding: boolean;
  codingControls: PersonalCodingHeaderControls | undefined;
}) {
  const [planOpen, setPlanOpen] = createSignal(false);
  const { signals, permissions } = props.desktop.core;
  const { agentState, presentation } = props.desktop;
  const { spaceActions } = props.desktop.commands;

  createChangeEffect(
    () => signals.assistantTicketID(),
    () => setPlanOpen(false),
  );

  const ticketChange = () =>
    signals.assistantTicketID() && !props.showPersonalCoding
      ? presentation.threadChange()
      : undefined;

  const ticketRunning = createMemo(() => {
    const change = ticketChange();
    return Boolean(change && isRunningProjectChange(change, change.projectId));
  });

  const ticketHardFailed = createMemo(() => {
    const change = ticketChange();
    if (!change || ticketRunning()) return false;
    return (
      change.state === "failed" ||
      (presentation.agentViewLoaded() && agentState.agent().state === "failed")
    );
  });

  const latestToolActivity = createMemo(() =>
    ticketRunning() ? latestAgentToolActivity(agentState.agent().messages) : undefined,
  );

  const todos = () => (ticketRunning() ? (agentState.agent().todos ?? []) : []);
  const doneTodos = () => todos().filter((item) => item.status === "completed").length;

  const codingRunning = () =>
    Boolean(props.showPersonalCoding && props.codingControls?.isWorking());
  const codingFailed = () =>
    Boolean(props.showPersonalCoding && !codingRunning() && props.codingControls?.sessionFailed());

  const visible = () => ticketRunning() || ticketHardFailed() || codingRunning() || codingFailed();

  const statusText = () => {
    if (codingRunning()) return t("desktop.sessionStateWorking");
    if (codingFailed()) return t("common.chatActivityFailed");
    const change = ticketChange();
    if (change?.state === "verifying") return t("desktop.verifyingBranch");
    if (change?.state === "delivering") return t("desktop.deliveringChanges");
    if (ticketHardFailed()) return t("common.chatActivityFailed");
    return t("desktop.codingAgentWorking");
  };

  const detailText = () => {
    if (codingRunning()) return props.codingControls?.activeToolLabel();
    if (codingFailed()) return props.codingControls?.lastError();
    if (ticketHardFailed()) return agentState.agent().lastError || ticketChange()?.failure;
    return latestToolActivity();
  };

  return (
    <Show when={visible()}>
      <div
        class={`pinned-live-status-bar flex flex-none flex-col border-b border-line-subtle px-3 py-1.5 text-xs ${
          ticketHardFailed() || codingFailed()
            ? "bg-danger-surface/75 text-danger"
            : "bg-[color-mix(in_srgb,var(--material-chrome)_44%,transparent)] text-ink"
        }`}
        role="status"
      >
        <div class="flex min-w-0 items-center justify-between gap-2">
          <div class="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              class={`size-1.5 flex-none rounded-full ${
                ticketHardFailed() || codingFailed()
                  ? "bg-danger"
                  : "bg-river-deep animate-pulse shadow-[0_0_0_2px_var(--color-river-soft)]"
              }`}
              aria-hidden="true"
            />
            <span
              class={`flex-none font-medium ${
                ticketRunning() || codingRunning() ? "text-shimmer" : ""
              }`}
            >
              {statusText()}
            </span>
            <Show when={todos().length > 0}>
              <span class="flex-none font-mono text-[11px] text-ink-muted">
                · {t("desktop.pinnedPlanProgress", { done: doneTodos(), total: todos().length })}
              </span>
            </Show>
            <Show when={detailText()}>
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
                onClick={() => setPlanOpen((open) => !open)}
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
            <Show when={ticketRunning() && permissions.canDevelopProject()}>
              <button
                type="button"
                class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border border-line-subtle bg-card/70 px-2 text-[11px] font-medium text-river-deep transition-colors hover:border-line-accent hover:bg-accent/60"
                onClick={() => void spaceActions.openTicketIDE(true, ticketChange()?.id)}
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
    </Show>
  );
}

function ChatPanelHeader(props: {
  desktop: DesktopContext;
  switcherOpen: boolean;
  onSwitcherOpenChange: (open: boolean) => void;
  showExpandedSidebar: boolean;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  ticketImplementationSelected: boolean;
  codingControls: PersonalCodingHeaderControls | undefined;
  codingSessions: CodingSwitcherSessions;
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onClose: () => void;
  onHeaderContextMenu?: ((event: MouseEvent) => void) | undefined;
}) {
  const { signals, board, windowState } = props.desktop.core;
  const { presentation, derived } = props.desktop;
  const { workspaceActions } = props.desktop.controllers;
  const { spaceActions } = props.desktop.commands;

  const target = () => signals.chatTarget();
  const threadTicketID = () => {
    const current = target();
    return current.kind === "ticket" ? current.ticketID : undefined;
  };
  const threadTicket = () => {
    const id = threadTicketID();
    if (!id) return undefined;
    if (signals.detail()?.ticket.id === id) return signals.detail()?.ticket;
    return board.ticketList().find((candidate) => candidate.id === id);
  };
  const threadTicketRef = () => {
    const id = threadTicketID();
    return id ? ticketReference(id) : undefined;
  };
  const isThreadTicketVisibleOnStage = () => {
    const id = threadTicketID();
    if (!id) return false;
    if (windowState.chatExpanded()) return false;
    if (windowState.narrowViewport()) return false;
    return (
      windowState.hasPane("document") &&
      windowState.workspaceView() === "ticket" &&
      signals.selectedTicketID() === id
    );
  };
  const activeCodingSpace = () => {
    const current = target();
    return current.kind === "coding" ? current.space : undefined;
  };
  const isCompanionVisible = () => {
    if (!props.split || windowState.chatExpanded() || windowState.narrowViewport()) return false;
    const current = target();
    if (current.kind === "ticket") return isThreadTicketVisibleOnStage();
    if (current.kind === "coding") {
      if (current.space === "ide") return windowState.hasPane("ide");
      return windowState.hasPane("document") && windowState.workspaceView() === current.space;
    }
    return false;
  };

  const reviewInboxForCurrentTicket = () => {
    const id = threadTicketID();
    if (!id) return undefined;
    return derived.needsYouItems().find((item) => item.ticketId === id && item.target === "review");
  };

  const otherAttentionCount = () => {
    const currentTicket = threadTicketID();
    return derived
      .allNeedsYouItems()
      .filter((item) => !(currentTicket && item.ticketId === currentTicket)).length;
  };

  const showBackButton = () =>
    target().kind !== "orchestrator" || Boolean(signals.crossProjectReturn());

  const backTargetLabel = () => {
    const crossReturn = signals.crossProjectReturn();
    if (signals.chatHistory().length === 0 && crossReturn) {
      if (crossReturn.target.kind === "ticket") {
        return t("desktop.backToProjectTarget", {
          project: crossReturn.projectName,
          target: ticketReference(crossReturn.target.ticketID),
        });
      }
      if (crossReturn.target.kind === "coding") {
        return t("desktop.backToProjectTarget", {
          project: crossReturn.projectName,
          target: spaceLabelFor(crossReturn.target.space),
        });
      }
      return t("desktop.backToProject", { project: crossReturn.projectName });
    }
    const back = spaceActions.chatBackTarget();
    if (!back || back.kind === "orchestrator") return t("desktop.backToOrchestrator");
    if (back.kind === "ticket") {
      return t("desktop.backToTarget", { target: ticketReference(back.ticketID) });
    }
    return t("desktop.backToTarget", { target: spaceLabelFor(back.space) });
  };

  const returnToStageLabel = () => {
    if (!windowState.chatExpanded() || !props.onReturnToStage) return undefined;
    const space = windowState.desktopSpace();
    const tab = windowState.activeWorkspaceTab();
    const activeTicketID = tab?.ticketID ?? signals.selectedTicketID();
    const stage = desktopSpaceLabel(space, {
      ticketRef: activeTicketID ? ticketReference(activeTicketID) : undefined,
      draftTitle: tab?.view === "ticket-draft" ? tab.label : undefined,
    });
    return t("desktop.backToStage", { stage });
  };

  const activeCodingBranch = () => {
    const current = target();
    const controls = props.codingControls;
    if (current.kind !== "coding" || !controls || controls.space() !== current.space) {
      return undefined;
    }
    return controls.branch() || undefined;
  };

  const activeCodingSessionTitle = () => {
    const current = target();
    if (current.kind !== "coding") return undefined;
    const controls = props.codingControls;
    if (controls && controls.space() === current.space) {
      const liveTitle = controls.sessionTitle()?.trim();
      if (liveTitle) return liveTitle;
      const activeId = controls.activeSessionId();
      if (activeId) {
        const match = controls.sessions().find((s) => s.id === activeId);
        if (match?.title.trim()) return match.title.trim();
      }
    }
    const preloaded = props.codingSessions.sessionsFor(current.space);
    return preloaded[0]?.title.trim() || undefined;
  };

  const triggerStatusDot = (): { className: string; label: string } | undefined => {
    const current = target();
    if (current.kind === "coding" && props.codingControls) {
      return codingTriggerDot(props.codingControls);
    }
    if (current.kind === "ticket" && props.ticketImplementationSelected) {
      const busy = presentation.agentTurnBusy();
      return {
        className: busy ? "bg-warning animate-pulse" : "bg-success",
        label: busy ? t("desktop.codingAgentWorking") : t("desktop.codingAgent"),
      };
    }
    return undefined;
  };

  const headerIdentity = () =>
    resolveChatHeaderIdentity({
      target: target(),
      companionVisible: isCompanionVisible(),
      sessionTitle: activeCodingSessionTitle(),
      branch: activeCodingBranch(),
      ticketRef: threadTicketRef(),
      ticketTitle: threadTicket()?.title,
      ticketImplementationSelected: props.ticketImplementationSelected,
    });

  const headerTitleContent = () => {
    const identity = headerIdentity();
    return (
      <>
        <span
          class="chat-header-sparkle inline-grid size-4 flex-none place-items-center text-river-deep [&_svg]:size-[15px]"
          aria-hidden="true"
        >
          <Icon name={identity.icon} />
        </span>
        <Show when={identity.ref}>
          {(ref) => (
            <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
              {ref()}
            </span>
          )}
        </Show>
        <span class="chat-header-title inline-flex items-center gap-1 min-w-0 max-w-[260px]">
          <span class="min-w-0 truncate">{identity.title}</span>
          <Show when={identity.subtitle}>
            {(subtitle) => (
              <>
                <span class="flex-none font-normal text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <span
                  class={`flex-none max-w-[120px] truncate font-normal text-ink-muted ${
                    identity.subtitleMono ? "font-mono text-[11px]" : "text-xs"
                  }`}
                >
                  {subtitle()}
                </span>
              </>
            )}
          </Show>
        </span>
        <Show when={triggerStatusDot()}>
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

  const canCreateCodingSession = () =>
    Boolean(activeCodingSpace() && props.codingSessions.canCreateSession());

  return (
    <WindowChromeBar
      class="chat-unified-header relative"
      onContextMenu={props.onHeaderContextMenu}
      start={
        <>
          <Show when={props.showExpandedSidebar}>
            <Button
              variant="icon"
              size="sm"
              class="chat-header-sidebar-toggle"
              aria-label={t("desktop.toggleThreadsSidebarAria")}
              aria-pressed={props.sidebarOpen ? "true" : "false"}
              data-tip={t("desktop.toggleThreadsSidebarAria")}
              data-tip-speed="quick"
              onClick={props.onToggleSidebar}
            >
              <Icon name="agent-panel" />
            </Button>
          </Show>

          <Show when={showBackButton() && !(props.showExpandedSidebar && props.sidebarOpen)}>
            <Button
              variant="icon"
              size="sm"
              class="chat-header-back"
              aria-label={backTargetLabel()}
              data-tip={backTargetLabel()}
              data-tip-speed="quick"
              onClick={() => {
                props.onSwitcherOpenChange(false);
                void spaceActions.goBackChat();
              }}
            >
              <Icon name="arrow-left" />
            </Button>
          </Show>

          <Show
            when={
              props.showExpandedSidebar &&
              props.sidebarOpen &&
              signals.chatHistory().length === 0 &&
              signals.crossProjectReturn()
                ? signals.crossProjectReturn()
                : undefined
            }
          >
            {(crossReturn) => (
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
                <span class="max-w-[120px] truncate">{crossReturn().projectName}</span>
              </Button>
            )}
          </Show>

          <Show
            when={!(props.showExpandedSidebar && props.sidebarOpen)}
            fallback={
              <div class="inline-flex min-w-0 items-center gap-1.5 px-1 font-sans text-sm font-semibold text-ink">
                {headerTitleContent()}
              </div>
            }
          >
            <OrchestratorThreadSwitcher
              desktop={props.desktop}
              codingSessions={props.codingSessions}
              open={props.switcherOpen}
              onOpenChange={props.onSwitcherOpenChange}
              triggerAriaLabel={
                target().kind === "orchestrator" ? undefined : t("desktop.openThreadSwitcherAria")
              }
              trigger={
                <>
                  {headerTitleContent()}
                  <Show when={otherAttentionCount() > 0}>
                    <span
                      class="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-pill bg-warning px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse"
                      title={t("desktop.unreadAttentionCount", { count: otherAttentionCount() })}
                      aria-hidden="true"
                    >
                      {otherAttentionCount() > 99 ? "99+" : otherAttentionCount()}
                    </span>
                  </Show>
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

          <Show when={reviewInboxForCurrentTicket()}>
            {(reviewItem) => (
              <Button
                variant="pill"
                size="xs"
                class="flex-none border-success/40 bg-success-soft text-success hover:bg-success hover:text-ink-inverse"
                onClick={() => void derived.openInboxFromHome(reviewItem(), false)}
              >
                <span>{t("desktop.reviewReadyShort")}</span>
              </Button>
            )}
          </Show>

          <Show
            when={
              threadTicketID() && !isThreadTicketVisibleOnStage() ? threadTicketID() : undefined
            }
          >
            {(id) => (
              <Button
                variant="pill"
                size="xs"
                class="chat-header-spec-link flex-none text-ink-muted hover:text-ink"
                aria-label={t("desktop.openTicketAria", { ref: threadTicketRef() ?? "" })}
                data-tip={threadTicket()?.title ?? t("common.openTicket")}
                data-tip-speed="quick"
                onClick={() => workspaceActions.selectTicket(id())}
              >
                <span>{t("desktop.ticket")}</span>
                <Icon name="arrow-up-right" />
              </Button>
            )}
          </Show>
        </>
      }
      actions={
        <Show when={canCreateCodingSession() ? activeCodingSpace() : undefined}>
          {(space) => (
            <Button
              variant="icon"
              size="sm"
              class="chat-header-new-session rounded-pill text-ink-muted hover:text-ink"
              aria-label={t("desktop.workspaceNewSession")}
              data-tip={t("desktop.workspaceNewSession")}
              data-tip-speed="quick"
              onClick={() => props.codingSessions.onNewSession(space())}
            >
              <Icon name="plus" />
            </Button>
          )}
        </Show>
      }
      windowControls={
        <WindowControlCluster
          hasActions={canCreateCodingSession()}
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
          closeLabel={t("desktop.closeAssistant")}
          closeTipKbd="⌘J"
        />
      }
    />
  );
}

/**
 * Unified Adaptive Kabiro-Telegram Chat Panel:
 * - Split view: single-line Header Switcher + Pinned Live Bar (only when active) + Stream + Unified 2-line Composer
 * - Expanded full-width view (>=760px): 2-column Telegram Desktop layout (collapsible Thread Sidebar + active Thread)
 */
export function AssistantPanel(props: {
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onCloseWindow?: () => void;
  onHeaderContextMenu?: (event: MouseEvent) => void;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, permissions, board, windowState, studio, conversationSelection } = desktop.core;
  const { presentation, derived } = desktop;
  const { workspaceActions } = desktop.controllers;
  const { composerRequests, spaceActions } = desktop.commands;

  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const [replyTarget, setReplyTarget] = createSignal<InterviewReplyTarget | undefined>(undefined);
  const [codingControls, setCodingControls] = createSignal<
    PersonalCodingHeaderControls | undefined
  >(undefined);
  const [sessionsBySpace, setSessionsBySpace] = createSignal<
    Partial<Record<PersonalCodingSpace, readonly PersonalCodingSessionSummary[]>>
  >({});
  const [pendingSessionAction, setPendingSessionAction] = createSignal<
    PendingCodingSessionAction | undefined
  >(undefined);

  // Preload all Personal Coding sessions across all spaces from Postgres (0ms, never wakes compute).
  const allCodingSessionsQuery = createLiveQuery<
    PersonalCodingSessionSummary[],
    { projectID: string; workspaceID: string }
  >({
    scope: () => {
      const projectID = signals.selectedProjectID();
      const workspaceID = derived.personalWorkspaceID();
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
      serverCall(
        listPersonalCodingSessions({
          data: [workspaceID],
          ...(signal ? { signal } : {}),
        }),
      ),
    fallbackError: "",
  });

  createChangeEffect(
    () => [signals.selectedProjectID(), derived.personalWorkspaceID()] as const,
    ([projectID, workspaceID], prev) => {
      if (prev && prev[0] === projectID && !prev[1] && workspaceID) return;
      setSessionsBySpace({});
      setPendingSessionAction(undefined);
    },
  );

  createChangeEffect(
    () => {
      const controls = codingControls();
      return controls ? ([controls.space(), controls.sessions()] as const) : undefined;
    },
    (snapshot) => {
      if (!snapshot) return;
      const [space, list] = snapshot;
      setSessionsBySpace((previous) => ({ ...previous, [space]: list }));
    },
  );

  const preloadedBySpace = createMemo(() => {
    const grouped: Partial<Record<PersonalCodingSpace, PersonalCodingSessionSummary[]>> = {};
    for (const session of allCodingSessionsQuery.data() ?? []) {
      const list = grouped[session.space] ?? [];
      list.push(session);
      grouped[session.space] = list;
    }
    return grouped;
  });

  const allRunningCodingSessions = createMemo<PersonalCodingSessionSummary[]>(() => {
    const merged = new Map<string, PersonalCodingSessionSummary>();
    const preloaded = allCodingSessionsQuery.data();
    if (preloaded) {
      for (const session of preloaded) merged.set(session.id, session);
    } else {
      for (const list of Object.values(sessionsBySpace())) {
        for (const session of list ?? []) merged.set(session.id, session);
      }
    }
    const live = codingControls();
    if (live) {
      for (const session of live.sessions()) merged.set(session.id, session);
    }
    return [...merged.values()].filter((session) => session.state === "working");
  });

  const showExpandedSidebar = () => !props.split && !windowState.narrowViewport();

  const codingSessions: CodingSwitcherSessions = {
    sessionsFor: (space) => {
      const live = codingControls();
      if (live && live.space() === space) return live.sessions();
      return preloadedBySpace()[space] ?? sessionsBySpace()[space] ?? [];
    },
    activeSpace: () => codingControls()?.space(),
    activeSessionId: () => codingControls()?.activeSessionId(),
    canCreateSession: () =>
      Boolean(codingControls()?.workspaceReady() || derived.personalWorkspaceID()),
    onSelectSession: (space, sessionId) => {
      const live = codingControls();
      if (live && live.space() === space) {
        live.onSelectSession(sessionId);
        return;
      }
      setPendingSessionAction({ space, kind: "select", sessionId });
      void spaceActions.selectChatTarget(
        { kind: "coding", space },
        { openDock: !showExpandedSidebar() },
      );
    },
    onNewSession: (space) => {
      const live = codingControls();
      if (live && live.space() === space) {
        live.onNewSession();
        return;
      }
      setPendingSessionAction({ space, kind: "new" });
      void spaceActions.selectChatTarget(
        { kind: "coding", space },
        { openDock: !showExpandedSidebar() },
      );
    },
  };

  const target = () => signals.chatTarget();
  const threadTicketID = () => signals.assistantTicketID();
  const threadTicketRef = () => {
    const id = threadTicketID();
    return id ? ticketReference(id) : undefined;
  };
  const ticketImplementationSelected = () =>
    Boolean(threadTicketID() && threadTicketID() === presentation.threadChange()?.ticketId);

  const codingSpace = () => {
    const current = target();
    return current.kind === "coding" ? current.space : undefined;
  };
  const showPersonalCoding = () => Boolean(codingSpace() && permissions.canDevelopProject());

  createChangeEffect(
    () => [conversationSelection.key(), presentation.pendingInterview()] as const,
    ([, pending]) => {
      if (!pending) setReplyTarget(undefined);
    },
  );

  function handleRequestCustomReply(next: InterviewReplyTarget) {
    setReplyTarget(next);
    composerRequests.requestComposer({ focus: true });
  }

  return (
    <section
      class={`agent-panel chat-surface ${threadTicketID() ? "chat-surface-ticket" : "chat-surface-full"} @container relative z-auto inset-auto flex size-full min-w-0 min-h-0 m-0 flex-col p-0 border-0 rounded-none text-ink bg-transparent shadow-none [backdrop-filter:none] transform-none animate-none selection:text-ink selection:bg-accent-strong`}
      aria-label={
        threadTicketID()
          ? t("desktop.ticketThreadAria", { ref: threadTicketRef() ?? "" })
          : t("desktop.orchestratorChatAria")
      }
    >
      <ChatPanelHeader
        desktop={desktop}
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        showExpandedSidebar={showExpandedSidebar()}
        sidebarOpen={sidebarOpen()}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        ticketImplementationSelected={ticketImplementationSelected()}
        codingControls={showPersonalCoding() ? codingControls() : undefined}
        codingSessions={codingSessions}
        split={props.split}
        onExpand={props.onExpand}
        onReturnToStage={props.onReturnToStage}
        onHeaderContextMenu={props.onHeaderContextMenu}
        onClose={() => {
          if (props.onCloseWindow) props.onCloseWindow();
          else derived.collapseChat();
        }}
      />

      <div class="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <Show when={showExpandedSidebar() && sidebarOpen()}>
          <TelegramThreadsSidebar desktop={desktop} codingSessions={codingSessions} />
        </Show>

        <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PinnedLiveStatusBar
            desktop={desktop}
            showPersonalCoding={showPersonalCoding()}
            codingControls={showPersonalCoding() ? codingControls() : undefined}
          />

          <Show
            when={showPersonalCoding() ? codingSpace() : undefined}
            fallback={
              <div
                class={`chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0 ${
                  !props.split ? "w-full max-w-[52rem] mx-auto px-3 py-0 @max-[520px]:p-0" : "p-0"
                }`}
              >
                <AssistantThread
                  desktop={desktop}
                  onRequestCustomReply={handleRequestCustomReply}
                />

                <AssistantComposer
                  desktop={desktop}
                  runningCodingSessions={allRunningCodingSessions()}
                  onOpenCodingSession={(space, sessionId) =>
                    codingSessions.onSelectSession(space, sessionId)
                  }
                  replyTarget={replyTarget()}
                  onClearReplyTarget={() => setReplyTarget(undefined)}
                />
              </div>
            }
          >
            {(space) => (
              <div
                class={`chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0 ${
                  !props.split ? "w-full max-w-[52rem] mx-auto px-3 py-0 @max-[520px]:p-0" : "p-0"
                }`}
              >
                <PersonalCodingPanel
                  projectID={signals.selectedProjectID()}
                  workspaceID={derived.personalWorkspaceID()}
                  space={space()}
                  focus={studio.activeStudioFocus()}
                  onClearFocus={() => studio.setActiveStudioFocus(undefined)}
                  queuedAutoPrompt={studio.studioQueuedPrompt()}
                  onConsumeAutoPrompt={() => studio.setStudioQueuedPrompt(undefined)}
                  pendingSessionAction={pendingSessionAction()}
                  onConsumeSessionAction={() => setPendingSessionAction(undefined)}
                  composerRequest={composerRequests.composerRequest()}
                  onConsumeComposerRequest={composerRequests.consumeComposerRequest}
                  onHeaderControls={setCodingControls}
                  tickets={board.ticketList()}
                  changes={signals.changes()}
                  runningCodingSessions={allRunningCodingSessions()}
                  onOpenTicket={(ticketID) => workspaceActions.selectTicket(ticketID)}
                  onOpenThread={(ticketID) =>
                    void spaceActions.selectChatTarget(
                      { kind: "ticket", ticketID },
                      { openDock: !showExpandedSidebar() },
                    )
                  }
                  onOpenCodingSession={(targetSpace, sessionId) =>
                    codingSessions.onSelectSession(targetSpace, sessionId)
                  }
                  onWakeWorkspace={studio.wakePersonalWorkspace}
                />
              </div>
            )}
          </Show>
        </div>
      </div>
    </section>
  );
}
