import { createEffect, createSignal, Show, untrack } from "solid-js";
import type { WriterView } from "../agent/contracts";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { ChangeWriterStatus } from "../workspace/writer-status";
import { AssistantComposer } from "./assistant-composer";
import { AssistantThread } from "./assistant-thread";
import { activeIDEContext } from "./ide-coding-bridge";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { OrchestratorThreadSwitcher } from "./orchestrator-chrome";
import { PersonalCodingPanel } from "./personal-coding-panel";

export type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";

/**
 * Radical 3-Zone DeepSeek Super-agent Chat Panel:
 * 1. Minimal single-line header (Orchestrator ▾ + conditional Waiting/Running pill, or ← TCK-14)
 * 2. Clean stream (projected 1:1 compact action cards + messages + 1-click interviews)
 * 3. ONE pure bottom composer (zero duplicate inputs, single contextual strip above)
 */
export function AssistantPanel(props: {
  model: AssistantPanelModel;
  surface?: "full" | "ticket" | undefined;
  split?: boolean | undefined;
  onToggleExpand?: (() => void) | undefined;
  onSwap?: (() => void) | undefined;
  onCloseWindow?: () => void;
  onHeaderContextMenu?: (event: MouseEvent) => void;
}) {
  const model = untrack(() => props.model);
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [replyTarget, setReplyTarget] = createSignal<InterviewReplyTarget | undefined>(undefined);
  const [preferOrchestrator, setPreferOrchestrator] = createSignal(false);
  const [writerView, setWriterView] = createSignal<WriterView | undefined>(undefined);
  const showWriterBar = () => {
    const view = writerView();
    if (!view) return false;
    return !view.canWrite || view.requests.length > 0 || view.state === "handoff";
  };

  const personalCodingSpace = (): "ide" | "system" | "agents" => {
    const sp = model.assistantSpace();
    if (sp === "system" || sp === "agents") return sp;
    return "ide";
  };

  const personalCodingWorkspaceID = () => {
    if (threadTicketID() || preferOrchestrator()) return undefined;
    const sp = model.assistantSpace();
    if (sp === "system" || sp === "agents") {
      return model.canDevelopProject() ? model.studioWorkspaceID?.() : undefined;
    }
    const ctx = activeIDEContext();
    return ctx?.kind === "personal" && ctx.workspaceID ? ctx.workspaceID : undefined;
  };

  const threadTicketID = () => model.assistantTicketID();
  const threadTicket = () => {
    const id = threadTicketID();
    if (!id) return undefined;
    if (model.detail()?.ticket.id === id) return model.detail()?.ticket;
    return model.ticketList().find((candidate) => candidate.id === id);
  };
  const threadTicketRef = () => {
    const id = threadTicketID();
    return id ? ticketReference(id) : undefined;
  };
  const ticketImplementationSelected = () =>
    Boolean(threadTicketID() && threadTicketID() === model.threadChange()?.ticketId);

  createEffect(
    () => [model.assistantKey(), model.pendingInterview()] as const,
    ([, pending]) => {
      if (!pending) setReplyTarget(undefined);
    },
  );

  function focusComposer() {
    queueMicrotask(() => {
      const textarea = model.agentPanelElement?.querySelector<HTMLTextAreaElement>(
        'textarea[name="message"]:not(:disabled)',
      );
      textarea?.focus({ preventScroll: true });
    });
  }

  function handleRequestCustomReply(target: InterviewReplyTarget) {
    setReplyTarget(target);
    focusComposer();
  }

  createEffect(
    () => [model.assistantSpace(), activeIDEContext()?.workspaceID, threadTicketID()] as const,
    ([sp]) => {
      if (sp === "system" || sp === "agents") setPreferOrchestrator(false);
    },
  );

  return (
    <section
      class={`agent-panel chat-surface ${threadTicketID() ? "chat-surface-ticket" : "chat-surface-full"} @container relative z-auto inset-auto flex size-full min-w-0 min-h-0 m-0 flex-col p-0 border-0 rounded-none text-ink bg-transparent shadow-none [backdrop-filter:none] transform-none animate-none selection:text-ink selection:bg-accent-strong data-[closing=true]:animate-[panel-out_var(--duration-fast)_var(--ease-exit)_both] data-[closing=true]:pointer-events-none`}
      aria-label={
        threadTicketID()
          ? t("desktop.ticketThreadAria", { ref: threadTicketRef() ?? "" })
          : t("desktop.orchestratorChatAria")
      }
      ref={(element) => {
        model.agentPanelElement = element;
      }}
    >
      {/* Zone 1: Ultra-Minimal Single-Line Header (hidden when PersonalCodingPanel renders its own matching 44px header) */}
      <Show when={!personalCodingWorkspaceID()}>
        <div
          class="desktop-pane-header chat-unified-header relative flex items-center justify-between gap-2 min-h-[44px] py-1.5 px-2.5 border-b border-line-subtle"
          role="toolbar"
          aria-label={t("desktop.chatControlsAria")}
          draggable="false"
          onContextMenu={props.onHeaderContextMenu}
        >
          <div class="chat-header-left chat-header-switcher-anchor inline-flex items-center gap-1.5 min-w-0">
            <Show
              when={threadTicketID()}
              fallback={
                <Show
                  when={personalCodingWorkspaceID()}
                  fallback={
                    <>
                      <Show when={model.assistantSpace() !== "project"}>
                        <button
                          type="button"
                          class="inline-grid place-items-center size-[28px] min-h-[28px] border border-transparent rounded-sm bg-transparent text-ink-muted cursor-pointer hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                          aria-label={t("desktop.backToOrchestrator")}
                          data-tip={t("desktop.backToOrchestrator")}
                          data-tip-speed="quick"
                          onClick={() => {
                            setSwitcherOpen(false);
                            model.switchAssistantSpace("project");
                          }}
                        >
                          <span aria-hidden="true">←</span>
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="chat-header-switcher-trigger inline-flex items-center gap-1.5 h-[30px] min-h-[30px] pointer-coarse:min-h-11 px-2 border border-transparent rounded-sm bg-transparent text-ink font-sans text-sm font-semibold leading-none cursor-pointer transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:border-line-subtle aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-expanded:border-line-subtle"
                        aria-expanded={switcherOpen() ? "true" : "false"}
                        aria-haspopup="dialog"
                        onClick={() => setSwitcherOpen((open) => !open)}
                      >
                        <span
                          class="chat-header-sparkle inline-grid place-items-center text-river-deep [&_svg]:size-[15px]"
                          aria-hidden="true"
                        >
                          <Icon
                            name={
                              model.assistantSpace() === "system"
                                ? "system"
                                : model.assistantSpace() === "agents"
                                  ? "agents"
                                  : "agent"
                            }
                          />
                        </span>
                        <span class="chat-header-title">
                          {model.assistantSpace() === "system"
                            ? t("desktop.system")
                            : model.assistantSpace() === "agents"
                              ? t("desktop.agents")
                              : t("desktop.orchestrator")}
                        </span>
                        <Show when={model.needsYouItems().length > 0}>
                          <span
                            class={`chat-thread-dot flex-none size-[7px] rounded-full ${
                              model.needsYouItems().some((item) => item.target !== "review")
                                ? "is-amber bg-warning"
                                : "is-ready bg-success"
                            }`}
                            aria-hidden="true"
                          />
                        </Show>
                        <span
                          class="chat-header-chevron [&_svg]:size-3 [&_svg]:text-ink-faint"
                          aria-hidden="true"
                        >
                          <Icon name="chevron" />
                        </span>
                      </button>
                      <Show
                        when={
                          activeIDEContext()?.kind === "personal" && activeIDEContext()?.workspaceID
                        }
                      >
                        <button
                          type="button"
                          class="inline-flex items-center gap-1 h-6 px-2 border border-line-subtle rounded-pill bg-glass-subtle text-river-deep text-xs font-medium cursor-pointer hover:border-line-accent"
                          onClick={() => setPreferOrchestrator(false)}
                        >
                          Coding Agent
                        </button>
                      </Show>
                    </>
                  }
                >
                  <button
                    type="button"
                    class="chat-header-back inline-flex items-center gap-1.5 h-[30px] min-h-[30px] pointer-coarse:min-h-11 px-2 border border-transparent rounded-sm bg-transparent text-ink font-sans text-sm font-semibold leading-none cursor-pointer hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]"
                    data-tip={t("desktop.backToOrchestrator")}
                    data-tip-speed="quick"
                    onClick={() => {
                      setSwitcherOpen(false);
                      setPreferOrchestrator(true);
                    }}
                  >
                    <span aria-hidden="true">←</span>
                    <span class="text-xs font-semibold text-ink">Coding Agent</span>
                    <span class="font-mono text-[11px] font-medium text-river-deep">
                      {activeIDEContext()?.label}
                    </span>
                  </button>
                </Show>
              }
            >
              {(id) => (
                <>
                  <button
                    type="button"
                    class="chat-header-back inline-flex items-center gap-1.5 h-[30px] min-h-[30px] pointer-coarse:min-h-11 px-2 border border-transparent rounded-sm bg-transparent text-ink font-sans text-sm font-semibold leading-none cursor-pointer hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]"
                    data-tip={t("desktop.backToOrchestrator")}
                    data-tip-speed="quick"
                    onClick={() => {
                      setSwitcherOpen(false);
                      model.returnToOrchestrator();
                    }}
                  >
                    <span aria-hidden="true">←</span>
                    <Show when={ticketImplementationSelected()}>
                      <span class="text-xs font-semibold text-ink">Coding Agent</span>
                      <span
                        class={`flex-none size-[6px] rounded-full ${
                          model.agentTurnBusy() ? "bg-warning animate-pulse" : "bg-success"
                        }`}
                        aria-hidden="true"
                      />
                    </Show>
                    <span class="chat-header-back-ref font-mono text-xs text-river-deep">
                      {threadTicketRef()}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="chat-header-spec-link inline-flex items-center gap-1 h-6 min-h-6 pointer-coarse:min-h-11 px-2 border border-line-subtle rounded-pill bg-glass-subtle text-ink-muted text-xs font-medium cursor-pointer hover:border-line-accent hover:text-ink"
                    data-tip={threadTicket()?.title ?? t("desktop.openTicketSpec")}
                    data-tip-speed="quick"
                    onClick={() => model.selectTicket(id())}
                  >
                    <span>{t("desktop.specShort")}</span>
                    <span aria-hidden="true">↗</span>
                  </button>
                </>
              )}
            </Show>
          </div>

          <div class="chat-header-right inline-flex items-center gap-1.5 min-w-0">
            <Show when={props.onToggleExpand}>
              {(onToggleExpand) => (
                <button
                  type="button"
                  class="bare-icon window-utility-button"
                  aria-label={props.split ? t("desktop.expandChatAria") : t("desktop.dockChatAria")}
                  data-tip={
                    props.split ? t("desktop.expandToFullWidth") : t("desktop.dockAsSidePanel")
                  }
                  data-tip-speed="quick"
                  onClick={() => onToggleExpand()()}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <Show
                      when={!props.split}
                      fallback={<path d="M15 4h5v5m0-5-6 6M9 20H4v-5m0 5 6-6" />}
                    >
                      <path d="M14 10h5V5m-5 5 6-6M10 14H5v5m5-5-6 6" />
                    </Show>
                  </svg>
                </button>
              )}
            </Show>
            <button
              type="button"
              class="bare-icon window-utility-button"
              aria-label={t("desktop.closeAssistant")}
              data-tip={t("desktop.closeAssistant")}
              data-tip-kbd="⌘J"
              onClick={() => {
                if (props.onCloseWindow) props.onCloseWindow();
                else model.collapseTicketChat();
              }}
            >
              <Icon name="close" />
            </button>
          </div>

          <OrchestratorThreadSwitcher
            model={model}
            open={switcherOpen()}
            onClose={() => setSwitcherOpen(false)}
          />
        </div>
      </Show>

      {/* Writer status bar: visible when ownership is contested, requested, or in handoff */}
      <Show when={model.canDevelopProject() && ticketImplementationSelected()}>
        <div
          class={
            showWriterBar()
              ? "px-3.5 pt-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)]"
              : "sr-only"
          }
          aria-hidden={showWriterBar() ? undefined : "true"}
        >
          <ChangeWriterStatus
            projectID={model.selectedProjectID()}
            changeID={model.threadChange()?.id}
            active={model.agentOpen()}
            onStatus={(changeID, view) => {
              setWriterView(view);
              model.setCodingWriter({ changeID, view });
            }}
          />
        </div>
      </Show>

      {/* Zone 2 & Zone 3: Personal Coding Agent OR Orchestrator/Ticket Stream + Composer */}
      <Show
        when={personalCodingWorkspaceID()}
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
        {(workspaceID) => (
          <PersonalCodingPanel
            projectID={model.selectedProjectID()}
            workspaceID={workspaceID()}
            space={personalCodingSpace()}
            focus={model.activeStudioFocus?.()}
            onClearFocus={() => model.clearStudioFocus?.()}
            queuedAutoPrompt={model.studioQueuedPrompt?.()}
            onConsumeAutoPrompt={() => model.consumeStudioQueuedPrompt?.()}
            onBackToOrchestrator={() => {
              setPreferOrchestrator(true);
              model.switchAssistantSpace("project");
            }}
            onOpenTicket={(ticketID) => model.selectTicket(ticketID)}
            onClose={() => {
              if (props.onCloseWindow) props.onCloseWindow();
              else model.collapseTicketChat();
            }}
            onToggleExpand={props.onToggleExpand}
            split={props.split}
          />
        )}
      </Show>
    </section>
  );
}
