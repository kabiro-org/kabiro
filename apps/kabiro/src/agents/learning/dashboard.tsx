import { createSignal, Show } from "solid-js";
import { type LearningView, maxCalibrationGrades } from "#domain/learning";
import { formatNumber, formatPlural, t } from "../../app/i18n/client";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { LearningFlow } from "./learning-flow";
import { LearningEvidenceDetails, LearningHistory } from "./learning-history";
import {
  type LearningDecision,
  PendingProposalsCard,
  ProposalEvidenceDialog,
} from "./learning-proposals";
import { type LearningReviewNow, money, sum, WorkChart } from "./work-chart";

export type { LearningReviewNow };

const FEW_CASES = 10;

function calibrationNote(calibration: LearningView["calibration"]): string {
  switch (calibration.state) {
    case "running":
      return t("knowledge.learningCalibrationRunning");
    case "passed":
      return t("knowledge.learningCalibrationPassed");
    case "retrying":
      return t("knowledge.learningCalibrationRetrying", {
        attempts: formatNumber(calibration.attempts),
        max: formatNumber(maxCalibrationGrades),
      });
    case "closed":
      return t("knowledge.learningCalibrationClosed", {
        max: formatNumber(maxCalibrationGrades),
      });
    case "unconfirmed":
      return t("knowledge.learningCalibrationUnconfirmed");
    default:
      return t("knowledge.learningCalibrationDefault");
  }
}

function reworkNote(reworkKnown: number): string {
  if (!reworkKnown) return t("knowledge.learningUntilReviewed");
  return reworkKnown < FEW_CASES
    ? t("knowledge.learningTooFewForRate")
    : t("knowledge.learningKnownCases");
}

