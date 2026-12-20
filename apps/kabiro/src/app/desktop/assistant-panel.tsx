import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { listPersonalCodingSessions } from "../../platform/server-functions/coding";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { queryKeys } from "../realtime/query-keys";
import { createLiveQuery } from "../realtime/reads";
import { Button } from "../ui/button";
import { NotificationBadge } from "../ui/feedback";
import { Icon, IconBox, type IconName } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { AssistantComposer } from "./assistant-composer";
import { AssistantThread } from "./assistant-thread";
import { type ChatSessionAdapter, createChatSessionAdapter } from "./chat-session-adapter";
import {
  type ChatTarget,
  desktopSpaceLabel,
  resolveSmartFollowTarget,
  useDesktopAssistant,
  useDesktopShell,
} from "./desktop-space-state";
import { OrchestratorThreadSwitcher, TelegramThreadsSidebar } from "./orchestrator-chrome";
import {
  createPersonalCodingController,
  type PersonalCodingController,
} from "./personal-coding-state";
import { type CodingSwitcherSessions, resolveChatHeaderIdentity } from "./window-header";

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

function PinnedLiveStatusBar(props: { session: ChatSessionAdapter }) {
  const { permissions, assistantTicketID, commands } = useDesktopShell();
  const { agentState, presentation } = useDesktopAssistant();
  const [planOpen, setPlanOpen] = createSignal(() => {
    assistantTicketID();
    return false;
  });
  const todos = () =>
    props.session.pinnedStatus()?.ticketRunning ? (agentState.agent().todos ?? []) : [];

  return (
    <Show when={props.session.pinnedStatus()}>
      {(meta) => (
        <div
          class={[
            "pinned-live-status-bar flex flex-none flex-col border-b border-line-subtle px-3 py-1.5 text-xs",
            meta().failed
              ? "bg-danger-surface/75 text-danger"
              : meta().offline
                ? "bg-warning-soft/55 text-warning"
                : "bg-subpane text-ink",
          ]}
          role="status"
        >
          <div class="flex min-w-0 items-center justify-between gap-2">
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                class={[
                  "size-1.5 flex-none rounded-full",
                  meta().failed
                    ? "bg-danger"
                    : meta().offline
                      ? "bg-warning"
                      : "bg-river-deep animate-pulse motion-reduce:animate-none shadow-[0_0_0_2px_var(--color-river-soft)]",
                ]}
                aria-hidden="true"
              />
              <span class={["flex-none font-medium", { "text-shimmer": Boolean(meta().running) }]}>
                {meta().text}
              </span>
              <Show when={todos().length > 0}>
                <span class="flex-none font-mono text-[11px] tabular-nums text-ink-muted">
                  ·{" "}
                  {t("desktop.pinnedPlanProgress", {
                    done: todos().filter((i) => i.status === "completed").length,
                    total: todos().length,
                  })}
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
                  class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border border-line-subtle bg-subpane px-2 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink"
                  aria-expanded={planOpen() ? "true" : "false"}
                  onClick={() => setPlanOpen((o) => !o)}
                >
                  <span>{t("desktop.pinnedPlanToggle")}</span>
                  <span
                    class={["text-[9px] transition-transform", { "rotate-180": planOpen() }]}
                    aria-hidden="true"
                  >
                    ▾
                  </span>
                </button>
              </Show>
              <Show when={meta().ticketRunning && permissions.canDevelopProject()}>
                <button
                  type="button"
                  class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border border-line-subtle bg-subpane px-2 text-[11px] font-medium text-river-deep transition-colors hover:border-line-accent hover:bg-accent/60"
                  onClick={() =>
                    void commands.spaceActions.openTicketIDE(true, presentation.threadChange()?.id)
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
                      class={[
                        "mt-0.5 inline-flex size-3 flex-none items-center justify-center [&_svg]:size-3",
                        item().status === "completed"
                          ? "text-success"
                          : item().status === "in_progress"
                            ? "text-river-deep"
                            : "text-ink-faint",
                      ]}
                      aria-hidden="true"
                    >
                      <Switch fallback={<span class="size-1.5 rounded-full bg-current" />}>
                        <Match when={item().status === "completed"}>
                          <Icon name="check" />
                        </Match>
                        <Match when={item().status === "in_progress"}>
                          <span class="size-1.5 rounded-full bg-river-deep animate-pulse motion-reduce:animate-none" />
                        </Match>
                      </Switch>
                    </span>
                    <span
                      class={[
                        "min-w-0 flex-1 [overflow-wrap:anywhere]",
                        item().status === "completed" || item().status === "cancelled"
                          ? "text-ink-faint line-through"
                          : item().status === "in_progress"
                            ? "font-medium text-ink"
                            : "text-ink-muted",
                      ]}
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

const targetRef = (tgt: Exclude<ChatTarget, { readonly kind: "orchestrator" }>) =>
  tgt.kind === "ticket" ? ticketReference(tgt.ticketID) : t("desktop.ide");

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
  const {
    store,
    detail,
    board,
    windowState,
    derived,
    controllers: { workspaceActions },
    commands: { spaceActions },
  } = useDesktopShell();
  const { presentation } = useDesktopAssistant();

  const target = () => store.chatTarget;
  const threadTicketID = () =>
    target().kind === "ticket"
      ? (target() as Extract<ChatTarget, { kind: "ticket" }>).ticketID
      : undefined;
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
        windowState.workspaceView() === "ticket" &&
        store.selectedTicketID === threadTicketID(),
    );
  const backLabel = () => {
    const cross = store.crossProjectReturn;
    if (!store.chatHistory.length && cross)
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
    const id = tab?.ticketID ?? store.selectedTicketID;
    return t("desktop.backToStage", {
      stage: desktopSpaceLabel(windowState.desktopSpace(), {
        ticketRef: id ? ticketReference(id) : undefined,
        draftTitle: tab?.view === "ticket-draft" ? tab.label : undefined,
      }),
    });
  };
  const statusDot = () => {
    const [cur, c] = [target(), props.codingControls];
    if (cur.kind === "coding" && c)
      return c.isWorking()
        ? {
            cls: "animate-pulse motion-reduce:animate-none bg-river-deep",
            label: t("desktop.workspaceWorking"),
          }
        : c.isAvailable()
          ? { cls: "bg-[var(--color-success)]", label: t("desktop.workspaceReady") }
          : {
              cls: "animate-pulse motion-reduce:animate-none bg-[var(--color-warning)]",
              label: t("desktop.workspaceWaking"),
            };
    if (cur.kind === "ticket" && props.ticketImplementationSelected) {
      const busy = presentation.agentTurnBusy();
      return {
        cls: busy ? "bg-warning animate-pulse motion-reduce:animate-none" : "bg-success",
        label: t(busy ? "desktop.codingAgentWorking" : "desktop.codingAgent"),
      };
    }
    return undefined;
  };
  const titleContent = () => {
    const [cur, c] = [target(), props.codingControls];
    const v = cur.kind === "coding" && c ? c.view() : undefined;
    const sessionTitle =
      cur.kind === "coding"
        ? v?.sessionTitle?.trim() ||
          (v?.sessionId ? v.sessions.find((s) => s.id === v.sessionId)?.title.trim() : "") ||
          props.codingSessions.sessions()[0]?.title.trim() ||
          undefined
        : undefined;
    const companionVisible = Boolean(
      props.split &&
        !windowState.chatExpanded() &&
        !windowState.narrowViewport() &&
        (cur.kind === "ticket"
          ? isTicketOnStage()
          : cur.kind === "coding" && windowState.hasPane("ide")),
    );
    const id = resolveChatHeaderIdentity({
      target: cur,
      companionVisible,
      projectName: board.selectedProject()?.name,
      sessionTitle,
      branch: v?.branch || undefined,
      ticketRef: threadTicketID() ? ticketReference(threadTicketID() ?? "") : undefined,
      ticketTitle: threadTicket()?.title,
      ticketImplementationSelected: props.ticketImplementationSelected,
    });
    return (
      <>
        <IconBox
          name={id.icon}
          class="chat-header-sparkle size-4 text-river-deep [&_svg]:size-[15px]"
        />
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
                  class={[
                    "min-w-0 max-w-[120px] shrink truncate font-normal text-ink-muted",
                    id.subtitleMono ? "font-mono text-[11px]" : "text-xs",
                  ]}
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
              class={["chat-thread-dot flex-none size-[7px] rounded-full", dot().cls]}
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
  const canNewCoding = () => target().kind === "coding" && props.codingSessions.canCreateSession();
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
              (target().kind !== "orchestrator" || Boolean(store.crossProjectReturn)) &&
              !sidebarExpanded()
            }
          >
            <HeaderIconBtn
              icon="arrow-left"
              class="chat-header-back"
              label={backLabel()}
              onClick={() => {
                props.onSwitcherOpenChange(false);
                void spaceActions.goBackChat();
              }}
            />
          </Show>
          <Show
            when={
              sidebarExpanded() && !store.chatHistory.length ? store.crossProjectReturn : undefined
            }
          >
            {(cross) => (
              <Button
                variant="pill"
                size="xs"
                class="chat-header-cross-project-back flex-none text-river-deep"
                aria-label={backLabel()}
                data-tip={backLabel()}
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
                {titleContent()}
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
                  {titleContent()}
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
        <Show when={canNewCoding()}>
          <HeaderIconBtn
            icon="plus"
            class="chat-header-new-session rounded-pill text-ink-muted hover:text-ink"
            label={t("desktop.workspaceNewSession")}
            onClick={() => props.codingSessions.onNewSession()}
          />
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
          closeTipKbd={formatShortcut("mod+j")}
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
  const shell = useDesktopShell();
  const assistant = useDesktopAssistant();
  const { permissions, store, assistantTicketID, windowState, derived, commands } = shell;
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const isCodingTarget = () => store.chatTarget.kind === "coding";
  const showPersonalCoding = () => isCodingTarget() && permissions.canDevelopProject();
  const coding = createPersonalCodingController(shell, showPersonalCoding);
  const activeCoding = () => (showPersonalCoding() ? coding : undefined);
  const chatSession = createChatSessionAdapter({ shell, assistant, coding: activeCoding });

  const allSessionsQuery = createLiveQuery<
    PersonalCodingSessionSummary[],
    { projectID: string; workspaceID: string }
  >({
    scope: () => {
      const [projectID, workspaceID] = [store.selectedProjectID, derived.personalWorkspaceID()];
      return projectID && workspaceID && permissions.canDevelopProject() && !showPersonalCoding()
        ? { projectID, workspaceID }
        : undefined;
    },
    staleCacheKey: ({ workspaceID }) => queryKeys.personalCodingSessions(workspaceID),
    readSource: ({ projectID, workspaceID }) => ({
      projectId: projectID,
      scope: "personal-coding" as const,
      resourceId: workspaceID,
    }),
    fetch: ({ workspaceID }, signal) =>
      listPersonalCodingSessions({ data: workspaceID, ...(signal ? { signal } : {}) }),
    fallbackError: "",
  });

  const showExpandedSidebar = () => !props.split && !windowState.narrowViewport();
  const activateCoding = () => {
    if (!isCodingTarget())
      void commands.spaceActions.selectChatTarget(
        { kind: "coding" },
        { openDock: !showExpandedSidebar() },
      );
  };
  let prevFollowState:
    | {
        readonly projectID: string | undefined;
        readonly agentOpen: boolean;
        readonly space: ReturnType<typeof windowState.desktopSpace>;
        readonly selectedTicketID: string | undefined;
        readonly ideIsTicketWorkspace: boolean;
      }
    | undefined;
  createChangeEffect(
    () => {
      const tab = windowState.activeWorkspaceTab();
      return {
        projectID: store.selectedProjectID,
        agentOpen: windowState.agentOpen(),
        space: windowState.desktopSpace(),
        selectedTicketID: store.selectedTicketID,
        ideIsTicketWorkspace: Boolean(tab?.view === "ide" && (tab.changeID || tab.ticketID)),
      };
    },
    (cur) => {
      const prev = prevFollowState;
      prevFollowState = cur;
      if (!prev || prev.projectID !== cur.projectID) return;
      const openedNow = !prev.agentOpen && cur.agentOpen;
      const stageChanged =
        prev.space !== cur.space ||
        prev.selectedTicketID !== cur.selectedTicketID ||
        prev.ideIsTicketWorkspace !== cur.ideIsTicketWorkspace;
      if (!openedNow && !stageChanged) return;
      const splitChatOpen = Boolean(
        untrack(() => props.split) && cur.agentOpen && !untrack(windowState.chatExpanded),
      );
      const next = resolveSmartFollowTarget({
        splitChatOpen,
        space: cur.space,
        selectedTicketID: cur.selectedTicketID,
        ideIsTicketWorkspace: cur.ideIsTicketWorkspace,
        canDevelop: untrack(permissions.canDevelopProject),
        currentTarget: untrack(() => store.chatTarget),
        hasUnsentDraft: untrack(chatSession.hasUnsentDraft),
        hasActiveReply: Boolean(untrack(chatSession.activeReply)),
        hasActiveStream:
          Boolean(untrack(assistant.conversationState.provisional)) ||
          untrack(assistant.assistantPending) ||
          Boolean(untrack(activeCoding)?.isWorking()),
      });
      if (next) void commands.spaceActions.selectChatTarget(next, { recordHistory: false });
    },
  );
  let cachedCodingWorkspaceID: string | undefined;
  let cachedCodingSessions: PersonalCodingSessionSummary[] = [];
  const codingSessions: CodingSwitcherSessions = {
    sessions: () => {
      const wsID = derived.personalWorkspaceID();
      if (wsID !== cachedCodingWorkspaceID) {
        cachedCodingWorkspaceID = wsID;
        cachedCodingSessions = [];
      }
      const live = showPersonalCoding() ? coding.view()?.sessions : allSessionsQuery.data();
      if (live !== undefined) {
        cachedCodingSessions = live;
        return live;
      }
      return cachedCodingSessions;
    },
    activeSessionId: () => (showPersonalCoding() ? coding.view()?.sessionId : undefined),
    canCreateSession: () => Boolean(coding.workspaceReady() || derived.personalWorkspaceID()),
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
      <ChatPanelHeader
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        showExpandedSidebar={showExpandedSidebar()}
        sidebarOpen={sidebarOpen()}
        onToggleSidebar={() => setSidebarOpen((o) => !o)}
        ticketImplementationSelected={Boolean(
          assistantTicketID() &&
            assistantTicketID() === assistant.presentation.threadChange()?.ticketId,
        )}
        codingControls={activeCoding()}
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
          <PinnedLiveStatusBar session={chatSession} />
          <div
            class={[
              "chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0",
              !props.split ? "w-full max-w-[52rem] mx-auto px-3 py-0 @max-[520px]:p-0" : "p-0",
            ]}
          >
            <AssistantThread session={chatSession} />
            <AssistantComposer session={chatSession} />
          </div>
        </div>
      </div>
    </section>
  );
}
