import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { ticketBoardStatus } from "#domain/interface";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Ticket } from "../../coding/change/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../ui/trigger-menu";
import { writeDockDragPayload } from "./top-dock";

const STAGE_DOT_CLASS =
  "orchestrator-stage-dot size-[7px] flex-none rounded-full bg-moss data-[stage=review]:bg-warning data-[stage=review]:shadow-[0_0_0_3px_var(--color-warning-soft)] data-[stage=building]:bg-river-deep data-[stage=building]:shadow-[var(--shadow-accent-ring)] data-[stage=spec]:bg-river data-[stage=ideas]:bg-moss data-[stage=done]:bg-success data-[stage=done]:shadow-[var(--shadow-success-ring)] data-[stage=cancelled]:bg-ink-faint";

type OrchestratorTicketStage = "review" | "building" | "spec" | "ideas" | "done" | "cancelled";

export interface OrchestratorTicketStageInfo {
  readonly stage: OrchestratorTicketStage;
  readonly label: string;
  readonly status: string;
}

const TICKET_REF_PATTERN = /\bTCK-([A-Z0-9]{4,10})\b/gi;

function resolveOrchestratorTicketStage(
  ticket: Ticket,
  reviewTicketID?: string,
): OrchestratorTicketStageInfo {
  if (ticket.state === "done") {
    return {
      stage: "done",
      label: t("desktop.statusDelivered"),
      status: t("desktop.statusDelivered"),
    };
  }
  if (ticket.state === "cancelled") {
    return {
      stage: "cancelled",
      label: t("desktop.stageCancelled"),
      status: t("desktop.stageCancelled"),
    };
  }
  if (reviewTicketID && ticket.id === reviewTicketID) {
    return {
      stage: "review",
      label: t("desktop.stageReview"),
      status: t("desktop.statusReadyForReview"),
    };
  }
  if (ticket.state === "in-progress") {
    return {
      stage: "building",
      label: t("desktop.stageBuilding"),
      status: t("desktop.stageBuilding"),
    };
  }
  if (ticket.state === "ready") {
    return {
      stage: "spec",
      label: t("desktop.stageSpec"),
      status: t("desktop.stageReadyForBuild"),
    };
  }
  return {
    stage: "ideas",
    label: t("desktop.stageIdeas"),
    status: ticketBoardStatus({ ticketState: ticket.state }),
  };
}

export function extractReferencedTickets(
  entry: ConversationView["entries"][number],
  tickets: readonly Ticket[],
  excludeTicketID?: string,
): Ticket[] {
  if (entry.actor === "user" || tickets.length === 0) return [];
  const byID = new Map<string, Ticket>();
  const byRef = new Map<string, Ticket>();
  const normalizedTickets: Array<{ normalizedID: string; ticket: Ticket }> = [];

  for (const ticket of tickets) {
    if (ticket.trashedAt) continue;
    byID.set(ticket.id, ticket);
    byRef.set(ticketReference(ticket.id).toUpperCase(), ticket);
    normalizedTickets.push({
      normalizedID: ticket.id.replaceAll("-", "").toUpperCase(),
      ticket,
    });
  }

  const found: Ticket[] = [];
  const seen = new Set<string>();
  const push = (ticket: Ticket | undefined) => {
    if (!ticket || seen.has(ticket.id)) return;
    if (excludeTicketID && ticket.id === excludeTicketID) return;
    seen.add(ticket.id);
    found.push(ticket);
  };

  for (const citation of entry.citations) {
    if (citation.source === "ticket") {
      push(byID.get(citation.id));
    }
  }

  for (const match of entry.body.matchAll(TICKET_REF_PATTERN)) {
    const full = match[0].toUpperCase();
    const exact = byRef.get(full);
    if (exact) {
      push(exact);
      continue;
    }
    const code = match[1]?.toUpperCase();
    if (!code) continue;
    const prefixMatches = normalizedTickets.filter((item) => item.normalizedID.startsWith(code));
    if (prefixMatches.length === 1) {
      push(prefixMatches[0]?.ticket);
    }
  }

  return found;
}

function formatTicketMention(ticket: Ticket): string {
  return `\`${ticketReference(ticket.id)}\` (${ticket.title})`;
}

