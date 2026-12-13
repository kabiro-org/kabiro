import { createSignal, Show } from "solid-js";
import { type LearningDay, type LearningView, learningBatchSize } from "#domain/learning";
import { formatCurrency, formatNumber, formatPlural, t } from "../../app/i18n/client";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { LearningEvidenceDetails, LearningHistory } from "./learning-history";
import {
  focusElementById,
  type LearningDecision,
  type LearningReviewNow,
  PendingProposalsCard,
  ProposalEvidenceDialog,
  WORK_NOTE_CLASS,
} from "./learning-proposals";

export type { LearningReviewNow };

const FEW_CASES = 10;
const WORK_SUMMARY_GRID_CLASS =
  "work-summary m-0 grid grid-cols-4 gap-3 tabular-nums max-[760px]:grid-cols-2 [&>div]:rounded-sm [&>div]:border [&>div]:border-line-subtle [&>div]:bg-[color-mix(in_srgb,var(--material-panel)_48%,transparent)] [&>div]:p-3 [&_dt]:mb-1 [&_dt]:font-sans! [&_dt]:text-xs! [&_dt]:font-medium! [&_dt]:tracking-normal! [&_dt]:normal-case! [&_dt]:text-ink-muted! [&_dd]:m-0 [&_dd]:font-semibold [&_dd_small]:text-xs [&_dd_small]:font-normal";

const money = (nano: string | number) =>
  formatCurrency(Number(nano) / 1e9, "USD", {
    maximumFractionDigits: Number(nano) < 1e9 ? 4 : 2,
  });

const sum = (
  days: LearningDay[],
  key:
    | "operations"
    | "reviewed"
    | "supported"
    | "problems"
    | "avoidable"
    | "reworkKnown"
    | "selected"
    | "observed",
) => days.reduce((total, day) => total + day[key], 0);

const reworkNote = (reworkKnown: number) =>
  !reworkKnown
    ? t("knowledge.learningUntilReviewed")
    : reworkKnown < FEW_CASES
      ? t("knowledge.learningTooFewForRate")
      : t("knowledge.learningKnownCases");

function LearningSummaryStrip(props: {
  view: LearningView;
  observed: number;
  reviewed: number;
  proposedCount: number;
}) {
  const activeCount = () =>
    props.view.applications.filter((item) => item.state === "applied").length;
  const queueStatus = () =>
    !props.view.enabled
      ? t("knowledge.learningFlowPaused")
      : props.view.reviewRunning
        ? t("knowledge.learningFlowReviewRunning")
        : t("knowledge.learningFlowQueuedOf", {
            count: formatNumber(props.view.waiting),
            total: formatNumber(learningBatchSize),
          });

  return (
    <SettingsCard class="work-hero-card">
      <section class="learning-summary grid gap-3" aria-label={t("knowledge.learningFlowAria")}>
        <dl class={`${WORK_SUMMARY_GRID_CLASS} [&_dd]:text-base`}>
          <div class="learning-flow-anchor">
            <dt>{t("knowledge.learningFlowObservedWork")}</dt>
            <dd>
              {formatNumber(props.observed)}
              <small>
                {" "}
                ·{" "}
                {t("knowledge.learningFlowReviewedCount", { count: formatNumber(props.reviewed) })}
              </small>
            </dd>
          </div>
          <div class="learning-flow-anchor">
            <dt>{t("knowledge.learningFlowNextBatch")}</dt>
            <dd>{queueStatus()}</dd>
          </div>
          <div>
            <dt>{t("knowledge.learningFlowPendingLabel")}</dt>
            <dd>
              {formatPlural(
                props.proposedCount,
                {
                  one: "knowledge.learningFlowProposalCountOne",
                  other: "knowledge.learningFlowProposalCountOther",
                },
                { count: formatNumber(props.proposedCount) },
              )}
            </dd>
          </div>
          <div>
            <dt>{t("knowledge.learningFlowAdoptedChanges")}</dt>
            <dd>
              {activeCount() > 0
                ? t("common.chatActivityGroupActive", { count: formatNumber(activeCount()) })
                : t("knowledge.learningFlowNoneActive")}
            </dd>
          </div>
        </dl>
      </section>
    </SettingsCard>
  );
}

