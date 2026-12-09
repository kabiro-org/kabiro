import { Show } from "solid-js";
import type { Change } from "../../coding/change/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/ticket-content";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import type { AssistantPanelModel } from "./kabiro-view-models";

export interface CompletedReceipt {
  readonly id: string;
  readonly ticketID?: string | undefined;
  readonly ref?: string | undefined;
  readonly label: string;
}

function naturalInboxBroadcastCopy(item: InboxItem, title: string): string {
  const ref = item.ticketId ? ` (${ticketReference(item.ticketId)})` : "";
  if (item.target === "review") {
    return t("desktop.broadcastReview", { title, ref });
  }
  if (item.target === "coding") {
    return t("desktop.broadcastCoding", { title, ref });
  }
  if (item.target === "conversation") {
    return t("desktop.broadcastConversation", { title, ref });
  }
  return t("desktop.broadcastDefault", { title, ref });
}

export function inboxKindTag(item: InboxItem): string {
  if (item.target === "review") return t("desktop.statusReadyForReview");
  if (item.target === "coding") return t("desktop.inboxKindBuildNeedsYou");
  if (item.target === "conversation") return t("desktop.statusNeedsYourReply");
  return t("desktop.statusReadyForReview");
}

export function buildStatusSummary(change: Change): string {
  if (change.state === "verifying") return t("desktop.verifyingBranch");
  if (change.state === "delivering") return t("desktop.deliveringChanges");
  if (change.buildTurnState === "queued") return t("desktop.queuedForCodingAgent");
  return t("desktop.codingAgentWorking");
}

export function OrchestratorBroadcastCard(props: { item: InboxItem; model: AssistantPanelModel }) {
  const ticketID = () => props.item.ticketId ?? undefined;
  const title = () => props.item.ticketTitle || props.item.title;
  const isReview = () => props.item.target === "review" || props.item.target === "ticket";
  const ctaLabel = () => (isReview() ? t("desktop.ctaReview") : t("desktop.ctaReply"));
  const openAction = () => {
    const id = ticketID();
    if (id && (props.item.target === "conversation" || props.item.target === "coding")) {
      props.model.openTicketThread(id);
      return;
    }
    void props.model.openInboxItem(props.item, false);
  };
  return (
    <button
      type="button"
      class={`agent-message assistant orchestrator-broadcast-bubble relative min-w-0 shrink-0 grid gap-1 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-2.5 px-3.5 border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none ${
        isReview()
          ? "is-ready border-[color-mix(in_srgb,var(--color-success)_28%,var(--line-subtle))]"
          : "is-attention border-[color-mix(in_srgb,var(--color-warning)_28%,var(--line-subtle))]"
      }`}
      onClick={openAction}
    >
      <span class="orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0">
        <span
          class={`chat-thread-dot flex-none size-[7px] rounded-full ${
            isReview() ? "is-ready bg-success" : "is-amber bg-warning"
          }`}
          aria-hidden="true"
        />
        <Show when={ticketID()}>
          {(id) => (
            <span class="orchestrator-broadcast-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-none">
              {ticketReference(id())}
            </span>
          )}
        </Show>
        <span class="orchestrator-broadcast-state text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
          {inboxKindTag(props.item)}
        </span>
      </span>
      <span class="orchestrator-broadcast-body text-ink font-sans text-sm font-medium leading-[1.42] [overflow-wrap:anywhere]">
        {naturalInboxBroadcastCopy(props.item, title())}
      </span>
      <span class="orchestrator-broadcast-cta text-river-deep font-sans text-xs font-semibold leading-[1.2]">
        {ctaLabel()}
      </span>
    </button>
  );
}

export function OrchestratorReceiptPill(props: {
  receipt: CompletedReceipt;
  onOpenThread: (ticketID: string) => void;
}) {
  return (
    <div
      class="orchestrator-action-receipt flex items-center gap-1.5 py-1 px-2.5 border border-line-subtle rounded-pill bg-glass-subtle text-xs text-ink-muted"
      role="status"
    >
      <span
        class="orchestrator-receipt-check inline-grid place-items-center text-success [&_svg]:size-[13px]"
        aria-hidden="true"
      >
        <Icon name="check" />
      </span>
      <span class="orchestrator-receipt-label flex-auto overflow-hidden text-ellipsis whitespace-nowrap">
        {props.receipt.label}
      </span>
      <Show when={props.receipt.ticketID}>
        {(id) => (
          <button
            type="button"
            class="orchestrator-receipt-link border-0 p-0 min-h-0 bg-transparent text-river-deep font-mono text-[11px] font-semibold leading-none cursor-pointer"
            onClick={() => props.onOpenThread(id())}
          >
            {t("desktop.ctaOpenThread")}
          </button>
        )}
      </Show>
    </div>
  );
}
