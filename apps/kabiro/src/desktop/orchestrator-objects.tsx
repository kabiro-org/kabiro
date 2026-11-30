import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { ticketBoardStatus } from "#interface-domain/ticket-board";
import type { Ticket } from "../change/contracts";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import type { InboxItem } from "../inbox/contracts";
import type { ConversationView } from "../project-agent/contracts";
import { ticketReference } from "../projects/ticket-content";
import type { AssistantPanelModel } from "./assistant-panel-model";
import { writeDockDragPayload } from "./top-dock";

const STAGE_DOT_CLASS =
  "orchestrator-stage-dot size-[7px] flex-none rounded-full bg-moss data-[stage=review]:bg-warning data-[stage=review]:shadow-[0_0_0_3px_var(--color-warning-soft)] data-[stage=building]:bg-river-deep data-[stage=building]:shadow-[var(--shadow-accent-ring)] data-[stage=spec]:bg-river data-[stage=ideas]:bg-moss data-[stage=done]:bg-success data-[stage=done]:shadow-[var(--shadow-success-ring)] data-[stage=cancelled]:bg-ink-faint";

export type OrchestratorTicketStage =
  | "review"
  | "building"
  | "spec"
  | "ideas"
  | "done"
  | "cancelled";

export interface OrchestratorTicketStageInfo {
  readonly stage: OrchestratorTicketStage;
  readonly label: string;
  readonly status: string;
}

export interface OrchestratorPulseGroup {
  readonly stage: "review" | "building" | "spec" | "ideas";
  readonly label: string;
  readonly count: number;
  readonly tickets: readonly Ticket[];
}

export interface ProjectPulseSummary {
  readonly groups: readonly OrchestratorPulseGroup[];
  readonly activeCount: number;
  readonly totalCount: number;
  readonly doneCount: number;
  readonly pulseLine: string;
  readonly spotlightTickets: readonly Ticket[];
  readonly reviewTicketID: string | undefined;
}