function AutomationPolicyCard(props: {
  view: LearningView;
  busy?: boolean | undefined;
  observed: number;
  selected: number;
  reviewed: number;
  onToggle?: (() => void) | undefined;
  onOpenMethod: () => void;
  onOpenHistory: () => void;
}) {
  return (
    <SettingsCard
      title={t("knowledge.learningPolicyTitle")}
      titleId="work-learning-title"
      description={t("knowledge.learningPolicyDesc")}
      footerHint={
        <span>
          {t("knowledge.learningPolicyCounts", {
            observed: formatNumber(props.observed),
            selected: formatNumber(props.selected),
            reviewed: formatNumber(props.reviewed),
          })}
        </span>
      }
      footer={
        <>
          <button type="button" class="quiet-button" onClick={props.onOpenMethod}>
            {t("knowledge.learningHowReviewsWork")}
          </button>
          <button type="button" class="quiet-button" onClick={props.onOpenHistory}>
            {t("knowledge.learningHistoryEvidenceCount", {
              count: formatNumber(props.view.reviews.length),
            })}
          </button>
        </>
      }
    >
      <div class="settings-rows">
        <div class="settings-row">
          <div class="settings-row-copy">
            <span class="work-learning-inline inline-flex items-center gap-2">
              <span
                class="work-state-dot size-[7px] rounded-pill bg-ink-faint data-[enabled=true]:bg-success"
                data-enabled={props.view.enabled ? "true" : "false"}
              />
              <strong>
                {t(
                  props.view.enabled
                    ? "knowledge.learningAutoReviewOn"
                    : "knowledge.learningPaused",
                )}
              </strong>
            </span>
            <small>
              {t(
                !props.view.parentEnabled && props.view.scope === "personal"
                  ? "knowledge.learningParentPausedHint"
                  : "knowledge.learningBatchCadenceHint",
              )}
            </small>
          </div>
          <Show when={props.view.canManage}>
            <div class="settings-row-control">
              <button
                type="button"
                class="quiet-button"
                disabled={
                  props.busy || (!props.view.parentEnabled && props.view.scope === "personal")
                }
                onClick={props.onToggle}
              >
                {t(
                  props.view.enabled
                    ? "knowledge.learningPauseAction"
                    : "knowledge.learningResumeAction",
                )}
              </button>
            </div>
          </Show>
        </div>
      </div>
    </SettingsCard>
  );
}

function WorkQualitySummaryCard(props: {
  view: LearningView;
  busy?: boolean | undefined;
  refreshBusy?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
}) {
  const total = (key: Parameters<typeof sum>[1]) => sum(props.view.days, key);
  const knownCost = () =>
    props.view.days.reduce((running, day) => running + BigInt(day.knownNanoUSD), 0n).toString();

  return (
    <SettingsCard
      title={t("knowledge.learningWorkQualityCost")}
      description={t(
        props.view.scope === "personal"
          ? "knowledge.learningWorkSummaryPersonal"
          : "knowledge.learningWorkSummaryShared",
      )}
      actions={
        <Show when={props.onRefresh}>
          {(refresh) => (
            <button
              type="button"
              class="quiet-button work-refresh justify-self-start"
              disabled={props.refreshBusy ?? props.busy}
              onClick={() => refresh()()}
            >
              {t("knowledge.learningRefreshObservations")}
            </button>
          )}
        </Show>
      }
    >
      <div class="grid gap-3">
        <dl class={`${WORK_SUMMARY_GRID_CLASS} [&_dd]:text-lg`}>
          <div>
            <dt>{t("knowledge.learningSettledOperations")}</dt>
            <dd>{formatNumber(total("operations"))}</dd>
          </div>
          <div>
            <dt>{t("knowledge.learningEvidenceReviewed")}</dt>
            <dd>
              {formatNumber(total("reviewed"))}
              <small>
                {" "}
                {t("knowledge.learningOfSelected", { count: formatNumber(total("selected")) })}
              </small>
            </dd>
          </div>
          <div>
            <dt>{t("knowledge.learningAvoidableRework")}</dt>
            <dd>
              {total("reworkKnown")
                ? `${formatNumber(total("avoidable"))} / ${formatNumber(total("reworkKnown"))}`
                : t("common.unknown")}
              <small> {reworkNote(total("reworkKnown"))}</small>
            </dd>
          </div>
          <div>
            <dt>{t("knowledge.learningKnownModelCost")}</dt>
            <dd>
              {money(knownCost())}
              <small>
                {" "}
                {t(
                  props.view.days.some((day) => day.incomplete)
                    ? "knowledge.learningPlusUnknown"
                    : "knowledge.learningEstimated",
                )}
              </small>
            </dd>
          </div>
        </dl>
        <Show when={total("reviewed") > 0 && total("reviewed") < FEW_CASES}>
          <p class={WORK_NOTE_CLASS} data-few-cases>
            {formatPlural(
              total("reviewed"),
              { one: "knowledge.learningFewCasesOne", other: "knowledge.learningFewCasesOther" },
              { count: formatNumber(total("reviewed")) },
            )}
          </p>
        </Show>
        <Show when={total("operations") === 0 && total("observed") === 0}>
          <p class={WORK_NOTE_CLASS} data-no-work>
            {t("knowledge.learningNoWork28Days")}
          </p>
        </Show>
        <Show when={props.view.detailScope === "own" && props.view.scope !== "personal"}>
          <p class={WORK_NOTE_CLASS}>{t("knowledge.learningDetailScopeOwnHint")}</p>
        </Show>
      </div>
    </SettingsCard>
  );
}