function AutomationPolicyCard(props: {
  view: LearningView;
  busy?: boolean | undefined;
  observed: number;
  selected: number;
  reviewed: number;
  onToggle?: (() => void) | undefined;
  onAutomaticToggle?: (() => void) | undefined;
  onOpenMethod: () => void;
  onOpenHistory: () => void;
}) {
  const showCalibration = () => !["passed", "none"].includes(props.view.calibration.state);
  return (
    <SettingsCard
      title={t("knowledge.learningPolicyTitle")}
      titleId="work-learning-title"
      description={t("knowledge.learningPolicyDesc")}
      footerHint={
        <span data-calibration={showCalibration() ? props.view.calibration.state : undefined}>
          {showCalibration()
            ? calibrationNote(props.view.calibration)
            : t("knowledge.learningPolicyCounts", {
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
                {props.view.enabled
                  ? t("knowledge.learningAutoReviewOn")
                  : t("knowledge.learningPaused")}
              </strong>
            </span>
            <small>
              {!props.view.parentEnabled && props.view.scope === "personal"
                ? t("knowledge.learningParentPausedHint")
                : t("knowledge.learningBatchCadenceHint")}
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
                {props.view.enabled
                  ? t("knowledge.learningPauseAction")
                  : t("knowledge.learningResumeAction")}
              </button>
            </div>
          </Show>
        </div>

        <div class="settings-row">
          <div class="settings-row-copy">
            <strong>
              {props.view.automaticSkills
                ? t("knowledge.learningAutoSkillsAllowed")
                : t("knowledge.learningAutoSkillsOff")}
            </strong>
            <small>{t("knowledge.learningAutoSkillsDesc")}</small>
          </div>
          <Show when={props.view.canManage}>
            <div class="settings-row-control">
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy || (!props.view.enabled && !props.view.automaticSkills)}
                onClick={props.onAutomaticToggle}
              >
                {props.view.automaticSkills
                  ? t("knowledge.learningStopAutoSkills")
                  : t("knowledge.learningAllowAutoSkills")}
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
      description={
        props.view.scope === "personal"
          ? t("knowledge.learningWorkSummaryPersonal")
          : t("knowledge.learningWorkSummaryShared")
      }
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
        <dl class="work-summary m-0 grid grid-cols-4 gap-3 tabular-nums max-[760px]:grid-cols-2 [&>div]:rounded-sm [&>div]:border [&>div]:border-line-subtle [&>div]:bg-[color-mix(in_srgb,var(--material-panel)_48%,transparent)] [&>div]:p-3 [&_dt]:mb-1 [&_dt]:font-sans! [&_dt]:text-xs! [&_dt]:font-medium! [&_dt]:tracking-normal! [&_dt]:normal-case! [&_dt]:text-ink-muted! [&_dd]:m-0 [&_dd]:text-lg [&_dd]:font-semibold [&_dd_small]:text-xs [&_dd_small]:font-normal">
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
                : t("knowledge.learningUnknown")}
              <small> {reworkNote(total("reworkKnown"))}</small>
            </dd>
          </div>
          <div>
            <dt>{t("knowledge.learningKnownModelCost")}</dt>
            <dd>
              {money(knownCost())}
              <small>
                {" "}
                {props.view.days.some((day) => day.incomplete)
                  ? t("knowledge.learningPlusUnknown")
                  : t("knowledge.learningEstimated")}
              </small>
            </dd>
          </div>
        </dl>
        <Show when={total("reviewed") > 0 && total("reviewed") < FEW_CASES}>
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-few-cases
          >
            {formatPlural(
              total("reviewed"),
              {
                one: "knowledge.learningFewCasesOne",
                other: "knowledge.learningFewCasesOther",
              },
              { count: formatNumber(total("reviewed")) },
            )}
          </p>
        </Show>
        <Show when={total("operations") === 0 && total("observed") === 0}>
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-no-work
          >
            {t("knowledge.learningNoWork28Days")}
          </p>
        </Show>
        <Show when={props.view.detailScope === "own" && props.view.scope !== "personal"}>
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {t("knowledge.learningDetailScopeOwnHint")}
          </p>
        </Show>
        <Show when={total("operations") || total("observed") || total("reviewed")}>
          <WorkChart days={props.view.days} />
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
  onAutomaticToggle?: (() => void) | undefined;
  onDecide?: LearningDecision | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
  onReviewNow?: LearningReviewNow | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  let dashboard: HTMLElement | undefined;
  let reviewNowAnchor: HTMLDivElement | undefined;
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [methodOpen, setMethodOpen] = createSignal(false);
  const [evidenceProposalId, setEvidenceProposalId] = createSignal<string | undefined>();
  const [focusedReviewId, setFocusedReviewId] = createSignal<string | undefined>();
  const [focusedComparisonId, setFocusedComparisonId] = createSignal<string | undefined>();

  const total = (key: Parameters<typeof sum>[1]) => sum(props.view.days, key);
  const proposed = () => props.view.proposals.filter((proposal) => proposal.state === "proposed");
  const evidenceProposal = () =>
    evidenceProposalId()
      ? props.view.proposals.find((item) => item.id === evidenceProposalId())
      : undefined;

  function openHistory(reviewId?: string, comparisonId?: string) {
    setFocusedReviewId(reviewId);
    setFocusedComparisonId(comparisonId);
    setHistoryOpen(true);
  }

  function inspectRecord(id: string) {
    if (id.startsWith("work-review-")) {
      openHistory(id.slice("work-review-".length), undefined);
      return;
    }
    if (id.startsWith("work-comparison-")) {
      openHistory(undefined, id.slice("work-comparison-".length));
      return;
    }
    setHistoryOpen(false);
    queueMicrotask(() => {
      const target = dashboard?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
      target?.scrollIntoView({ block: "center", behavior: "instant" });
      target?.focus({ preventScroll: true });
    });
  }

  function inspectSource(reviewId: string, reference: string, kind: "case" | "evidence") {
    setEvidenceProposalId(undefined);
    openHistory(reviewId, undefined);
    const review = props.view.reviews.find((item) => item.id === reviewId);
    if (!review) return;
    let targetId: string | undefined;
    for (const [caseIndex, item] of review.cases.entries()) {
      if (kind === "case" && item.id === reference) targetId = `work-case-${reviewId}-${caseIndex}`;
      const evidenceIndex = item.evidence.findIndex((source) => source.id === reference);
      if (kind === "evidence" && evidenceIndex >= 0)
        targetId = `work-evidence-${reviewId}-${caseIndex}-${evidenceIndex}`;
    }
    if (!targetId) return;
    const focusId = targetId;
    requestAnimationFrame(() => {
      const target = document.getElementById(focusId);
      target?.scrollIntoView({ block: "center", behavior: "instant" });
      target?.focus({ preventScroll: true });
    });
  }

  return (
    <section
      class="learning-dashboard min-w-0 text-sm text-ink [&_code]:text-xs [&_code]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:[overflow-wrap:anywhere] [&_summary]:hover:text-river-deep pointer-coarse:[&_summary]:box-border pointer-coarse:[&_summary]:min-h-11 pointer-coarse:[&_summary]:py-3"
      aria-label={t("knowledge.learningDashboardAria")}
      ref={dashboard}
    >
      {/* 1. Hero Self-Learning Pipeline Visualization */}
      <Show when={props.view.projectId}>
        <SettingsCard class="work-hero-card">
          <LearningFlow
            view={props.view}
            busy={props.busy}
            onInspect={inspectRecord}
            onOpenHistory={() => openHistory()}
            onResumeLearning={
              props.view.canManage && !props.view.enabled ? props.onToggle : undefined
            }
            onScrollToReviewNow={() => {
              reviewNowAnchor?.scrollIntoView({ block: "center", behavior: "smooth" });
              reviewNowAnchor?.querySelector<HTMLButtonElement>("button")?.focus();
            }}
          />
        </SettingsCard>
      </Show>

      {/* 2. Pending Proposals & Waiting Review Action */}
      <PendingProposalsCard
        view={props.view}
        proposed={proposed()}
        busy={props.busy}
        onReviewNow={props.onReviewNow}
        onDecide={props.onDecide}
        onShowEvidence={(proposalId) => setEvidenceProposalId(proposalId)}
        onReviewNowAnchorRef={(element) => {
          reviewNowAnchor = element;
        }}
      />

      {/* 3. Automation Policy Card (Vercel-style rows + footer) */}
      <Show when={props.view.projectId}>
        <AutomationPolicyCard
          view={props.view}
          busy={props.busy}
          observed={total("observed")}
          selected={total("selected")}
          reviewed={total("reviewed")}
          onToggle={props.onToggle}
          onAutomaticToggle={props.onAutomaticToggle}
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

      {/* 4. Work, quality & cost Card */}
      <WorkQualitySummaryCard
        view={props.view}
        busy={props.busy}
        refreshBusy={props.refreshBusy}
        onRefresh={props.onRefresh}
      />

      {/* Modals for deep inspection & methodology only */}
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
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {t("knowledge.learningMethodCadence")}
          </p>
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-calibration={props.view.calibration.state}
          >
            {calibrationNote(props.view.calibration)}
          </p>
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {props.view.scope === "personal"
              ? t("knowledge.learningMethodAuthorityPersonal")
              : t("knowledge.learningMethodAuthorityProject")}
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
          <LearningEvidenceDetails
            view={props.view}
            selectedReviewId={focusedReviewId()}
            selectedComparisonId={focusedComparisonId()}
          />
        </SettingsDialog>
      </Show>
    </section>
  );
}