const TICKET_REF_PATTERN = /\bTCK-([A-Z0-9]{4,10})\b/gi;
const MENTION_TRIGGER_PATTERN = /(?:^|[\s([{"'])@([^\s@]{0,40})$/;

export interface ContextualStarter {
  readonly label: string;
  readonly prompt: string;
}

/**
 * Generates dynamic, project-state-aware starter prompts rather than generic static chips.
 */
export function buildContextualStarters(
  pulse: ProjectPulseSummary,
  projectName?: string,
): ContextualStarter[] {
  const starters: ContextualStarter[] = [];
  const reviewGroup = pulse.groups.find((group) => group.stage === "review");
  const buildingGroup = pulse.groups.find((group) => group.stage === "building");
  const specGroup = pulse.groups.find((group) => group.stage === "spec");
  const ideasGroup = pulse.groups.find((group) => group.stage === "ideas");

  if (reviewGroup?.tickets[0]) {
    const ticket = reviewGroup.tickets[0];
    const ref = ticketReference(ticket.id);
    starters.push({
      label: t("desktop.starterReviewLabel", { ref }),
      prompt: t("desktop.starterReviewPrompt", { ref, title: ticket.title }),
    });
  }
  if (buildingGroup && buildingGroup.count > 0) {
    starters.push({
      label: formatPlural(buildingGroup.count, {
        one: "desktop.starterCheckBuildsOne",
        other: "desktop.starterCheckBuildsOther",
      }),
      prompt: t("desktop.starterCheckBuildsPrompt"),
    });
  }
  if (specGroup?.tickets[0]) {
    const ticket = specGroup.tickets[0];
    const ref = ticketReference(ticket.id);
    starters.push({
      label: t("desktop.starterRefineSpecLabel", { ref }),
      prompt: t("desktop.starterRefineSpecPrompt", { ref, title: ticket.title }),
    });
  }
  if (ideasGroup && ideasGroup.count > 0) {
    starters.push({
      label: formatPlural(ideasGroup.count, {
        one: "desktop.starterPrioritizeIdeasOne",
        other: "desktop.starterPrioritizeIdeasOther",
      }),
      prompt: t("desktop.starterPrioritizeIdeasPrompt"),
    });
  }
  if (pulse.activeCount === 0 && pulse.doneCount > 0) {
    starters.push(
      {
        label: t("desktop.starterPlanNextLabel"),
        prompt: t("desktop.starterPlanNextPrompt", {
          project: projectName ?? t("desktop.thisProject"),
        }),
      },
      {
        label: t("desktop.starterSummarizeDeliveriesLabel"),
        prompt: t("desktop.starterSummarizeDeliveriesPrompt"),
      },
    );
  }
  if (starters.length < 4) {
    for (const fallback of [
      {
        label: t("desktop.starterNewFeatureLabel"),
        prompt: t("desktop.starterNewFeaturePrompt"),
      },
      {
        label: t("desktop.starterFixBugLabel"),
        prompt: t("desktop.starterFixBugPrompt"),
      },
      {
        label: t("desktop.starterExplainLabel"),
        prompt: t("desktop.starterExplainPrompt"),
      },
    ]) {
      if (starters.length >= 4) break;
      if (!starters.some((item) => item.label === fallback.label)) {
        starters.push(fallback);
      }
    }
  }
  return starters.slice(0, 4);
}

export function resolveOrchestratorTicketStage(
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

export function formatTicketMention(ticket: Ticket): string {
  return `\`${ticketReference(ticket.id)}\` (${ticket.title})`;
}

export function ticketMentionQuery(text: string, start: number, end = start): string | null {
  if (start !== end) return null;
  const match = MENTION_TRIGGER_PATTERN.exec(text.slice(0, start));
  return match ? (match[1] ?? "") : null;
}

export function insertTicketMention(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  ticket: Ticket,
): { text: string; cursor: number } {
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));
  const before = text.slice(0, start);
  const match = MENTION_TRIGGER_PATTERN.exec(before);
  let replaceFrom = start;
  if (match) {
    const tokenLength = (match[1]?.length ?? 0) + 1;
    replaceFrom = Math.max(0, start - tokenLength);
  }
  const mention = formatTicketMention(ticket);
  const after = text.slice(end);
  const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `${mention}${needsTrailingSpace ? " " : ""}`;
  return {
    text: text.slice(0, replaceFrom) + inserted + after,
    cursor: replaceFrom + inserted.length,
  };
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

export function prefillOrchestratorComposer(panel: HTMLElement | undefined, text: string): void {
  const textarea = panel?.querySelector<HTMLTextAreaElement>("form.agent-composer textarea");
  if (!textarea || textarea.disabled) return;
  textarea.value = text;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(text.length, text.length);
}

export function summarizeProjectPulse(
  tickets: readonly Ticket[],
  nextInboxItem?: InboxItem,
): ProjectPulseSummary {
  const visible = tickets.filter((ticket) => !ticket.trashedAt && !ticket.convertedToEpicId);
  const reviewTicketID =
    nextInboxItem && nextInboxItem.target === "review" && nextInboxItem.ticketId
      ? nextInboxItem.ticketId
      : undefined;

  const review: Ticket[] = [];
  const building: Ticket[] = [];
  const spec: Ticket[] = [];
  const ideas: Ticket[] = [];
  let doneCount = 0;

  for (const ticket of visible) {
    if (ticket.state === "done") {
      doneCount += 1;
      continue;
    }
    if (ticket.state === "cancelled") continue;
    const { stage } = resolveOrchestratorTicketStage(ticket, reviewTicketID);
    if (stage === "review") review.push(ticket);
    else if (stage === "building") building.push(ticket);
    else if (stage === "spec") spec.push(ticket);
    else ideas.push(ticket);
  }

  const allGroups: OrchestratorPulseGroup[] = [
    { stage: "review", label: t("desktop.stageReview"), count: review.length, tickets: review },
    {
      stage: "building",
      label: t("desktop.stageBuilding"),
      count: building.length,
      tickets: building,
    },
    { stage: "spec", label: t("desktop.stageSpec"), count: spec.length, tickets: spec },
    { stage: "ideas", label: t("desktop.stageIdeas"), count: ideas.length, tickets: ideas },
  ];
  const groups = allGroups.filter((group) => group.count > 0);
  const activeCount = review.length + building.length + spec.length + ideas.length;

  const countFragments: string[] = [];
  if (review.length > 0) countFragments.push(t("desktop.pulseInReview", { count: review.length }));
  if (building.length > 0)
    countFragments.push(t("desktop.pulseBuilding", { count: building.length }));
  if (spec.length > 0) countFragments.push(t("desktop.pulseInSpec", { count: spec.length }));
  if (ideas.length > 0) {
    countFragments.push(
      formatPlural(ideas.length, {
        one: "desktop.pulseIdeasOne",
        other: "desktop.pulseIdeasOther",
      }),
    );
  }

  const pulseLine =
    countFragments.length > 0
      ? countFragments.join(" · ")
      : doneCount > 0
        ? formatPlural(doneCount, {
            one: "desktop.pulseDeliveredOne",
            other: "desktop.pulseDeliveredOther",
          })
        : t("desktop.emptyProjectChat");

  const spotlightTickets = [...review, ...building, ...spec, ...ideas].slice(0, 3);

  return {
    groups,
    activeCount,
    totalCount: visible.length,
    doneCount,
    pulseLine,
    spotlightTickets,
    reviewTicketID,
  };
}

export function OrchestratorTicketCard(props: {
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

export function OrchestratorPulseWelcome(props: { model: AssistantPanelModel }) {
  const pulse = createMemo(() =>
    summarizeProjectPulse(props.model.ticketList(), props.model.nextInboxItem?.()),
  );
  const starters = createMemo(() =>
    buildContextualStarters(pulse(), props.model.selectedProject()?.name),
  );
  const allCaughtUp = createMemo(
    () =>
      pulse().activeCount === 0 &&
      pulse().doneCount > 0 &&
      props.model.needsYouItems().length === 0,
  );

  return (
    <div class="orchestrator-welcome flex-1 flex flex-col items-center justify-center gap-5 w-full pt-5 px-2 pb-4 text-center @max-[520px]:gap-4 @max-[520px]:pt-4 @max-[520px]:px-1 @max-[520px]:pb-3">
      <div class="orchestrator-welcome-header grid justify-items-center gap-1.5 max-w-[34rem]">
        <span
          class="orchestrator-welcome-emblem inline-grid place-items-center size-10 border border-line-accent rounded-pill text-river-deep bg-accent shadow-card [&_svg]:size-[1.15rem]"
          aria-hidden="true"
        >
          <Icon name="agent" />
        </span>
        <h2 class="orchestrator-welcome-title mt-1 mb-0 mx-0 text-ink font-sans text-xl font-semibold tracking-[-0.02em] leading-[1.2]">
          {props.model.selectedProject()?.name ?? t("desktop.factoryAssistant")}
        </h2>
        <Show when={allCaughtUp()}>
          <span
            class="orchestrator-all-caught-up inline-flex items-center gap-1 py-0.5 px-2 rounded-pill bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-success font-sans text-xs font-semibold leading-[1.3] [&_svg]:size-3"
            role="status"
          >
            <Icon name="check" />
            <span>{t("desktop.allCaughtUp")}</span>
          </span>
        </Show>
        <p class="orchestrator-welcome-pulse m-0 text-ink-muted text-sm leading-[1.45]">
          {pulse().pulseLine}
        </p>
      </div>

      <Show when={pulse().spotlightTickets.length > 0}>
        <section
          class="orchestrator-welcome-active grid gap-2 w-full max-w-[40rem] text-left"
          aria-label={t("desktop.activeTicketsAria")}
        >
          <div class="orchestrator-welcome-section-label py-0 px-0.5 text-ink-faint font-mono text-[10.5px] font-medium leading-[1.2] tracking-[var(--tracking-label)] uppercase">
            {t("desktop.activeWork")}
          </div>
          <div class="orchestrator-welcome-cards grid grid-cols-[repeat(auto-fit,minmax(min(190px,100%),1fr))] gap-2">
            <For each={pulse().spotlightTickets} keyed={(ticket) => ticket.id}>
              {(ticket) => (
                <OrchestratorTicketCard
                  ticket={ticket()}
                  reviewTicketID={pulse().reviewTicketID}
                  selected={props.model.selectedTicketID() === ticket().id}
                  compact
                  onOpen={(ticketID) => props.model.selectTicket(ticketID)}
                  onAsk={(target) =>
                    prefillOrchestratorComposer(
                      props.model.agentPanelElement,
                      t("desktop.aboutTicketPrefill", {
                        ref: ticketReference(target.id),
                        title: target.title,
                      }),
                    )
                  }
                />
              )}
            </For>
          </div>
        </section>
      </Show>

      <fieldset
        class="chat-starter-chips flex flex-wrap justify-center gap-2 max-w-[34rem] m-0 p-0 border-0"
        aria-label={t("desktop.nextWorkPromptsAria")}
      >
        <For each={starters()}>
          {(starter) => (
            <button
              type="button"
              class="chat-starter-chip min-h-[34px] pointer-coarse:min-h-11 py-0 px-3 border border-line-subtle rounded-pill text-ink bg-card shadow-control text-sm font-medium transition-[background-color,border-color,color,transform,box-shadow] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:text-river-deep hover:bg-accent hover:-translate-y-px hover:shadow-control-active motion-reduce:hover:transform-none"
              onClick={() =>
                prefillOrchestratorComposer(props.model.agentPanelElement, starter.prompt)
              }
            >
              {starter.label}
            </button>
          )}
        </For>
      </fieldset>
    </div>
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
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [active, setActive] = createSignal(0);
  const [position, setPosition] = createSignal<Record<string, string>>({});
  let textarea: HTMLTextAreaElement | undefined;
  let popup: HTMLDivElement | undefined;
  let disposed = false;
  let focusFrame = 0;
  const id = `chat-objects-${crypto.randomUUID()}`;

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

  const place = () => {
    const rectangle = textarea?.getBoundingClientRect();
    if (!rectangle) return;
    const width = Math.min(380, Math.max(240, rectangle.width), innerWidth - 16);
    setPosition({
      left: `${Math.max(8, Math.min(rectangle.left, innerWidth - width - 8))}px`,
      bottom: `${Math.max(8, innerHeight - rectangle.top + 8)}px`,
      width: `${width}px`,
      "max-height": `min(18rem, ${Math.max(96, rectangle.top - 16)}px)`,
    });
  };

  createEffect(open, (visible) => {
    if (!visible) return;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  });

  createEffect(
    () => [open(), active(), matches().map((ticket) => ticket.id)] as const,
    ([visible, index, ids]) => {
      if (!textarea) return;
      const ticketID = ids[index];
      if (visible && ticketID) textarea.setAttribute("aria-activedescendant", `${id}-${ticketID}`);
      else if (textarea.getAttribute("aria-activedescendant")?.startsWith(`${id}-`)) {
        textarea.removeAttribute("aria-activedescendant");
      }
    },
  );

  const hide = () => {
    if (popup?.matches(":popover-open")) popup.hidePopover();
  };

  createEffect(
    () => matches().length,
    (count) => {
      if (active() >= count) setActive(0);
    },
  );

  createEffect(
    () => Boolean(props.disabled),
    (disabled) => {
      if (disabled) hide();
    },
  );

  const sync = () => {
    if (!textarea || textarea.disabled || props.disabled) {
      hide();
      return;
    }
    const next = ticketMentionQuery(textarea.value, textarea.selectionStart, textarea.selectionEnd);
    if (next === null) {
      hide();
      return;
    }
    if (next !== query()) {
      setQuery(next);
      setActive(0);
    }
    place();
    if (!popup?.matches(":popover-open")) {
      popup?.showPopover();
    }
  };

  const keyup = (event: KeyboardEvent) => {
    if (
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      sync();
    }
  };

  const choose = (ticket: Ticket) => {
    if (!textarea || textarea.disabled) return;
    const inserted = insertTicketMention(
      textarea.value,
      textarea.selectionStart,
      textarea.selectionEnd,
      ticket,
    );
    textarea.value = inserted.text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    hide();
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(inserted.cursor, inserted.cursor);
  };

  const keydown = (event: KeyboardEvent) => {
    if (!open() || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      hide();
      return;
    }
    const options = matches();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!options.length) return;
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setActive((value) => (value + direction + options.length) % options.length);
      queueMicrotask(() =>
        popup?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }),
      );
    } else if (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey)) {
      if (!options.length) {
        hide();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const selected = options[active()];
      if (selected) choose(selected);
    }
  };

  const blur = () => {
    cancelAnimationFrame(focusFrame);
    focusFrame = requestAnimationFrame(() => {
      if (
        !disposed &&
        document.activeElement !== textarea &&
        !popup?.contains(document.activeElement)
      ) {
        hide();
      }
    });
  };

  onCleanup(() => {
    disposed = true;
    cancelAnimationFrame(focusFrame);
    textarea?.removeEventListener("input", sync);
    textarea?.removeEventListener("click", sync);
    textarea?.removeEventListener("select", sync);
    textarea?.removeEventListener("keyup", keyup);
    textarea?.removeEventListener("blur", blur);
    textarea?.removeEventListener("keydown", keydown, true);
    if (textarea?.getAttribute("aria-activedescendant")?.startsWith(`${id}-`)) {
      textarea.removeAttribute("aria-activedescendant");
    }
  });

  return (
    <span
      class="chat-object-invoker contents"
      ref={(element) =>
        queueMicrotask(() => {
          if (disposed) return;
          textarea = element.closest("form")?.querySelector("textarea") ?? undefined;
          if (!textarea) return;
          textarea.addEventListener("input", sync);
          textarea.addEventListener("click", sync);
          textarea.addEventListener("select", sync);
          textarea.addEventListener("keyup", keyup);
          textarea.addEventListener("blur", blur);
          textarea.addEventListener("keydown", keydown, true);
        })
      }
    >
      <div
        ref={popup}
        id={id}
        class="chat-object-picker glass-menu fixed inset-auto box-border m-0 overflow-y-auto font-sans text-sm leading-[var(--leading-label)] motion-reduce:animate-none"
        role="listbox"
        aria-label={t("desktop.mentionTicketAria")}
        popover="auto"
        style={position()}
        onToggle={(event) => {
          const visible = event.newState === "open";
          setOpen(visible);
          if (visible) setActive(0);
        }}
      >
        <div class="chat-object-picker-head flex items-center justify-between pt-1 px-2 pb-1.5 border-b border-line-subtle text-ink-faint font-mono text-[10.5px] font-medium leading-[1.2] tracking-[0.06em] uppercase">
          <span>{t("common.tickets")}</span>
          <span class="chat-object-picker-hint tracking-normal normal-case">↑↓ · ↵</span>
        </div>
        <Show
          when={matches().length > 0}
          fallback={
            <p class="chat-object-picker-empty m-0 py-2.5 px-2 text-ink-muted text-xs">
              {props.tickets.length
                ? t("desktop.noTicketsMatching", { query: query() })
                : t("desktop.noTicketsInProject")}
            </p>
          }
        >
          <ul
            role="presentation"
            class="chat-object-picker-list grid gap-0.5 mt-1 mb-0 mx-0 p-0 list-none"
          >
            <For each={matches()}>
              {(ticket, index) => {
                const stageInfo = () =>
                  resolveOrchestratorTicketStage(ticket, props.reviewTicketID);
                return (
                  <li role="presentation">
                    <button
                      type="button"
                      role="option"
                      tabindex="-1"
                      id={`${id}-${ticket.id}`}
                      class="chat-object-option grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-1.5 w-full min-h-9 max-[760px]:min-h-11 pointer-coarse:min-h-11 py-1.5 px-2 border-0 rounded-menu-item text-ink bg-transparent text-left font-[inherit] cursor-pointer hover:bg-accent aria-selected:bg-accent focus-visible:bg-accent focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-2"
                      aria-selected={active() === index() ? "true" : "false"}
                      onPointerDown={(event) => event.preventDefault()}
                      onPointerMove={() => setActive(index())}
                      onClick={() => choose(ticket)}
                    >
                      <span
                        class={STAGE_DOT_CLASS}
                        data-stage={stageInfo().stage}
                        aria-hidden="true"
                      />
                      <span class="orchestrator-ticket-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-[1.2] tracking-[0.01em]">
                        {ticketReference(ticket.id)}
                      </span>
                      <span class="chat-object-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium">
                        {ticket.title}
                      </span>
                      <span class="chat-object-option-stage text-ink-faint text-[11px] whitespace-nowrap">
                        {stageInfo().label}
                      </span>
                    </button>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </div>
    </span>
  );
}
