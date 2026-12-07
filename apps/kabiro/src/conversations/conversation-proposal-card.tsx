import { createMemo, createSignal, For, Show } from "solid-js";
import { z } from "zod";
import { requirementContentInput } from "#domain/requirement/content";
import { markdownHTML } from "../editor/client";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import type { ConversationEntry } from "#domain/conversation/conversation-view";
import {
  formatChatClock,
  InlineCodeText,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
} from "./conversation-message-parts";
import {
  diffSpecProposals,
  type SpecProposalDiff,
  type SpecProposalSnapshot,
} from "./conversation-proposal-diff";

const proposalTicketSchema = z.object({
  title: z.string().trim().min(1),
  description: z.string().optional(),
});

const proposalEpicSchema = z.object({
  epic: z.object({
    title: z.string().trim().min(1),
    description: z.string().default(""),
  }),
  members: z
    .array(
      z.object({
        title: z.string().trim().min(1),
      }),
    )
    .default([]),
});

interface ProposalCardPreview {
  readonly kind: "spec" | "epic";
  readonly badge: string;
  readonly title: string;
  readonly summary: string;
  readonly checklistLabel: string;
  readonly checklistItems: readonly string[];
  readonly memberCount?: number | undefined;
  readonly showBodyNote: boolean;
}

function parseProposalCardPreview(entry: ConversationEntry): ProposalCardPreview | undefined {
  const epicParsed = proposalEpicSchema.safeParse(entry.payload["epicProposal"]);
  if (epicParsed.success) {
    const { epic, members } = epicParsed.data;
    const summary = epic.description.trim();
    const body = entry.body.trim();
    return {
      kind: "epic",
      badge: t("common.chatEpicProposal"),
      title: epic.title,
      summary: summary || body,
      checklistLabel: t("common.chatProposedTickets"),
      checklistItems: members.map((member) => member.title),
      memberCount: members.length,
      showBodyNote: Boolean(body && summary && body !== summary),
    };
  }
  const requirementParsed = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (requirementParsed.success) {
    const ticketParsed = proposalTicketSchema.safeParse(entry.payload["ticket"]);
    const summary = requirementParsed.data.summary.trim();
    const body = entry.body.trim();
    return {
      kind: "spec",
      badge: t("common.chatSpecProposal"),
      title: ticketParsed.success ? ticketParsed.data.title : t("common.chatProposedSpecification"),
      summary,
      checklistLabel: t("common.chatAcceptanceCriteria"),
      checklistItems: requirementParsed.data.acceptanceCriteria,
      showBodyNote: Boolean(body && body !== summary),
    };
  }
  return undefined;
}

