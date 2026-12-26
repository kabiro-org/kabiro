import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Show, untrack } from "solid-js";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { NotificationBadge } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { AssistantComposer } from "./assistant-composer";
import { interviewReplyLabel, resolveChatHeaderIdentity } from "./assistant-presentation";
import { AssistantThread } from "./assistant-thread";
import { changeStatusLabel, useDraftText } from "./chat-primitives";
import {
  type ChatTarget,
  type InterviewReplyTarget,
  isRunningProjectChange,
  resolveSmartFollowTarget,
  selectedSessionId,
  useDesktopShell,
} from "./desktop-space-state";
import { latestAgentToolActivity } from "./kabiro-agent-state";
import { OrchestratorThreadSwitcher } from "./orchestrator-chrome";
import { TopDock } from "./top-dock";

const targetRef = (tgt: Exclude<ChatTarget, { readonly kind: "orchestrator" }>) =>
  ticketReference(tgt.ticketID);

function ChatPanelHeader(props: {
  switcherOpen: boolean;
  onSwitcherOpenChange: (open: boolean) => void;
  ticketImplementationSelected: boolean;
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
    assistantTicketID,
    detail,
    changes,
    board,
    windowState,
    inbox,
    nav,
    commands,
  } = shell;

  const target = () => store.chatTarget;
  const switcherAttention = () => inbox.allNeedsYou().length;

  const ticketTitle = createMemo(() => {
    const tid = assistantTicketID();
    if (!tid) return undefined;
    return detail()?.ticket.id === tid
      ? detail()?.ticket.title
      : board.ticketIndex().byID.get(tid)?.title;
  });

  const companionVisible = () => {
    const tgt = target();
    return Boolean(
      props.split &&
        tgt.kind === "ticket" &&
        windowState.desktopSpace() === "ticket" &&
        selectedTicketID() === tgt.ticketID,
    );
  };

  const headerIdentity = createMemo(() => {
    const tgt = target();
    return resolveChatHeaderIdentity({
      target: tgt,
      companionVisible: companionVisible(),
      ticketRef: tgt.kind === "ticket" ? targetRef(tgt) : undefined,
      ticketTitle: ticketTitle(),
      ticketImplementationSelected: props.ticketImplementationSelected,
    });
  });

  const reviewInbox = createMemo(() => {
    const tid = assistantTicketID();
    const pid = selectedProjectID();
    return tid
      ? inbox
          .allNeedsYou()
          .find((i) => i.target === "review" && i.ticketId === tid && (!pid || i.projectId === pid))
      : undefined;
  });

  const showTicketLink = () => {
    const tgt = target();
    return tgt.kind === "ticket" && !companionVisible() && !reviewInbox();
  };

  const runningTicketStatus = createMemo(() => {
    const tid = assistantTicketID();
    if (!tid) return undefined;
    const change = changes().find((c) => c.id === tid);
    if (!change || !isRunningProjectChange(change, selectedProjectID())) return undefined;
    return latestAgentToolActivity(shell.agentState.agent().messages) ?? changeStatusLabel(change);
  });

  const crossReturn = () => {
    const ret = store.crossProjectReturn;
    return ret && ret.projectID !== selectedProjectID() ? ret : undefined;
  };

  return (
    <WindowChromeBar
      start={
        <div class="chat-header-start flex min-w-0 items-center gap-1">
          <Show when={target().kind !== "orchestrator"}>
            <Button
              variant="icon"
              size="sm"
              class="chat-header-back rounded-pill text-ink-muted hover:text-ink"
              aria-label={t("desktop.backToOrchestrator")}
              data-tip={t("desktop.backToOrchestrator")}
              data-tip-speed="quick"
              onClick={() =>
                void commands.space.selectChatTarget({ kind: "orchestrator" }, { openDock: true })
              }
            >
              <Icon name="arrow-left" />
            </Button>
          </Show>
          <OrchestratorThreadSwitcher
            open={props.switcherOpen}
            onOpenChange={props.onSwitcherOpenChange}
            trigger={
              <>
                <Show when={headerIdentity().ref}>
                  {(ref) => (
                    <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
                      {ref()}
                    </span>
                  )}
                </Show>
                <span class="chat-header-title-stack flex min-w-0 flex-1 flex-col">
                  <strong class="chat-header-title min-w-0 truncate text-sm font-semibold leading-tight text-ink">
                    {headerIdentity().title}
                  </strong>
                  <Show when={runningTicketStatus() ?? headerIdentity().subtitle}>
                    {(sub) => (
                      <span
                        class={[
                          "chat-header-subtitle truncate text-xs leading-tight text-ink-muted",
                          runningTicketStatus() ? "text-shimmer" : "",
                          !runningTicketStatus() && headerIdentity().subtitleMono
                            ? "font-mono"
                            : "",
                        ]}
                      >
                        {sub()}
                      </span>
                    )}
                  </Show>
                </span>
                <NotificationBadge count={switcherAttention()} />
                <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                  <Icon name="chevron" />
                </span>
              </>
            }
          />
          <Show when={crossReturn()}>
            {(ret) => (
              <button
                type="button"
                class="chat-cross-return inline-flex h-6 max-w-[140px] flex-none cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-subpane px-2 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:bg-accent hover:text-river-deep [&_svg]:size-3"
                data-tip={t("desktop.backToProject", { project: ret().projectName })}
                onClick={() => {
                  const back = ret();
                  shell.setStore((s) => {
                    s.crossProjectReturn = undefined;
                  });
                  void Promise.resolve(nav.selectProject(back.projectID)).then(() => {
                    void commands.space.selectChatTarget(back.target, {
                      openDock: true,
                      projectID: back.projectID,
                    });
                  });
                }}
              >
                <Icon name="arrow-left" />
                <span class="truncate">{ret().projectName}</span>
              </button>
            )}
          </Show>
        </div>
      }
      actions={
        <div class="chat-header-actions flex flex-none items-center gap-1">
          <Show when={reviewInbox()}>
            {(item) => (
              <Button
                variant="primary"
                size="xs"
                class="h-7 min-h-7 rounded-pill px-2.5 text-xs"
                onClick={() => void inbox.open(item(), false)}
              >
                {t("common.review")}
              </Button>
            )}
          </Show>
          <Show when={showTicketLink()}>
            <Button
              variant="quiet"
              size="xs"
              class="chat-header-spec-link h-7 min-h-7 rounded-pill px-2.5 text-xs"
              aria-label={t("desktop.openTicket")}
              data-tip={t("desktop.openTicket")}
              data-tip-speed="quick"
              onClick={() => {
                const tid = assistantTicketID();
                if (tid) nav.selectTicket(tid);
              }}
            >
              <Icon name="external" />
              <span>{t("desktop.ticket")}</span>
            </Button>
          </Show>
          <Show
            when={
              target().kind === "orchestrator" &&
              Boolean(selectedSessionId(store.session) || shell.conversationState.current()?.id)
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
                const id =
                  selectedSessionId(store.session) ?? shell.conversationState.current()?.id;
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
        </div>
      }
      windowControls={
        <WindowControlCluster
          hasActions={Boolean(
            reviewInbox() || showTicketLink() || target().kind === "orchestrator",
          )}
          extra={
            <Show when={props.onExpand || props.onReturnToStage}>
              <Show
                when={props.split}
                fallback={
                  <Show when={props.onReturnToStage}>
                    {(onReturn) => (
                      <Button
                        variant="icon"
                        size="sm"
                        class="window-utility-button rounded-pill"
                        aria-label={t("desktop.backToStage", { space: t("desktop.home") })}
                        data-tip={t("desktop.backToStage", { space: t("desktop.home") })}
                        data-tip-kbd={formatShortcut("mod+j")}
                        data-tip-speed="quick"
                        onClick={() => onReturn()()}
                      >
                        <Icon name="agent-panel" />
                      </Button>
                    )}
                  </Show>
                }
              >
                <Show when={props.onExpand}>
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
              </Show>
            </Show>
          }
          onClose={props.onClose}
          closeLabel={t("desktop.returnToIsland")}
        />
      }
    />
  );
}

export function AssistantPanel(props: {
  split?: boolean | undefined;
  showSidebarDock?: boolean | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onCloseWindow?: () => void;
}) {
  const shell = useDesktopShell();
  const {
    store,
    selectedTicketID,
    assistantTicketID,
    windowState,
    agentState,
    presentation,
    assistantPending,
    commands,
  } = shell;

  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [threadDraft, setThreadDraft] = useDraftText(() =>
    agentState.agentCommandScope("project-message"),
  );
  const [multiSelection, setMultiSelection] = createSignal<Record<string, string[]>>({});
  const isBuild = () => presentation.conversationMode() === "build";

  const activeReply = createMemo<InterviewReplyTarget | undefined>(() => {
    if (isBuild() || !presentation.pendingInterview()) return undefined;
    const entry = presentation.currentInterviewQuestion();
    const question = entry ? conversationQuestion(entry) : undefined;
    if (!entry || !question) return undefined;
    return {
      entryID: entry.id,
      question,
      label: interviewReplyLabel(entry.body),
      selectedOptionIds: multiSelection()[entry.id] ?? [],
    };
  });

  // Smart Follow: sync split Chat automatically with the visible stage (Board / Ticket)
  createChangeEffect(
    () => ({
      splitOpen: Boolean(props.split && windowState.agentOpen() && !windowState.narrowViewport()),
      space: windowState.desktopSpace(),
      ticketID: selectedTicketID(),
    }),
    (cur) => {
      if (!cur.splitOpen) return;
      const currentTarget = untrack(() => store.chatTarget);
      const hasUnsentDraft = Boolean(untrack(threadDraft).trim());
      const next = resolveSmartFollowTarget({
        splitChatOpen: cur.splitOpen,
        space: cur.space,
        selectedTicketID: cur.ticketID,
        currentTarget,
        hasUnsentDraft,
        hasActiveReply: Boolean(untrack(activeReply)),
        hasActiveStream: untrack(assistantPending),
      });
      if (next) void commands.space.selectChatTarget(next, { openDock: false });
    },
    { defer: true },
  );

  return (
    <section
      class={[
        "agent-panel chat-surface",
        assistantTicketID() ? "chat-surface-ticket" : "chat-surface-full",
        "flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-transparent",
      ]}
      aria-label={t("desktop.orchestratorChatAria")}
    >
      <Show when={props.showSidebarDock}>
        <TopDock variant="sidebar-bar" onOpenShortcuts={props.onOpenShortcuts} />
      </Show>
      <ChatPanelHeader
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        ticketImplementationSelected={Boolean(
          assistantTicketID() && assistantTicketID() === presentation.threadChange()?.id,
        )}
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
      <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <AssistantThread />
      </div>
      <AssistantComposer
        draft={threadDraft()}
        onDraftChange={setThreadDraft}
        activeReply={activeReply()}
        onClearMultiSelection={(entryID) =>
          setMultiSelection((prev) => {
            const next = { ...prev };
            delete next[entryID];
            return next;
          })
        }
      />
    </section>
  );
}
