import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { ticketBoardStatus } from "#domain/interface";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Change, Ticket } from "../../coding/change/contracts";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../ui/trigger-menu";
import { isRunningProjectChange } from "./kabiro-view-models";
import { writeDockDragPayload } from "./top-dock";
import { spaceLabelFor } from "./window-header";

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
      label: t("common.published"),
      status: t("common.published"),
    };
  }
  if (ticket.state === "cancelled") {
    return {
      stage: "cancelled",
      label: t("common.cancelled"),
      status: t("common.cancelled"),
    };
  }
  if (reviewTicketID && ticket.id === reviewTicketID) {
    return {
      stage: "review",
      label: t("common.review"),
      status: t("desktop.statusReadyForReview"),
    };
  }
  if (ticket.state === "in-progress") {
    return {
      stage: "building",
      label: t("common.building"),
      status: t("common.building"),
    };
  }
  if (ticket.state === "ready") {
    return {
      stage: "spec",
      label: t("common.specs"),
      status: t("desktop.stageReadyForBuild"),
    };
  }
  return {
    stage: "ideas",
    label: t("common.ideas"),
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
      class={`orchestrator-ticket-card orchestrator-ticket-chip relative inline-flex items-center gap-1.5 max-w-full min-w-0 py-1 px-2 border rounded-pill text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover focus-visible:border-line-accent focus-visible:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 motion-reduce:hover:translate-none ${
        props.selected
          ? "is-selected border-line-accent bg-chrome-hover"
          : "border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_72%,transparent)]"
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
      <span class="orchestrator-ticket-title flex-auto min-w-0 max-w-[180px] overflow-hidden text-ellipsis whitespace-nowrap text-ink font-sans text-xs font-medium leading-[1.3]">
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
        class="orchestrator-ticket-row flex flex-wrap items-center gap-1 w-full max-w-[92%] self-start mt-1"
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
              <div class="chat-object-picker-head flex items-center justify-between pt-1 px-2 pb-1.5 border-b border-line-subtle text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
                <span>{t("common.tickets")}</span>
                <span class="chat-object-picker-hint font-mono text-[10px]">↑↓ · ↵</span>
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

export interface RunningTaskEntry {
  readonly id: string;
  readonly kind: "ticket" | "coding";
  readonly ticketId?: string | undefined;
  readonly codingSpace?: PersonalCodingSpace | undefined;
  readonly codingSessionId?: string | undefined;
  readonly ref: string;
  readonly title: string;
  readonly summary: string;
}

export function buildStatusSummary(change: Change): string {
  if (change.state === "verifying") return t("desktop.verifyingBranch");
  if (change.state === "delivering") return t("desktop.deliveringChanges");
  if (change.buildTurnState === "queued") return t("desktop.queuedForCodingAgent");
  return t("desktop.codingAgentWorking");
}

/**
 * Quiet Running Tasks footer docked cleanly inside the bottom of the Composer
 * (covers both running Ticket Builds and running Personal/Studio Coding sessions).
 */
export function RunningTasksFooter(props: {
  projectID: string | undefined;
  changes: readonly Change[];
  tickets: readonly Ticket[];
  codingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  excludeTicketID?: string | undefined;
  excludeCodingSessionId?: string | undefined;
  variant?: "chat" | "home";
  onOpenThread: (ticketID: string) => void;
  onOpenCodingSession?: ((space: PersonalCodingSpace, sessionId: string) => void) | undefined;
}) {
  const [expanded, setExpanded] = createSignal(false);

  const runningTasks = createMemo<RunningTaskEntry[]>(() => {
    const projectID = props.projectID;
    if (!projectID) return [];
    const excludedTicket = props.excludeTicketID;
    const ticketEntries: RunningTaskEntry[] = props.changes
      .filter(
        (change) => isRunningProjectChange(change, projectID) && change.ticketId !== excludedTicket,
      )
      .map((change) => {
        const ticket = props.tickets.find((candidate) => candidate.id === change.ticketId);
        return {
          id: `change:${change.id}`,
          kind: "ticket",
          ticketId: change.ticketId,
          ref: ticketReference(change.ticketId),
          title: ticket?.title ?? t("desktop.ticketImplementation"),
          summary: buildStatusSummary(change),
        };
      });
    const codingEntries: RunningTaskEntry[] = (props.codingSessions ?? [])
      .filter(
        (session) => session.state === "working" && session.id !== props.excludeCodingSessionId,
      )
      .map((session) => ({
        id: `coding:${session.id}`,
        kind: "coding",
        codingSpace: session.space,
        codingSessionId: session.id,
        ref: spaceLabelFor(session.space),
        title: session.title,
        summary: t("desktop.sessionStateWorking"),
      }));
    return [...ticketEntries, ...codingEntries];
  });

  createEffect(
    () => runningTasks().length,
    (count) => {
      if (count === 0) setExpanded(false);
    },
  );

  function openEntry(task: RunningTaskEntry) {
    if (task.kind === "coding" && task.codingSpace && task.codingSessionId) {
      props.onOpenCodingSession?.(task.codingSpace, task.codingSessionId);
      return;
    }
    if (task.ticketId) props.onOpenThread(task.ticketId);
  }

  const label = () => {
    const tasks = runningTasks();
    if (tasks.length === 0) return "";
    if (tasks.length === 1) {
      const first = tasks[0];
      return first
        ? `${first.ref} · ${first.summary}`
        : formatPlural(1, {
            one: "desktop.tasksRunningOne",
            other: "desktop.tasksRunningOther",
          });
    }
    return props.excludeTicketID || props.excludeCodingSessionId
      ? formatPlural(tasks.length, {
          one: "desktop.otherTasksRunningOne",
          other: "desktop.otherTasksRunningOther",
        })
      : formatPlural(tasks.length, {
          one: "desktop.tasksRunningOne",
          other: "desktop.tasksRunningOther",
        });
  };

  const isHome = () => props.variant === "home";

  return (
    <Show when={runningTasks().length > 0}>
      <div
        class={`running-tasks-footer group/tasks relative flex items-center ${
          isHome()
            ? "is-home justify-center mt-1.5 p-0 border-t-0"
            : "pt-1 px-2 pb-1.5 border-t border-[color-mix(in_srgb,var(--line-subtle)_65%,transparent)]"
        }`}
        data-open={expanded() ? "true" : "false"}
      >
        <Popover
          open={expanded()}
          onOpenChange={(next) => {
            if (next) {
              const tasks = runningTasks();
              if (tasks.length === 1 && tasks[0]) {
                openEntry(tasks[0]);
                return;
              }
            }
            setExpanded(next);
          }}
        >
          <PopoverTrigger
            class={`running-tasks-trigger inline-flex items-center gap-1.5 max-w-full min-h-6 pointer-coarse:min-h-11 py-0.5 px-2 border rounded-pill text-ink-muted font-sans text-xs font-medium leading-[1.2] cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-subtle hover:bg-glass-subtle hover:text-ink ${
              isHome()
                ? "border-glass-border bg-[color-mix(in_srgb,var(--material-chrome)_86%,transparent)] [backdrop-filter:var(--backdrop-chrome)] shadow-control"
                : "border-transparent bg-transparent"
            }`}
          >
            <span
              class="chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
              aria-hidden="true"
            />
            <span class="running-tasks-label text-shimmer overflow-hidden text-ellipsis whitespace-nowrap">
              {label()}
            </span>
            <Show when={runningTasks().length > 1}>
              <span
                class="running-tasks-chevron inline-grid place-items-center transition-transform duration-[var(--duration-fast)] ease-standard group-data-[open=true]/tasks:rotate-180 [&_svg]:size-3"
                aria-hidden="true"
              >
                <Icon name="chevron" />
              </span>
            </Show>
          </PopoverTrigger>

          <PopoverContent
            side="top"
            align={isHome() ? "center" : "start"}
            sideOffset={6}
            class="running-tasks-popover glass-menu grid w-[min(380px,90vw)] gap-1"
            aria-label={t("desktop.runningBackgroundTasksAria")}
          >
            <For each={runningTasks()} keyed={(task) => task.id}>
              {(task) => (
                <Button
                  variant="ghost"
                  size="sm"
                  class="running-tasks-row flex w-full items-center gap-1.5 rounded-menu-item px-2 py-1.5 text-left text-ink"
                  onClick={() => {
                    setExpanded(false);
                    openEntry(task());
                  }}
                >
                  <span
                    class="chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                    aria-hidden="true"
                  />
                  <span class="running-tasks-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-none">
                    {task().ref}
                  </span>
                  <span class="running-tasks-title flex-auto min-w-0 truncate text-xs font-medium text-ink">
                    {task().title}
                  </span>
                  <span class="running-tasks-status text-shimmer flex-none text-[11px]">
                    {task().summary}
                  </span>
                </Button>
              )}
            </For>
          </PopoverContent>
        </Popover>
      </div>
    </Show>
  );
}
