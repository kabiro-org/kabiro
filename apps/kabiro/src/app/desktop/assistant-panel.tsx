import { createSignal, Show } from "solid-js";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { AssistantComposer } from "./assistant-composer";
import { AssistantThread } from "./assistant-thread";
import { desktopSpaceLabel } from "./desktop-space-state";
import {
  type AssistantPanelModel,
  type InterviewReplyTarget,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import { OrchestratorThreadSwitcher } from "./orchestrator-chrome";
import {
  type PendingCodingSessionAction,
  type PersonalCodingHeaderControls,
  PersonalCodingPanel,
} from "./personal-coding-panel";
import { type CodingSwitcherSessions, spaceIconFor, spaceLabelFor } from "./window-header";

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

function ChatPanelHeader(props: {
  model: AssistantPanelModel;
  switcherOpen: boolean;
  onSwitcherOpenChange: (open: boolean) => void;
  ticketImplementationSelected: boolean;
  codingControls: PersonalCodingHeaderControls | undefined;
  codingSessions: CodingSwitcherSessions;
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onClose: () => void;
  onHeaderContextMenu?: ((event: MouseEvent) => void) | undefined;
}) {
  const target = () => props.model.chatTarget();
  const threadTicketID = () => {
    const current = target();
    return current.kind === "ticket" ? current.ticketID : undefined;
  };
  const threadTicket = () => {
    const id = threadTicketID();
    if (!id) return undefined;
    if (props.model.detail()?.ticket.id === id) return props.model.detail()?.ticket;
    return props.model.ticketList().find((candidate) => candidate.id === id);
  };
  const threadTicketRef = () => {
    const id = threadTicketID();
    return id ? ticketReference(id) : undefined;
  };
  const isThreadTicketVisibleOnStage = () => {
    const id = threadTicketID();
    if (!id) return false;
    if (props.model.chatDock() === "expanded") return false;
    if (props.model.narrowViewport()) return false;
    return props.model.workspaceView() === "ticket" && props.model.selectedTicketID() === id;
  };
  const activeCodingSpace = () => {
    const current = target();
    return current.kind === "coding" ? current.space : undefined;
  };

  const needsAttentionKind = (): "amber" | "ready" | undefined => {
    const items = props.model.needsYouItems();
    if (items.length === 0) return undefined;
    return items.some((item) => item.target !== "review") ? "amber" : "ready";
  };

  const backTargetLabel = () => {
    const back = props.model.chatBackTarget();
    if (!back || back.kind === "orchestrator") return t("desktop.backToOrchestrator");
    if (back.kind === "ticket") {
      return t("desktop.backToTarget", { target: ticketReference(back.ticketID) });
    }
    return t("desktop.backToTarget", { target: spaceLabelFor(back.space) });
  };

  const returnToStageLabel = () => {
    if (props.model.chatDock() !== "expanded" || !props.onReturnToStage) return undefined;
    const space = props.model.desktopSpace();
    const tab = props.model.activeWorkspaceTab();
    const activeTicketID = tab?.ticketID ?? props.model.selectedTicketID();
    const stage = desktopSpaceLabel(space, {
      ticketRef: activeTicketID ? ticketReference(activeTicketID) : undefined,
      draftTitle: tab?.view === "ticket-draft" ? tab.label : undefined,
    });
    return t("desktop.backToStage", { stage });
  };

  const activeCodingSessionTitle = () => {
    const current = target();
    const controls = props.codingControls;
    if (current.kind !== "coding" || !controls || controls.space() !== current.space) {
      return undefined;
    }
    return controls.activeSessionTitle();
  };

  // Single unified status indicator in the switcher trigger (never competing double dots).
  const triggerStatusDot = (): { className: string; label: string } | undefined => {
    const current = target();
    if (current.kind === "coding" && props.codingControls) {
      return codingTriggerDot(props.codingControls);
    }
    if (current.kind === "ticket" && props.ticketImplementationSelected) {
      const busy = props.model.agentTurnBusy();
      return {
        className: busy ? "bg-warning animate-pulse" : "bg-success",
        label: busy ? t("desktop.codingAgentWorking") : t("desktop.codingAgent"),
      };
    }
    const attention = needsAttentionKind();
    if (!attention) return undefined;
    return {
      className: attention === "amber" ? "is-amber bg-warning" : "is-ready bg-success",
      label: attention === "amber" ? t("desktop.statusNeedsAttention") : t("desktop.readyToReview"),
    };
  };

  return (
    <div
      class="desktop-pane-header chat-unified-header relative flex h-[42px] min-h-[42px] flex-none items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5"
      role="toolbar"
      aria-label={t("desktop.chatControlsAria")}
      draggable="false"
      onContextMenu={props.onHeaderContextMenu}
    >
      <div class="chat-header-left inline-flex items-center gap-1.5 min-w-0">
        <Show when={target().kind !== "orchestrator"}>
          <Button
            variant="icon"
            size="sm"
            class="chat-header-back"
            aria-label={backTargetLabel()}
            data-tip={backTargetLabel()}
            data-tip-speed="quick"
            onClick={() => {
              props.onSwitcherOpenChange(false);
              props.model.goBackChat();
            }}
          >
            <Icon name="arrow-left" />
          </Button>
        </Show>

        <OrchestratorThreadSwitcher
          model={props.model}
          codingSessions={props.codingSessions}
          open={props.switcherOpen}
          onOpenChange={props.onSwitcherOpenChange}
          triggerAriaLabel={
            target().kind === "orchestrator" ? undefined : t("desktop.openThreadSwitcherAria")
          }
          trigger={
            <>
              <Show
                when={target().kind === "ticket"}
                fallback={
                  <>
                    <span
                      class="chat-header-sparkle inline-grid flex-none place-items-center text-river-deep [&_svg]:size-[15px]"
                      aria-hidden="true"
                    >
                      <Icon
                        name={(() => {
                          const current = target();
                          return current.kind === "coding" ? spaceIconFor(current.space) : "agent";
                        })()}
                      />
                    </span>
                    <span class="chat-header-title inline-flex items-center gap-1 min-w-0 max-w-[200px]">
                      <span class="flex-none truncate">
                        {(() => {
                          const current = target();
                          return current.kind === "coding"
                            ? spaceLabelFor(current.space)
                            : t("desktop.orchestrator");
                        })()}
                      </span>
                      <Show when={activeCodingSessionTitle()}>
                        {(sessionTitle) => (
                          <>
                            <span class="flex-none font-normal text-ink-faint" aria-hidden="true">
                              ·
                            </span>
                            <span class="min-w-0 truncate font-normal text-ink-muted">
                              {sessionTitle()}
                            </span>
                          </>
                        )}
                      </Show>
                    </span>
                  </>
                }
              >
                <Show when={props.ticketImplementationSelected}>
                  <span class="flex-none text-xs font-semibold text-ink">
                    {t("desktop.codingAgent")}
                  </span>
                </Show>
                <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
                  {threadTicketRef()}
                </span>
                <Show when={threadTicket()?.title}>
                  {(title) => (
                    <span class="min-w-0 max-w-[160px] truncate text-xs font-medium text-ink-muted">
                      {title()}
                    </span>
                  )}
                </Show>
              </Show>

              <Show when={triggerStatusDot()}>
                {(dot) => (
                  <span
                    class={`chat-thread-dot flex-none size-[7px] rounded-full ${dot().className}`}
                    title={dot().label}
                    aria-hidden="true"
                  />
                )}
              </Show>
              <span
                class="chat-header-chevron flex-none [&_svg]:size-3 [&_svg]:text-ink-faint"
                aria-hidden="true"
              >
                <Icon name="chevron" />
              </span>
            </>
          }
        />

        <Show
          when={threadTicketID() && !isThreadTicketVisibleOnStage() ? threadTicketID() : undefined}
        >
          {(id) => (
            <Button
              variant="pill"
              size="xs"
              class="chat-header-spec-link flex-none text-ink-muted hover:text-ink"
              aria-label={t("desktop.openTicketAria", { ref: threadTicketRef() ?? "" })}
              data-tip={threadTicket()?.title ?? t("desktop.openTicketSpec")}
              data-tip-speed="quick"
              onClick={() => props.model.selectTicket(id())}
            >
              <span>{t("desktop.specShort")}</span>
              <Icon name="arrow-up-right" />
            </Button>
          )}
        </Show>

        <Show
          when={
            activeCodingSpace() && props.codingSessions.canCreateSession()
              ? activeCodingSpace()
              : undefined
          }
        >
          {(space) => (
            <Button
              variant="icon"
              size="xs"
              class="chat-header-new-session flex-none text-ink-faint hover:text-ink"
              aria-label={t("desktop.workspaceNewSession")}
              data-tip={t("desktop.workspaceNewSession")}
              data-tip-speed="quick"
              onClick={() => props.codingSessions.onNewSession(space())}
            >
              <Icon name="plus" />
            </Button>
          )}
        </Show>
      </div>

      <div class="chat-header-right inline-flex items-center gap-1.5 min-w-0 flex-none">
        <Show
          when={returnToStageLabel()}
          fallback={
            <Show when={props.split && props.onExpand}>
              {(onExpand) => (
                <Button
                  variant="icon"
                  size="sm"
                  class="window-utility-button"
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

        <Button
          variant="icon"
          size="sm"
          class="window-utility-button"
          aria-label={t("desktop.closeAssistant")}
          data-tip={t("desktop.closeAssistant")}
          data-tip-kbd="⌘J"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </Button>
      </div>
    </div>
  );
}

/**
 * Unified 3-Zone Chat Panel:
 * 1. ONE single-line ChatPanelHeader (Orchestrator / Studio Coding / Ticket Thread)
 * 2. Clean stream (Orchestrator/Ticket stream OR Personal Coding workspace session)
 * 3. ONE pure bottom composer
 */
export function AssistantPanel(props: {
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onCloseWindow?: () => void;
  onHeaderContextMenu?: (event: MouseEvent) => void;
}) {
  const { assistantPanelModel: model } = useDesktopWorkspace();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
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

  createChangeEffect(
    () => [model.selectedProjectID(), model.personalWorkspaceID()] as const,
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

  const codingSessions: CodingSwitcherSessions = {
    sessionsFor: (space) => {
      const live = codingControls();
      if (live && live.space() === space) return live.sessions();
      return sessionsBySpace()[space] ?? [];
    },
    activeSpace: () => codingControls()?.space(),
    activeSessionId: () => codingControls()?.activeSessionId(),
    canCreateSession: () =>
      Boolean(codingControls()?.workspaceReady() || model.personalWorkspaceID()),
    onSelectSession: (space, sessionId) => {
      const live = codingControls();
      if (live && live.space() === space) {
        live.onSelectSession(sessionId);
        return;
      }
      setPendingSessionAction({ space, kind: "select", sessionId });
      model.selectChatTarget({ kind: "coding", space });
    },
    onNewSession: (space) => {
      const live = codingControls();
      if (live && live.space() === space) {
        live.onNewSession();
        return;
      }
      setPendingSessionAction({ space, kind: "new" });
      model.selectChatTarget({ kind: "coding", space });
    },
  };

  const target = () => model.chatTarget();
  const threadTicketID = () => model.assistantTicketID();
  const threadTicketRef = () => {
    const id = threadTicketID();
    return id ? ticketReference(id) : undefined;
  };
  const ticketImplementationSelected = () =>
    Boolean(threadTicketID() && threadTicketID() === model.threadChange()?.ticketId);

  const codingSpace = () => {
    const current = target();
    return current.kind === "coding" ? current.space : undefined;
  };
  const showPersonalCoding = () => Boolean(codingSpace() && model.canDevelopProject());

  createChangeEffect(
    () => [model.assistantKey(), model.pendingInterview()] as const,
    ([, pending]) => {
      if (!pending) setReplyTarget(undefined);
    },
  );

  function handleRequestCustomReply(next: InterviewReplyTarget) {
    setReplyTarget(next);
    model.requestComposer({ focus: true });
  }

  return (
    <section
      class={`agent-panel chat-surface ${threadTicketID() ? "chat-surface-ticket" : "chat-surface-full"} @container relative z-auto inset-auto flex size-full min-w-0 min-h-0 m-0 flex-col p-0 border-0 rounded-none text-ink bg-transparent shadow-none [backdrop-filter:none] transform-none animate-none selection:text-ink selection:bg-accent-strong data-[closing=true]:animate-[panel-out_var(--duration-fast)_var(--ease-exit)_both] data-[closing=true]:pointer-events-none`}
      aria-label={
        threadTicketID()
          ? t("desktop.ticketThreadAria", { ref: threadTicketRef() ?? "" })
          : t("desktop.orchestratorChatAria")
      }
    >
      {/* Zone 1: ONE Unified Single-Line ChatPanelHeader */}
      <ChatPanelHeader
        model={model}
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        ticketImplementationSelected={ticketImplementationSelected()}
        codingControls={showPersonalCoding() ? codingControls() : undefined}
        codingSessions={codingSessions}
        split={props.split}
        onExpand={props.onExpand}
        onReturnToStage={props.onReturnToStage}
        onHeaderContextMenu={props.onHeaderContextMenu}
        onClose={() => {
          if (props.onCloseWindow) props.onCloseWindow();
          else model.collapseChat();
        }}
      />

      {/* Zone 2 & Zone 3: Personal Coding Agent OR Orchestrator/Ticket Stream + Composer */}
      <Show
        when={showPersonalCoding() ? codingSpace() : undefined}
        fallback={
          <div
            class={`chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0 ${
              !threadTicketID() || !props.split
                ? "w-full max-w-[48rem] mx-auto px-2 py-0 @max-[520px]:p-0"
                : "p-0"
            }`}
          >
            <AssistantThread model={model} onRequestCustomReply={handleRequestCustomReply} />

            <AssistantComposer
              model={model}
              ticketImplementationSelected={ticketImplementationSelected()}
              replyTarget={replyTarget()}
              onClearReplyTarget={() => setReplyTarget(undefined)}
            />
          </div>
        }
      >
        {(space) => (
          <div
            class={`chat-reading-frame flex flex-1 flex-col min-w-0 min-h-0 ${
              !props.split ? "w-full max-w-[48rem] mx-auto px-2 py-0 @max-[520px]:p-0" : "p-0"
            }`}
          >
            <PersonalCodingPanel
              projectID={model.selectedProjectID()}
              workspaceID={model.personalWorkspaceID()}
              space={space()}
              focus={model.activeStudioFocus?.()}
              onClearFocus={() => model.clearStudioFocus?.()}
              queuedAutoPrompt={model.studioQueuedPrompt?.()}
              onConsumeAutoPrompt={() => model.consumeStudioQueuedPrompt?.()}
              pendingSessionAction={pendingSessionAction()}
              onConsumeSessionAction={() => setPendingSessionAction(undefined)}
              composerRequest={model.composerRequest()}
              onConsumeComposerRequest={model.consumeComposerRequest}
              onHeaderControls={setCodingControls}
              onOpenTicket={(ticketID) => model.selectTicket(ticketID)}
            />
          </div>
        )}
      </Show>
    </section>
  );
}