function ProposalDiffSection(props: { diff: SpecProposalDiff }) {
  return (
    <section class="spec-proposal-diff grid gap-2" aria-label={t("common.chatSpecChangesAria")}>
      <Show when={props.diff.titleChange}>
        {(change) => (
          <div class="spec-diff-block grid gap-1 m-0 p-0 list-none">
            <p class="spec-diff-line is-removed flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through">
              − {change().before}
            </p>
            <p class="spec-diff-line is-added flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink">
              + {change().after}
            </p>
          </div>
        )}
      </Show>
      <Show when={props.diff.summaryChange}>
        {(change) => (
          <div class="spec-diff-block grid gap-1 m-0 p-0 list-none">
            <p class="spec-diff-line is-removed flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through">
              − {change().before}
            </p>
            <p class="spec-diff-line is-added flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink">
              + {change().after}
            </p>
          </div>
        )}
      </Show>
      <Show when={props.diff.criteria.length > 0}>
        <ul class="spec-diff-criteria grid gap-1 m-0 p-0 list-none">
          <For each={props.diff.criteria}>
            {(line) => (
              <li
                class={`spec-diff-line is-${line.kind} flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] ${
                  line.kind === "added"
                    ? "bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink"
                    : line.kind === "removed"
                      ? "bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through"
                      : "text-ink-muted"
                }`}
              >
                <span class="spec-diff-sign flex-none font-mono font-semibold" aria-hidden="true">
                  {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : "·"}
                </span>
                <span>
                  <InlineCodeText text={line.text} />
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

function ProposalSummaryBody(props: {
  card: ProposalCardPreview;
  visibleCriteria: readonly string[];
  remainingCriteria: number;
}) {
  return (
    <>
      <Show when={props.card.summary}>
        {(summary) => (
          <p class="spec-proposal-summary m-0 text-ink-muted text-sm leading-[1.55] [overflow-wrap:anywhere] line-clamp-2">
            {summary()}
          </p>
        )}
      </Show>
      <Show when={props.visibleCriteria.length > 0}>
        <ul class="spec-proposal-checklist grid gap-1.5 m-0 p-0 list-none text-ink text-sm leading-[1.45]">
          <For each={props.visibleCriteria}>
            {(criterion) => (
              <li class="spec-proposal-checklist-item grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2">
                <span
                  class="spec-proposal-checkbox size-[13px] mt-1 border-[1.5px] border-line-strong rounded-[3.5px] bg-input"
                  aria-hidden="true"
                />
                <span class="spec-proposal-criterion-text line-clamp-1 text-xs text-ink-soft">
                  <InlineCodeText text={criterion} />
                </span>
              </li>
            )}
          </For>
          <Show when={props.remainingCriteria > 0}>
            <li class="spec-proposal-more pl-5 text-ink-faint font-mono text-xs font-medium leading-[1.3]">
              {t("common.chatMoreCriteria", { count: props.remainingCriteria })}
            </li>
          </Show>
        </ul>
      </Show>
    </>
  );
}

export function ConversationProposalCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  previousRequirement?: SpecProposalSnapshot | undefined;
  pending: boolean;
  requirementVisible: boolean;
  onReviewRequirements(): void;
}) {
  const entry = props.entry;
  const preview = createMemo(() => parseProposalCardPreview(entry));
  const isEpic = Boolean(entry.payload["epicProposal"]);
  const actionLabel = () => {
    if (isEpic) return t("common.chatReviewEpic");
    if (entry.payload["ticketId"]) return t("common.chatOpenSpec");
    return t("common.chatReviewCreateTicket");
  };
  const visibleCriteria = () => preview()?.checklistItems.slice(0, 2) ?? [];
  const remainingCriteria = () => {
    const current = preview();
    return current ? Math.max(0, current.checklistItems.length - visibleCriteria().length) : 0;
  };
  const [showDiff, setShowDiff] = createSignal(true);
  const proposalDiff = createMemo(() => {
    const current = preview();
    if (!current || isEpic) return undefined;
    return diffSpecProposals(props.previousRequirement, {
      title: current.title,
      summary: current.summary,
      acceptanceCriteria: current.checklistItems,
    });
  });

  return (
    <article
      class={`agent-message assistant conversation-requirement spec-proposal-card group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-[88%] max-w-[88%] self-start first:mt-0 py-2.5 px-3 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none${
        isEpic ? " is-epic" : ""
      }${props.grouped ? " is-grouped mt-0.5" : " mt-2"}`}
      id={`conversation-entry-${entry.id}`}
      tabindex="-1"
      title={formatChatClock(entry.createdAt) || undefined}
    >
      <MessageCopy text={entry.body} scope={entry.id} />

      <Show when={preview()?.showBodyNote}>
        <div
          class={`spec-proposal-commentary mb-2 ${MARKDOWN_BODY_CLASS}`}
          innerHTML={markdownHTML(entry.body)}
        />
      </Show>

      <div class="spec-proposal-sheet grid gap-2 py-2.5 px-3 border border-line-subtle border-l-2 border-l-river-deep rounded-sm text-ink bg-[color-mix(in_srgb,var(--material-window)_68%,transparent)] transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default hover:border-l-river-deep">
        <header class="spec-proposal-top flex flex-wrap items-center gap-y-1 gap-x-2">
          <span
            class="spec-proposal-badge inline-flex items-center gap-1 text-river-deep font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.04em] uppercase whitespace-nowrap [&>svg]:size-3 [&>svg]:flex-none"
            data-kind={isEpic ? "epic" : "spec"}
          >
            <Icon name={isEpic ? "epic" : "ticket"} />
            <span>
              {preview()?.badge ??
                (isEpic ? t("common.chatEpicProposal") : t("common.chatSpecProposal"))}
            </span>
          </span>
          <Show when={proposalDiff()?.hasDiff ? proposalDiff() : undefined}>
            {(diff) => (
              <button
                type="button"
                class="spec-proposal-diff-toggle inline-flex items-center gap-1 ms-auto py-0.5 px-2 min-h-0 border border-line-subtle rounded-pill bg-chrome text-ink-soft font-mono text-[11px] font-medium leading-[1.3] cursor-pointer aria-pressed:border-line-accent aria-pressed:bg-accent aria-pressed:text-river-deep"
                aria-pressed={showDiff() ? "true" : "false"}
                onClick={() => setShowDiff((open) => !open)}
              >
                {showDiff() ? t("common.chatDiff") : t("common.chatViewDiff")}
                <Show when={diff().addedCount > 0}>
                  <span class="is-added text-success">+{diff().addedCount}</span>
                </Show>
                <Show when={diff().removedCount > 0}>
                  <span class="is-removed text-danger">-{diff().removedCount}</span>
                </Show>
              </button>
            )}
          </Show>
          <Show when={preview()?.memberCount}>
            {(count) => (
              <span class="spec-proposal-count py-0.5 px-1.5 border border-line-subtle rounded-pill text-ink-muted bg-card font-mono text-[10.5px] font-medium leading-[1.3] whitespace-nowrap">
                {formatPlural(count(), {
                  one: "common.ticketCountOne",
                  other: "common.ticketCountOther",
                })}
              </span>
            )}
          </Show>
          <Show when={preview()?.title}>
            {(title) => (
              <h3 class="spec-proposal-title flex-[1_1_100%] mt-0.5 mb-0 mx-0 text-ink font-sans text-md font-semibold leading-[1.35] [overflow-wrap:anywhere]">
                {title()}
              </h3>
            )}
          </Show>
        </header>

        <Show
          when={preview()}
          fallback={<div class={MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(entry.body)} />}
        >
          {(card) => (
            <Show
              when={proposalDiff()?.hasDiff && showDiff() ? proposalDiff() : undefined}
              fallback={
                <ProposalSummaryBody
                  card={card()}
                  visibleCriteria={visibleCriteria()}
                  remainingCriteria={remainingCriteria()}
                />
              }
            >
              {(diff) => <ProposalDiffSection diff={diff()} />}
            </Show>
          )}
        </Show>

        <footer class="spec-proposal-footer flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line-subtle">
          <div class="spec-proposal-meta flex flex-wrap items-center gap-2">
            <Show when={props.requirementApproved}>
              <span class="approved justify-self-start inline-flex items-center py-0.5 px-2 rounded-pill text-success bg-success-soft font-sans text-xs font-semibold leading-[1.3]">
                {t("common.chatApproved")}
              </span>
            </Show>
            <Show when={entry.requirementRevisionId && !props.requirementCurrent}>
              <small class="spec-proposal-superseded text-ink-faint font-sans text-xs font-medium leading-[1.3] tracking-normal normal-case">
                {t("common.chatSupersededRevision")}
              </small>
            </Show>
          </div>
          <Show when={isEpic || !props.requirementVisible}>
            <button
              type="button"
              class="spec-proposal-cta inline-flex items-center gap-1 py-1 px-2.5 border border-line-accent rounded-xs bg-accent text-river-deep font-sans text-xs font-semibold leading-[1.3] cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse max-[760px]:min-h-11 pointer-coarse:min-h-11"
              disabled={props.pending}
              onClick={props.onReviewRequirements}
            >
              <span>{actionLabel()}</span>
              <span aria-hidden="true">→</span>
            </button>
          </Show>
        </footer>
      </div>
    </article>
  );
}