export function insertTicketIntoComposer(textarea: HTMLTextAreaElement, ticket: Ticket): void {
  if (textarea.disabled) return;
  const focused = document.activeElement === textarea;
  const start = focused ? textarea.selectionStart : textarea.value.length;
  const end = focused ? textarea.selectionEnd : textarea.value.length;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `${needsLeadingSpace ? " " : ""}${formatTicketMention(ticket)}${needsTrailingSpace ? " " : ""}`;
  textarea.value = before + inserted + after;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
  const cursor = start + inserted.length;
  textarea.setSelectionRange(cursor, cursor);
}

function OrchestratorTicketCard(props: {
  ticket: Ticket;
  reviewTicketID?: string | undefined;
  selected?: boolean | undefined;
  compact?: boolean | undefined;
  onOpen: (ticketID: string, splitHint?: boolean) => void;
  onOpenThread?: ((ticketID: string) => void) | undefined;
  onAsk?: ((ticket: Ticket) => void) | undefined;
}) {
  const stageInfo = () => resolveOrchestratorTicketStage(props.ticket, props.reviewTicketID);
  const refCode = () => ticketReference(props.ticket.id);

  return (
    <button
      type="button"
      class={`orchestrator-ticket-card orchestrator-ticket-chip relative inline-flex items-center gap-1.5 max-w-full min-w-0 py-1.5 px-2.5 border rounded-pill text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover focus-visible:border-line-accent focus-visible:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 motion-reduce:hover:translate-none ${
        props.selected
          ? "is-selected border-line-accent bg-chrome-hover"
          : "border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_84%,transparent)]"
      }${props.compact ? " is-compact" : ""}`}
      data-stage={stageInfo().stage}
      draggable="true"
      title={t("desktop.ticketCardTitleTip", { ref: refCode(), title: props.ticket.title })}
      onDragStart={(event) =>
        writeDockDragPayload(event, { kind: "ticket", ticketID: props.ticket.id })
      }
      onClick={(event) => props.onOpen(props.ticket.id, event.altKey)}
    >
      <span class={STAGE_DOT_CLASS} data-stage={stageInfo().stage} aria-hidden="true" />
      <span class="orchestrator-ticket-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-[1.2] tracking-[0.01em]">
        {refCode()}
      </span>
      <span class="orchestrator-ticket-title flex-auto min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-ink font-sans text-xs font-medium leading-[1.3]">
        {props.ticket.title}
      </span>
      <span class="orchestrator-ticket-stage flex-none text-ink-faint font-sans text-[10.5px] font-medium leading-[1.2]">
        {stageInfo().label}
      </span>
      <span
        class="orchestrator-ticket-arrow flex-none text-ink-faint text-[11px] leading-none"
        aria-hidden="true"
      >
        ↗
      </span>
    </button>
  );
}

export function OrchestratorTicketCardRow(props: {
  tickets: readonly Ticket[];
  reviewTicketID?: string | undefined;
  selectedTicketID?: string | undefined;
  onOpen: (ticketID: string, splitHint?: boolean) => void;
  onOpenThread?: ((ticketID: string) => void) | undefined;
}) {
  return (
    <Show when={props.tickets.length > 0}>
      <section
        class="orchestrator-ticket-row flex flex-col items-start gap-1 w-full max-w-[84%] self-start my-0.5"
        aria-label={t("desktop.referencedTicketsAria")}
      >
        <For each={props.tickets} keyed={(ticket) => ticket.id}>
          {(ticket) => (
            <OrchestratorTicketCard
              ticket={ticket()}
              reviewTicketID={props.reviewTicketID}
              selected={props.selectedTicketID === ticket().id}
              compact
              onOpen={props.onOpen}
              onOpenThread={props.onOpenThread}
            />
          )}
        </For>
      </section>
    </Show>
  );
}

const STAGE_RANK: Record<OrchestratorTicketStage, number> = {
  review: 0,
  building: 1,
  spec: 2,
  ideas: 3,
  done: 4,
  cancelled: 5,
};

