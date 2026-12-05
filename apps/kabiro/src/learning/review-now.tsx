import { createSignal, Show } from "solid-js";
import {
  type LearningView,
  learningBatchSize,
  maxCalibrationGrades,
} from "#domain/conversation/learning";
import { formatNumber, formatPlural, t } from "../i18n/client";
import { waitingDate } from "./work-chart";

export type LearningReviewNow = (request: { developerOnly: boolean; cases: number }) => void;

export function ReviewNow(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
}) {
  const [confirming, setConfirming] = createSignal(false);
  const cases = () => Math.min(props.view.waiting, learningBatchSize);
  const calibration = () => props.view.calibration.state;
  const calls = () =>
    calibration() === "passed"
      ? t("knowledge.learningReviewCallsPassed")
      : calibration() === "running"
        ? t("knowledge.learningReviewCallsRunning")
        : t("knowledge.learningReviewCallsDefault", { max: maxCalibrationGrades });
  const blocked = () => calibration() === "closed" || calibration() === "unconfirmed";
  return (
    <Show
      when={!props.view.reviewRunning && !props.view.reviewRequestedAt}
      fallback={
        <p
          class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
          role="status"
          data-review-state
        >
          {props.view.reviewRunning
            ? t("knowledge.learningReviewRunning")
            : t("knowledge.learningReviewRequestedStatus", {
                clock: `${waitingDate(props.view.reviewRequestedAt ?? "")} UTC`,
              })}
        </p>
      }
    >
      <Show
        when={confirming()}
        fallback={
          <div class="control-actions work-review-now-actions my-2 justify-start">
            <button
              type="button"
              class="quiet-button"
              data-review-now
              disabled={props.busy || blocked()}
              onClick={() => setConfirming(true)}
            >
              {t("knowledge.learningReviewNow")}
            </button>
          </div>
        }
      >
        <fieldset
          class="work-review-now my-3 grid min-w-0 max-w-[72ch] gap-2 border-0 border-t border-line-subtle px-0 pt-3 pb-0"
          aria-label={t("knowledge.learningConfirmReviewNowAria")}
        >
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-review-now-confirmation
          >
            {formatPlural(
              cases(),
              {
                one: "knowledge.learningReviewNowConfirmOne",
                other: "knowledge.learningReviewNowConfirmOther",
              },
              { count: formatNumber(cases()), calls: calls() },
            )}
          </p>
          <div class="control-actions">
            <button
              type="button"
              class="quiet-button"
              disabled={props.busy}
              onClick={() => setConfirming(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              data-review-now-confirm
              disabled={props.busy}
              onClick={() => {
                setConfirming(false);
                props.onReviewNow?.({
                  developerOnly: props.view.waitingDeveloperOnly,
                  cases: cases(),
                });
              }}
            >
              {t("knowledge.learningStartPaidReview")}
            </button>
          </div>
        </fieldset>
      </Show>
    </Show>
  );
}
