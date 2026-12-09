import { For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/ticket-content";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../ui/icon";
import { bindSurfaceLayer } from "../ui/popover";
import type { AssistantPanelModel } from "./kabiro-view-models";
import { buildStatusSummary, inboxKindTag } from "./orchestrator-broadcast-cards";

export interface RunningBuildThread {
  readonly change: Change;
  readonly ticket: Ticket | undefined;
}

const THREAD_ROW_CLASS =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 border border-transparent rounded-popover-item bg-transparent text-ink text-left cursor-pointer transition-[background-color] duration-[var(--duration-fast)] ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[active=true]:bg-river-soft data-[active=true]:border-line-accent";

const THREAD_META_CLASS =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong>span:last-child]:overflow-hidden [&>strong>span:last-child]:text-ellipsis [&>strong>span:last-child]:whitespace-nowrap [&>small]:text-xs [&>small]:text-ink-faint [&>small]:overflow-hidden [&>small]:text-ellipsis [&>small]:whitespace-nowrap [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

const THREAD_REF_CLASS =
  "chat-thread-ref flex-none font-mono text-[11px] font-semibold leading-none text-river-deep";

export function bindThreadSwitcherLayer(options: {
  getPanel: () => HTMLDivElement | undefined;
  getFilter: () => HTMLInputElement | undefined;
  shouldFocusFilter: () => boolean;
  onClose: () => void;
}): () => void {
  let disposeLayer: (() => void) | undefined;
  queueMicrotask(() => {
    const panel = options.getPanel();
    if (!panel?.isConnected) return;
    const trigger =
      panel.parentElement?.querySelector<HTMLButtonElement>(".chat-header-switcher-trigger") ??
      undefined;
    disposeLayer = bindSurfaceLayer(panel, {
      opener: trigger,
      contains: (target) =>
        target instanceof Element && Boolean(target.closest(".chat-header-switcher-anchor")),
      onDismiss: options.onClose,
      closeOnFocusOut: false,
      autoFocus: false,
    });
    const filter = options.getFilter();
    if (options.shouldFocusFilter() && filter?.isConnected) {
      filter.focus({ preventScroll: true });
    } else {
      panel.querySelector<HTMLButtonElement>(".chat-thread-row")?.focus({ preventScroll: true });
    }
  });
  const onKeyDown = (event: KeyboardEvent) => {
    const panel = options.getPanel();
    if (!panel) return;
    const rows = [...panel.querySelectorAll<HTMLButtonElement>(".chat-thread-row")];
    if (rows.length === 0) return;
    const filter = options.getFilter();
    const active = document.activeElement;
    if (active === filter) {
      if (event.key === "Enter" && rows.length > 0) {
        event.preventDefault();
        rows[0]?.click();
      }
      return;
    }
    const index = rows.indexOf(active as HTMLButtonElement);
    if (index === 0 && event.key === "ArrowUp" && filter?.isConnected) {
      event.preventDefault();
      filter.focus({ preventScroll: true });
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    disposeLayer?.();
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

function ThreadRowButton(props: {
  dotClass: string;
  rowClass?: string;
  active: boolean;
  refCode?: string | undefined;
  title: string;
  subtitle?: string | undefined;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class={props.rowClass ? `${THREAD_ROW_CLASS} ${props.rowClass}` : THREAD_ROW_CLASS}
      data-active={props.active ? "true" : "false"}
      onClick={props.onClick}
    >
      <span
        class={`chat-thread-dot flex-none size-[7px] rounded-full ${props.dotClass}`}
        aria-hidden="true"
      />
      <span class={THREAD_META_CLASS}>
        <strong>
          <Show when={props.refCode}>{(ref) => <span class={THREAD_REF_CLASS}>{ref()}</span>}</Show>
          <span>{props.title}</span>
        </strong>
        <Show when={props.subtitle}>{(sub) => <small>{sub()}</small>}</Show>
      </span>
    </button>
  );
}

function SpaceRowButton(props: {
  icon: IconName;
  iconClass: string;
  rowClass?: string;
  active: boolean;
  title: string;
  subtitle: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class={props.rowClass ? `${THREAD_ROW_CLASS} ${props.rowClass}` : THREAD_ROW_CLASS}
      data-active={props.active ? "true" : "false"}
      onClick={props.onClick}
    >
      <span
        class={`chat-thread-icon inline-grid place-items-center flex-none ${props.iconClass} [&_svg]:size-[14px]`}
        aria-hidden="true"
      >
        <Icon name={props.icon} />
      </span>
      <span class={THREAD_META_CLASS}>
        <strong>{props.title}</strong>
        <small>{props.subtitle}</small>
      </span>
      <Show when={props.active}>
        <span
          class="chat-thread-check ms-auto text-river-deep [&_svg]:size-[14px]"
          aria-hidden="true"
        >
          <Icon name="check" />
        </span>
      </Show>
    </button>
  );
}

export function OrchestratorThreadSections(props: {
  model: AssistantPanelModel;
  normalizedFilter: string;
  readyToReview: readonly InboxItem[];
  needsYou: readonly InboxItem[];
  runningBuilds: readonly RunningBuildThread[];
  ticketThreads: readonly Ticket[];
  onClose: () => void;
}) {
  return (
    <>
      <Show when={!props.normalizedFilter || "orchestrator".includes(props.normalizedFilter)}>
        <SpaceRowButton
          icon="agent"
          iconClass="text-river-deep"
          rowClass="is-main"
          active={!props.model.assistantTicketID() && props.model.assistantSpace() === "project"}
          title={t("desktop.orchestrator")}
          subtitle={props.model.selectedProject()?.name ?? t("desktop.projectAssistant")}
          onClick={() => {
            props.model.switchAssistantSpace("project");
            props.onClose();
          }}
        />
      </Show>

      <Show
        when={
          props.model.canDevelopProject() &&
          (!props.normalizedFilter ||
            "system".includes(props.normalizedFilter) ||
            "topology".includes(props.normalizedFilter) ||
            "agents".includes(props.normalizedFilter))
        }
      >
        <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
          <div class="chat-thread-group-label py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-ink-faint">
            {t("desktop.groupStudioThreads")}
          </div>
          <Show
            when={
              !props.normalizedFilter ||
              "system".includes(props.normalizedFilter) ||
              "topology".includes(props.normalizedFilter)
            }
          >
            <SpaceRowButton
              icon="system"
              iconClass="text-ink-muted"
              active={!props.model.assistantTicketID() && props.model.assistantSpace() === "system"}
              title={t("desktop.system")}
              subtitle={t("desktop.systemTitle")}
              onClick={() => {
                props.model.switchAssistantSpace("system");
                props.onClose();
              }}
            />
          </Show>

          <Show when={!props.normalizedFilter || "agents".includes(props.normalizedFilter)}>
            <SpaceRowButton
              icon="agents"
              iconClass="text-ink-muted"
              active={!props.model.assistantTicketID() && props.model.assistantSpace() === "agents"}
              title={t("desktop.agents")}
              subtitle={t("desktop.agentsSpaceSubtitle")}
              onClick={() => {
                props.model.switchAssistantSpace("agents");
                props.onClose();
              }}
            />
          </Show>
        </div>
      </Show>

      <Show when={props.readyToReview.length > 0}>
        <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
          <div class="chat-thread-group-label is-ready py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-success">
            {t("desktop.groupReadyToReview", { count: props.readyToReview.length })}
          </div>
          <For each={props.readyToReview} keyed={(item) => item.id}>
            {(item) => (
              <div class="chat-thread-item-wrap flex items-center gap-1">
                <ThreadRowButton
                  rowClass="is-ready"
                  dotClass="is-ready bg-success"
                  active={Boolean(
                    item().ticketId && props.model.assistantTicketID() === item().ticketId,
                  )}
                  refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                  title={item().ticketTitle || item().title}
                  subtitle={t("desktop.readyToReview")}
                  onClick={() => {
                    props.onClose();
                    void props.model.openInboxItem(item(), false);
                  }}
                />
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={props.needsYou.length > 0}>
        <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
          <div class="chat-thread-group-label is-attention py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-warning">
            {t("desktop.groupNeedsYou", { count: props.needsYou.length })}
          </div>
          <For each={props.needsYou} keyed={(item) => item.id}>
            {(item) => {
              const title = () => item().ticketTitle || item().title;
              return (
                <div class="chat-thread-item-wrap flex items-center gap-1">
                  <ThreadRowButton
                    rowClass="is-attention"
                    dotClass="is-amber bg-warning"
                    active={Boolean(
                      item().ticketId && props.model.assistantTicketID() === item().ticketId,
                    )}
                    refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                    title={title()}
                    subtitle={inboxKindTag(item())}
                    onClick={() => {
                      props.onClose();
                      if (
                        item().ticketId &&
                        (item().target === "conversation" || item().target === "coding")
                      ) {
                        props.model.openTicketThread(item().ticketId ?? "");
                        return;
                      }
                      void props.model.openInboxItem(item(), false);
                    }}
                  />
                  <Show when={!item().needsAction}>
                    <button
                      type="button"
                      class="chat-thread-archive inline-grid place-items-center flex-none size-[26px] min-w-[26px] min-h-[26px] pointer-coarse:size-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 p-0 border border-transparent rounded-xs bg-transparent text-ink-faint cursor-pointer hover:border-line-subtle hover:bg-glass-subtle hover:text-success [&_svg]:size-[13px]"
                      aria-label={t("desktop.archiveItemAria", { title: title() })}
                      title={t("common.dismiss")}
                      onClick={(event) => {
                        event.stopPropagation();
                        void props.model.archiveInboxItem(item());
                      }}
                    >
                      <Icon name="check" />
                    </button>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </Show>

      <Show when={props.runningBuilds.length > 0}>
        <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
          <div class="chat-thread-group-label py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-ink-faint">
            {t("desktop.groupWorking", { count: props.runningBuilds.length })}
          </div>
          <For each={props.runningBuilds} keyed={(entry) => entry.change.id}>
            {(entry) => (
              <ThreadRowButton
                dotClass="is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                active={props.model.assistantTicketID() === entry().change.ticketId}
                refCode={ticketReference(entry().change.ticketId)}
                title={entry().ticket?.title ?? t("desktop.activeBuild")}
                subtitle={buildStatusSummary(entry().change)}
                onClick={() => {
                  props.model.openTicketThread(entry().change.ticketId);
                  props.onClose();
                }}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={props.ticketThreads.length > 0}>
        <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
          <div class="chat-thread-group-label py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-ink-faint">
            {t("desktop.ticketThreads")}
          </div>
          <For each={props.ticketThreads} keyed={(ticket) => ticket.id}>
            {(ticket) => (
              <ThreadRowButton
                dotClass="bg-ink-faint"
                active={props.model.assistantTicketID() === ticket().id}
                refCode={ticketReference(ticket().id)}
                title={ticket().title}
                onClick={() => {
                  props.model.openTicketThread(ticket().id);
                  props.onClose();
                }}
              />
            )}
          </For>
        </div>
      </Show>
    </>
  );
}
