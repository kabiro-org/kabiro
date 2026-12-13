import { createEffect, createSignal, Show } from "solid-js";
import { deliveryCleanupProgress } from "#domain/interface";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import {
  checksWaitingForCapacity,
  localizePromotionState,
  resolveAlertOnlyLabel,
} from "./ticket-section-state";

export type TicketCheckDetails = {
  openReviewThreads?: number | undefined;
  checksStopId?: string | undefined;
  checksRetryAttemptId?: string | undefined;
  verificationState?: string | undefined;
  verificationSummary?: string | undefined;
  verificationPreparationFailure?: string | undefined;
  verificationComputeWait?: boolean | undefined;
  verificationFailureKind?: string | undefined;
  correctionState?: string | undefined;
  actionRunUrl?: string | undefined;
  reviewState?: string | undefined;
  reviewCurrent?: boolean | undefined;
  reviewSummary?: string | undefined;
  reviewUi?: "checked" | "not-applicable" | "unverified" | undefined;
  reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  reviewFindings?: CandidateReviewResult["findings"] | undefined;
  approvedAt?: string | undefined;
  promotionState?: string | undefined;
  promotionFailure?: string | undefined;
  cleanupError?: string | undefined;
};

export function TicketChecks(props: {
  details: TicketCheckDetails | undefined;
  building: boolean;
  unsubmitted?: boolean | undefined;
  inactive?: boolean | undefined;
  fallback?: string | undefined;
}) {
  const unsubmitted = () =>
    !props.details?.checksStopId &&
    props.unsubmitted &&
    !props.details?.reviewCurrent &&
    Boolean(props.details?.verificationState);
  const waitingForCapacity = () =>
    !unsubmitted() && !props.building && !props.inactive && checksWaitingForCapacity(props.details);
  const hasPrepFailure = () =>
    !unsubmitted() &&
    ["pending", "runner-starting"].includes(props.details?.verificationState ?? "") &&
    Boolean(props.details?.verificationPreparationFailure);
  const label = () => resolveAlertOnlyLabel(props.details, hasPrepFailure(), waitingForCapacity());
  const outcome = () => {
    if (
      props.details?.verificationState === "failed" ||
      props.details?.reviewState === "changes-requested" ||
      props.details?.reviewState === "failed"
    )
      return "danger" as const;
    return "neutral" as const;
  };
  const [impact, setImpact] = createSignal<"danger" | undefined>();
  let previousOutcome: ReturnType<typeof outcome> | undefined;
  createEffect(outcome, (current) => {
    const previous = previousOutcome;
    previousOutcome = current;
    if (previous === undefined || previous === current) return;
    if (current === "danger") {
      setImpact(current);
      const timer = setTimeout(() => setImpact(undefined), 350);
      return () => clearTimeout(timer);
    }
    setImpact(undefined);
  });
  return (
    <Show when={label()} fallback={props.fallback ? <span>{props.fallback}</span> : undefined}>
      <Collapsible class="ticket-checks my-2 text-sm text-ink-muted">
        <CollapsibleTrigger class="flex w-fit cursor-pointer items-center gap-1.5 text-sm text-ink-muted focus-visible:rounded-pill focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:items-center pointer-coarse:py-2 [&>span:last-child]:whitespace-normal">
          <span
            class={`check-indicator inline-flex size-4 items-center justify-center rounded-pill border border-current text-xs ${
              outcome() === "danger" ? "attention text-danger" : "attention text-warning"
            }`}
            data-impact={impact()}
            aria-hidden="true"
          >
            !
          </span>
          <span>{label()}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel class="ticket-check-details mt-2 grid gap-2 rounded-sm border-0 bg-panel px-3 py-2 text-sm leading-[var(--leading-body)] [&_p]:m-0 [&_p]:[overflow-wrap:anywhere] [&_a]:text-river-deep pointer-coarse:[&_a]:inline-flex pointer-coarse:[&_a]:min-h-[var(--touch-target)] pointer-coarse:[&_a]:items-center">
          <Show when={props.details?.checksStopId}>
            <p>{t("tickets.checksDetailPaused")}</p>
          </Show>
          <Show when={waitingForCapacity()}>
            <p>{t("tickets.checksCapacityMessage")}</p>
          </Show>
          <Show when={hasPrepFailure()}>
            <p>
              {t("tickets.checksLastPrepIssue", {
                issue: props.details?.verificationPreparationFailure,
              })}
            </p>
          </Show>
          <Show when={props.details?.promotionState && props.details.promotionFailure}>
            <p>
              {t("tickets.checksMainPreviewState", {
                state: localizePromotionState(props.details?.promotionState),
              })}
            </p>
          </Show>
          <Show when={props.details?.promotionFailure}>
            {(failure) => <p role="note">{failure()}</p>}
          </Show>
          <Show when={props.details?.cleanupError}>
            <p>
              {props.details?.promotionState === "succeeded"
                ? deliveryCleanupProgress(props.details?.cleanupError)
                : t("tickets.checksMainPreviewNotReady")}
            </p>
          </Show>
        </CollapsiblePanel>
      </Collapsible>
    </Show>
  );
}
