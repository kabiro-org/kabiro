import { Show } from "solid-js";
import { type LearningView, maxCalibrationGrades } from "#domain/conversation/learning";
import { formatNumber, formatPlural, t } from "../../app/i18n/client";
import { SettingsCard } from "../../app/ui/settings-controls";
import { money, sum, WorkChart } from "./work-chart";

const FEW_CASES = 10;

export function calibrationNote(calibration: LearningView["calibration"]): string {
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

export function AutomationPolicyCard(props: {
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

export function WorkQualitySummaryCard(props: {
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
