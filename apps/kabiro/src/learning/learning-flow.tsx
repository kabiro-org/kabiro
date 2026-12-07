import type { LearningView } from "#domain/conversation/learning";
import { formatNumber, formatPlural, t } from "../i18n/client";

const ANCHOR_CLASS =
  "learning-flow-anchor grid min-w-0 cursor-pointer gap-1 rounded-md border border-glass-border bg-[color-mix(in_srgb,var(--material-card)_92%,transparent)] px-3.5 py-2.5 text-left text-ink shadow-card transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-glass-border-strong hover:bg-card-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

export function LearningFlow(props: {
  view: LearningView;
  onOpenHistory?: (() => void) | undefined;
  onScrollToReviewNow?: (() => void) | undefined;
}) {
  const reviewedCount = () => props.view.days.reduce((total, day) => total + day.reviewed, 0);
  const proposedCount = () =>
    props.view.proposals.filter((proposal) => proposal.state === "proposed").length;
  const appliedCount = () =>
    props.view.applications.filter((application) => application.state === "applied").length;

  return (
    <section class="learning-flow min-w-0" aria-label={t("knowledge.learningFlowAria")}>
      <header class="learning-flow-heading flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[-0.01em] text-ink">
          {t("knowledge.learningPipelineTitle")}
        </h3>
        <span class="text-xs text-ink-muted">
          {props.view.reviewRunning
            ? t("knowledge.learningFlowReviewRunning")
            : formatPlural(
                props.view.reviews.length,
                {
                  one: "knowledge.learningFlowReviewsRetainedOne",
                  other: "knowledge.learningFlowReviewsRetainedOther",
                },
                { count: formatNumber(props.view.reviews.length) },
              )}
        </span>
      </header>
      <div class="mt-3 grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
        <button type="button" class={ANCHOR_CLASS} onClick={() => props.onOpenHistory?.()}>
          <span class="text-xs font-medium text-ink-muted">
            {t("knowledge.learningEvidenceReviewed")}
          </span>
          <strong class="text-base font-semibold tabular-nums">
            {formatNumber(reviewedCount())}
          </strong>
          <span class="text-xs text-ink-muted">
            {props.view.waiting > 0
              ? formatPlural(
                  props.view.waiting,
                  {
                    one: "knowledge.learningWaitingCaseOne",
                    other: "knowledge.learningWaitingCaseOther",
                  },
                  { count: formatNumber(props.view.waiting) },
                )
              : t("knowledge.learningBatchCadenceHint")}
          </span>
        </button>
        <button
          type="button"
          class={ANCHOR_CLASS}
          onClick={() =>
            proposedCount() > 0 || props.view.waiting > 0
              ? props.onScrollToReviewNow?.()
              : props.onOpenHistory?.()
          }
        >
          <span class="text-xs font-medium text-ink-muted">
            {t("knowledge.learningFlowAdoptedChanges")}
          </span>
          <strong class="text-base font-semibold tabular-nums">
            {formatPlural(
              proposedCount(),
              {
                one: "knowledge.learningFlowProposalCountOne",
                other: "knowledge.learningFlowProposalCountOther",
              },
              { count: formatNumber(proposedCount()) },
            )}
          </strong>
          <span class="text-xs text-ink-muted">
            {appliedCount() > 0
              ? t("knowledge.learningFlowActiveCount", { count: formatNumber(appliedCount()) })
              : t("knowledge.learningFlowNoneActive")}
          </span>
        </button>
      </div>
    </section>
  );
}
