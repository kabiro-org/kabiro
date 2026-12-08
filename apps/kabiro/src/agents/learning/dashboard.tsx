import { createSignal, For, Show } from "solid-js";
import {
  type LearningView,
  learningBatchAgeMs,
  maxCalibrationGrades,
} from "#domain/conversation/learning";
import { formatNumber, formatPlural, t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { LearningFlow } from "./learning-flow";
import { LearningEvidenceDetails, LearningHistory } from "./learning-history";
import {
  type LearningReviewNow,
  money,
  ReviewNow,
  sum,
  WorkChart,
  waitingDate,
} from "./work-chart";

export type { LearningReviewNow };

type LearningDecision = (
  id: string,
  decision: "dismiss" | "create-ticket" | "apply",
  releasePrivate: boolean,
  editDigest?: string | null,
) => void;

function targetScopeLabel(scope: LearningView["proposals"][number]["targetScope"]): string {
  if (scope === "system") return t("knowledge.learningScopeKabiroWide");
  if (scope === "personal") return t("knowledge.learningScopePersonal");
  if (scope === "project") return t("knowledge.learningScopeProject");
  return t("knowledge.learningScopeExact");
}

function comparisonNote(state: LearningView["proposals"][number]["comparisonState"]): string {
  if (state === "not-demonstrated") return t("knowledge.learningComparisonNotDemonstrated");
  if (state === "running") return t("knowledge.learningComparisonRunning");
  if (state === "unconfirmed") return t("knowledge.learningComparisonUnconfirmed");
  return t("knowledge.learningComparisonNotBenchmarked");
}

function editEffectNote(kind: string): string {
  if (kind === "skill") return t("knowledge.learningEditEffectSkill");
  if (kind === "knowledge") return t("knowledge.learningEditEffectKnowledge");
  return t("knowledge.learningEditEffectInput");
}

function EditDecisionActions(props: {
  proposal: LearningView["proposals"][number];
  busy?: boolean | undefined;
  canRequest: boolean;
  needsRelease: boolean;
  release: boolean;
  onClose: () => void;
  onDecide?: LearningDecision | undefined;
}) {
  const actionDisabled = () =>
    props.busy || !props.proposal.editDigest || (props.needsRelease && !props.release);
  return (
    <>
      <Show
        when={props.proposal.canApply}
        fallback={
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {props.proposal.applyBlockedReason ?? t("knowledge.learningApplyBlockedDefault")}
          </p>
        }
      >
        <div class="control-actions">
          <button type="button" class="quiet-button" onClick={props.onClose}>
            {t("common.cancel")}
          </button>
          <button
            class="primary-button"
            type="button"
            disabled={actionDisabled()}
            onClick={() => {
              props.onClose();
              props.onDecide?.(
                props.proposal.id,
                "apply",
                props.release,
                props.proposal.editDigest,
              );
            }}
          >
            {t("knowledge.learningApplyExactEdit")}
          </button>
        </div>
      </Show>
      <Show when={!props.proposal.canApply && props.canRequest}>
        <div class="control-actions">
          <button type="button" class="quiet-button" onClick={props.onClose}>
            {t("common.cancel")}
          </button>
          <button
            class="primary-button"
            type="button"
            disabled={actionDisabled()}
            onClick={() => {
              props.onClose();
              props.onDecide?.(
                props.proposal.id,
                "create-ticket",
                props.release,
                props.proposal.editDigest,
              );
            }}
          >
            {props.proposal.private
              ? t("knowledge.learningShareExactEditTicket")
              : t("knowledge.learningRequestSettingsEditTicket")}
          </button>
        </div>
      </Show>
    </>
  );
}

function LearningEditPreview(props: {
  proposal: LearningView["proposals"][number];
  busy?: boolean;
  canRequest: boolean;
  onDecide?: LearningDecision | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  const [release, setRelease] = createSignal(false);
  const needsRelease = () =>
    Boolean(
      props.proposal.private && (props.proposal.requiresPrivateRelease || !props.proposal.canApply),
    );
  return (
    <Show when={props.proposal.content.edit}>
      {(edit) => (
        <div class="work-edit-preview min-w-0 [&>button]:my-3">
          <button type="button" class="quiet-button" onClick={() => setOpen(true)}>
            {t("knowledge.learningReviewExactEdit")}
          </button>
          <SettingsDialog
            open={open()}
            title={props.proposal.content.title}
            subtitle={t("knowledge.learningReviewExactEdit")}
            wide
            onClose={() => setOpen(false)}
          >
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {t("knowledge.learningEditMeta", {
                scope: targetScopeLabel(props.proposal.targetScope),
                kind: edit().target.kind,
                field: edit().target.field,
                version: edit().target.version,
              })}
            </p>
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {props.proposal.targetLabel
                ? `${props.proposal.targetLabel} · `
                : `${t("knowledge.learningResourceLabel")} `}
              <code>{edit().target.id}</code>
            </p>
            <div class="work-edit-passages my-2 grid grid-cols-2 gap-3 max-[760px]:grid-cols-1 [&>section]:min-w-0 [&_h5]:m-0 [&_h5]:mb-2 [&_h5]:text-sm [&_h5]:font-medium [&_pre]:m-0 [&_pre]:max-h-[22rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)] [&_pre]:text-ink">
              <section aria-label={t("knowledge.learningCurrentPassage")}>
                <h5>{t("knowledge.learningBefore")}</h5>
                <pre>{edit().before}</pre>
              </section>
              <section aria-label={t("knowledge.learningProposedPassage")}>
                <h5>{t("knowledge.learningAfter")}</h5>
                <pre>{edit().after}</pre>
              </section>
            </div>
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {comparisonNote(props.proposal.comparisonState)}
            </p>
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {editEffectNote(edit().target.kind)}
            </p>
            <Show when={needsRelease()}>
              <label class="work-edit-release my-3 flex items-start gap-2 font-sans text-sm font-normal leading-[var(--leading-body)] tracking-normal normal-case">
                <Checkbox
                  class="mt-1"
                  checked={release()}
                  onCheckedChange={(checked) => setRelease(checked === true)}
                />
                {t("knowledge.learningShareExactEditCheckbox")}
              </label>
            </Show>
            <EditDecisionActions
              proposal={props.proposal}
              busy={props.busy}
              canRequest={props.canRequest}
              needsRelease={needsRelease()}
              release={release()}
              onClose={() => setOpen(false)}
              onDecide={props.onDecide}
            />
          </SettingsDialog>
        </div>
      )}
    </Show>
  );
}

const targetLabel = (target: LearningView["proposals"][number]["content"]["target"]): string => {
  switch (target) {
    case "skill":
      return t("knowledge.learningTargetSkill");
    case "knowledge":
      return t("knowledge.learningTargetKnowledge");
    case "input":
      return t("knowledge.learningTargetInput");
    case "tests":
      return t("knowledge.learningTargetTests");
    case "ci":
      return t("knowledge.learningTargetCi");
    case "instructions":
      return t("knowledge.learningTargetInstructions");
    case "kabiro-defect":
      return t("knowledge.learningTargetKabiroDefect");
  }
};

const waitingClock = (since: string) => {
  const due = Date.parse(since) + learningBatchAgeMs;
  const clock = `${waitingDate(new Date(due).toISOString())} UTC`;
  return due > Date.now()
    ? t("knowledge.learningWaitingStartsAt", { clock })
    : t("knowledge.learningWaitingPassed", { clock });
};
const fewCases = 10;
const calibrationNote = (calibration: LearningView["calibration"]) => {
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
};

function pendingCardTitle(proposedCount: number, reviewRunning: boolean): string {
  if (proposedCount > 0)
    return t("knowledge.learningPendingProposalsCount", { count: formatNumber(proposedCount) });
  return reviewRunning
    ? t("knowledge.learningActiveReview")
    : t("knowledge.learningQueuedForReview");
}

function waitingStatusText(enabled: boolean, waitingSince: string | null): string {
  if (!enabled) return t("knowledge.learningWaitingPaused");
  return waitingSince ? waitingClock(waitingSince) : t("knowledge.learningWaitingDefault");
}

function reworkNote(reworkKnown: number): string {
  if (!reworkKnown) return t("knowledge.learningUntilReviewed");
  return reworkKnown < fewCases
    ? t("knowledge.learningTooFewForRate")
    : t("knowledge.learningKnownCases");
}

function ProposalEvidenceDialog(props: {
  proposal: LearningView["proposals"][number] | undefined;
  onClose: () => void;
  onInspectSource: (reviewId: string, reference: string, kind: "case" | "evidence") => void;
}) {
  return (
    <SettingsDialog
      open={Boolean(props.proposal)}
      title={props.proposal?.content.title ?? t("knowledge.learningProposalEvidence")}
      subtitle={t("knowledge.learningProposalEvidenceSubtitle")}
      wide
      onClose={props.onClose}
      footer={
        <button type="button" class="primary-button" onClick={props.onClose}>
          {t("common.done")}
        </button>
      }
    >
      <Show when={props.proposal}>
        {(proposal) => (
          <>
            <dl class="work-proposal-evidence m-0 grid gap-2 [&_dd]:m-0 [&_dd]:mb-3 [&_dd]:leading-[var(--leading-body)] [&_dt]:font-medium">
              <dt>{t("knowledge.learningExpectedEffect")}</dt>
              <dd>{proposal().content.expectedEffect}</dd>
              <dt>{t("knowledge.learningValidation")}</dt>
              <dd>{proposal().content.validation}</dd>
              <dt>{t("knowledge.learningSource")}</dt>
              <dd>
                {formatPlural(
                  proposal().content.caseIds.length,
                  {
                    one: "knowledge.learningSourceCasesOne",
                    other: "knowledge.learningSourceCasesOther",
                  },
                  { count: formatNumber(proposal().content.caseIds.length) },
                )}{" "}
                ·{" "}
                {t("knowledge.learningSourceEvidenceRefs", {
                  count: formatNumber(proposal().content.evidenceIds.length),
                })}
                <ul class="work-source-references mt-2 mb-0 list-none p-0 [&_button]:text-left [&_button]:[overflow-wrap:anywhere]">
                  <For each={proposal().content.caseIds}>
                    {(id) => (
                      <li>
                        <button
                          type="button"
                          class="text-button"
                          onClick={() => props.onInspectSource(proposal().reviewId, id, "case")}
                        >
                          {t("knowledge.learningCaseLabel")} <code>{id}</code>
                        </button>
                      </li>
                    )}
                  </For>
                  <For each={proposal().content.evidenceIds}>
                    {(id) => (
                      <li>
                        <button
                          type="button"
                          class="text-button"
                          onClick={() => props.onInspectSource(proposal().reviewId, id, "evidence")}
                        >
                          {t("knowledge.learningEvidenceLabel")} <code>{id}</code>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </dd>
            </dl>
            <Show when={proposal().private}>
              <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
                {t("knowledge.learningPrivateTicketNotice")}
              </p>
            </Show>
          </>
        )}
      </Show>
    </SettingsDialog>
  );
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
  const knownCost = () =>
    props.view.days.reduce((total, day) => total + BigInt(day.knownNanoUSD), 0n).toString();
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
      <Show
        when={
          props.view.projectId &&
          (proposed().length > 0 || props.view.waiting > 0 || props.view.reviewRunning)
        }
      >
        <SettingsCard
          title={pendingCardTitle(proposed().length, props.view.reviewRunning)}
          description={
            proposed().length > 0 ? t("knowledge.learningPendingProposalsDesc") : undefined
          }
        >
          <Show when={props.view.waiting}>
            <div
              class="work-waiting-bar grid gap-2 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] p-3"
              ref={reviewNowAnchor}
            >
              <p
                class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
                data-waiting={props.view.waiting}
              >
                {formatPlural(
                  props.view.waiting,
                  {
                    one: "knowledge.learningWaitingCaseOne",
                    other: "knowledge.learningWaitingCaseOther",
                  },
                  { count: formatNumber(props.view.waiting) },
                )}{" "}
                {waitingStatusText(props.view.enabled, props.view.waitingSince)}
              </p>
              <Show when={props.view.canManage && props.view.enabled}>
                <ReviewNow view={props.view} busy={props.busy} onReviewNow={props.onReviewNow} />
              </Show>
            </div>
          </Show>
          <Show when={!props.view.waiting && props.view.reviewRunning}>
            <p
              class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
              role="status"
              data-review-state
            >
              {t("knowledge.learningReviewRunning")}
            </p>
          </Show>
          <Show when={proposed().length > 0}>
            <ol class="work-proposals my-3 list-none p-0 [&_p]:m-0 [&_p]:max-w-[72ch] [&_p]:leading-[var(--leading-body)]">
              <For each={proposed()}>
                {(proposal) => (
                  <li
                    id={`work-proposal-${proposal.id}`}
                    tabindex="-1"
                    class="work-proposal grid gap-2 border-t border-line-subtle py-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus"
                  >
                    <div class="work-proposal-heading flex items-baseline justify-between gap-3 [&>span]:text-xs [&>span]:text-ink-muted">
                      <h4 class="m-0 mb-2 text-sm font-medium">{proposal.content.title}</h4>
                      <span class="work-proposal-target whitespace-nowrap rounded-pill bg-code px-2 py-0.5 text-xs font-medium text-ink-muted">
                        {targetLabel(proposal.content.target)}
                      </span>
                    </div>
                    <p>{proposal.content.change}</p>
                    <div class="work-proposal-actions flex flex-wrap gap-3">
                      <LearningEditPreview
                        proposal={proposal}
                        busy={props.busy ?? false}
                        canRequest={props.view.canManage}
                        onDecide={props.onDecide}
                      />
                      <button
                        type="button"
                        class="quiet-button"
                        onClick={() => setEvidenceProposalId(proposal.id)}
                      >
                        {t("knowledge.learningWhyThisChange")}
                      </button>
                      <Show when={props.view.canManage}>
                        <Show when={!proposal.content.edit}>
                          <button
                            class="quiet-button"
                            type="button"
                            disabled={props.busy}
                            onClick={() =>
                              props.onDecide?.(proposal.id, "create-ticket", proposal.private)
                            }
                          >
                            {proposal.private
                              ? t("knowledge.learningShareAsTicket")
                              : t("knowledge.learningCreateTicket")}
                          </button>
                        </Show>
                        <button
                          class="text-button"
                          type="button"
                          disabled={props.busy}
                          onClick={() => props.onDecide?.(proposal.id, "dismiss", false)}
                        >
                          {t("knowledge.learningDismissProposal")}
                        </button>
                      </Show>
                    </div>
                  </li>
                )}
              </For>
            </ol>
          </Show>
        </SettingsCard>
      </Show>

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
          <Show when={total("reviewed") > 0 && total("reviewed") < fewCases}>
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