export function ChatObjectPicker(props: {
  tickets: readonly Ticket[];
  reviewTicketID?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const [adapter, setAdapter] = createSignal<ReturnType<typeof textFieldAdapter>>();
  const [query, setQuery] = createSignal("");
  let disposed = false;

  onCleanup(() => {
    disposed = true;
  });

  const matches = createMemo(() => {
    const normalizedQuery = query().trim().toLocaleLowerCase();
    const candidates = props.tickets.filter((ticket) => !ticket.trashedAt);
    const scored: Array<{ ticket: Ticket; score: number }> = [];

    for (const ticket of candidates) {
      const refCode = ticketReference(ticket.id).toLocaleLowerCase();
      const title = ticket.title.toLocaleLowerCase();
      const stageInfo = resolveOrchestratorTicketStage(ticket, props.reviewTicketID);
      const stageLabel = stageInfo.label.toLocaleLowerCase();

      if (!normalizedQuery) {
        scored.push({ ticket, score: STAGE_RANK[stageInfo.stage] });
        continue;
      }

      if (refCode.startsWith(normalizedQuery) || refCode.slice(4).startsWith(normalizedQuery)) {
        scored.push({ ticket, score: -20 + STAGE_RANK[stageInfo.stage] });
      } else if (title.startsWith(normalizedQuery)) {
        scored.push({ ticket, score: -10 + STAGE_RANK[stageInfo.stage] });
      } else if (
        refCode.includes(normalizedQuery) ||
        title.includes(normalizedQuery) ||
        stageLabel.includes(normalizedQuery)
      ) {
        scored.push({ ticket, score: STAGE_RANK[stageInfo.stage] });
      }
    }

    scored.sort((left, right) => left.score - right.score);
    return scored.slice(0, 12).map((entry) => entry.ticket);
  });

  return (
    <span
      class="chat-object-invoker contents"
      ref={(element) =>
        queueMicrotask(() => {
          if (disposed) return;
          const field = element.closest("form")?.querySelector("textarea");
          if (field) setAdapter(textFieldAdapter(field));
        })
      }
    >
      <Show when={adapter()}>
        {(editor) => (
          <TriggerMenu
            editor={editor()}
            triggers={
              props.disabled
                ? []
                : [
                    {
                      char: "#",
                      type: "ticket",
                      insert: (item) => `${item.value} `,
                    },
                  ]
            }
            onQueryChange={setQuery}
          >
            <TriggerMenuContent
              class="chat-object-picker w-[min(23.75rem,calc(100vw-16px))] font-sans text-sm leading-[var(--leading-label)]"
              side="top"
              align="start"
              aria-label={t("desktop.mentionTicketAria")}
            >
              <div class="chat-object-picker-head flex items-center justify-between pt-1 px-2 pb-1.5 border-b border-line-subtle text-ink-faint font-mono text-[10.5px] font-medium leading-[1.2] tracking-[0.06em] uppercase">
                <span>{t("common.tickets")}</span>
                <span class="chat-object-picker-hint tracking-normal normal-case">↑↓ · ↵</span>
              </div>
              <TriggerMenuEmpty class="chat-object-picker-empty m-0 py-2.5 px-2 text-ink-muted text-xs">
                {props.tickets.length
                  ? t("desktop.noTicketsMatching", { query: query() })
                  : t("desktop.noTicketsInProject")}
              </TriggerMenuEmpty>
              <TriggerMenuList class="chat-object-picker-list grid gap-0.5 mt-1">
                <For each={matches()} keyed={(ticket) => ticket.id}>
                  {(ticket) => {
                    const stageInfo = () =>
                      resolveOrchestratorTicketStage(ticket(), props.reviewTicketID);
                    const refCode = () => ticketReference(ticket().id);
                    return (
                      <TriggerMenuItem
                        value={refCode()}
                        label={`${refCode()} ${ticket().title}`}
                        class="chat-object-option grid! grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-1.5 min-h-9 max-[760px]:min-h-11 pointer-coarse:min-h-11 py-1.5 px-2"
                      >
                        <span
                          class={STAGE_DOT_CLASS}
                          data-stage={stageInfo().stage}
                          aria-hidden="true"
                        />
                        <span class="orchestrator-ticket-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-[1.2] tracking-[0.01em]">
                          {refCode()}
                        </span>
                        <span class="chat-object-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium">
                          {ticket().title}
                        </span>
                        <span class="chat-object-option-stage text-ink-faint text-[11px] whitespace-nowrap">
                          {stageInfo().label}
                        </span>
                      </TriggerMenuItem>
                    );
                  }}
                </For>
              </TriggerMenuList>
            </TriggerMenuContent>
          </TriggerMenu>
        )}
      </Show>
    </span>
  );
}