export function LearningDashboard(props: {
  view: LearningView;
  busy?: boolean;
  refreshBusy?: boolean;
  onRefresh?: (() => void) | undefined;
  onToggle?: (() => void) | undefined;
  onDecide?: LearningDecision | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
  onReviewNow?: LearningReviewNow | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [methodOpen, setMethodOpen] = createSignal(false);
  const [evidenceProposalId, setEvidenceProposalId] = createSignal<string | undefined>();
  const [focusedReviewId, setFocusedReviewId] = createSignal<string | undefined>();

  const total = (key: Parameters<typeof sum>[1]) => sum(props.view.days, key);
  const proposed = () => props.view.proposals.filter((proposal) => proposal.state === "proposed");
  const evidenceProposal = () =>
    evidenceProposalId()
      ? props.view.proposals.find((item) => item.id === evidenceProposalId())
      : undefined;

  function openHistory(reviewId?: string) {
    setFocusedReviewId(reviewId);
    setHistoryOpen(true);
  }

  function inspectSource(reviewId: string, reference: string, kind: "case" | "evidence") {
    setEvidenceProposalId(undefined);
    openHistory(reviewId);
    const review = props.view.reviews.find((item) => item.id === reviewId);
    if (!review) return;
    let targetId: string | undefined;
    for (const [caseIndex, item] of review.cases.entries()) {
      if (kind === "case" && item.id === reference) targetId = `work-case-${reviewId}-${caseIndex}`;
      const evidenceIndex = item.evidence.findIndex((source) => source.id === reference);
      if (kind === "evidence" && evidenceIndex >= 0)
        targetId = `work-evidence-${reviewId}-${caseIndex}-${evidenceIndex}`;
    }
    if (targetId) {
      const id = targetId;
      requestAnimationFrame(() => focusElementById(id, "center"));
    }
  }

  return (
    <section
      class="learning-dashboard min-w-0 text-sm text-ink [&_code]:text-xs [&_code]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:[overflow-wrap:anywhere] [&_summary]:hover:text-river-deep pointer-coarse:[&_summary]:box-border pointer-coarse:[&_summary]:min-h-11 pointer-coarse:[&_summary]:py-3"
      aria-label={t("knowledge.learningDashboardAria")}
    >
      <Show when={props.view.projectId}>
        <LearningSummaryStrip
          view={props.view}
          observed={total("observed")}
          reviewed={total("reviewed")}
          proposedCount={proposed().length}
        />
      </Show>

      <PendingProposalsCard
        view={props.view}
        proposed={proposed()}
        busy={props.busy}
        onReviewNow={props.onReviewNow}
        onDecide={props.onDecide}
        onShowEvidence={setEvidenceProposalId}
      />

      <Show when={props.view.projectId}>
        <AutomationPolicyCard
          view={props.view}
          busy={props.busy}
          observed={total("observed")}
          selected={total("selected")}
          reviewed={total("reviewed")}
          onToggle={props.onToggle}
          onOpenMethod={() => setMethodOpen(true)}
          onOpenHistory={() => openHistory()}
        />
        <LearningHistory
          view={props.view}
          busy={props.busy}
          onRollback={props.onRollback}
          onOpenTicket={props.onOpenTicket}
        />
      </Show>

      <WorkQualitySummaryCard
        view={props.view}
        busy={props.busy}
        refreshBusy={props.refreshBusy}
        onRefresh={props.onRefresh}
      />

      <Show when={props.view.projectId}>
        <SettingsDialog
          open={methodOpen()}
          title={t("knowledge.learningHowReviewsWork")}
          subtitle={t("knowledge.learningMethodSubtitle")}
          onClose={() => setMethodOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setMethodOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <p class={WORK_NOTE_CLASS}>{t("knowledge.learningMethodCadence")}</p>
          <p class={WORK_NOTE_CLASS}>
            {t(
              props.view.scope === "personal"
                ? "knowledge.learningMethodAuthorityPersonal"
                : "knowledge.learningMethodAuthorityProject",
            )}
          </p>
        </SettingsDialog>

        <ProposalEvidenceDialog
          proposal={evidenceProposal()}
          onClose={() => setEvidenceProposalId(undefined)}
          onInspectSource={inspectSource}
        />

        <SettingsDialog
          open={historyOpen()}
          title={t("knowledge.learningReviewHistoryTitle")}
          subtitle={t("knowledge.learningReviewHistorySubtitle")}
          wide
          onClose={() => setHistoryOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setHistoryOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <LearningEvidenceDetails view={props.view} selectedReviewId={focusedReviewId()} />
        </SettingsDialog>
      </Show>
    </section>
  );
}
