import { For, Show } from "solid-js";
import type { CandidateReviewResult } from "#conversation-domain/candidate-review";
import { deliveryCleanupProgress } from "#interface-domain/ticket-progress";
import { t } from "../i18n/client";
import { forgejoSsoURL } from "../source-review";
import { isActiveTurnState } from "./ticket-state-helpers";

export type TicketCheckDetails = {
  deliveryPolicyId?: string | undefined;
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

function checksWaitingForCapacity(details: TicketCheckDetails | undefined) {
  return Boolean(
    details?.verificationComputeWait &&
      ["pending", "runner-starting"].includes(details.verificationState ?? "") &&
      !details.verificationPreparationFailure &&
      !details.checksStopId &&
      !details.checksRetryAttemptId &&
      !details.reviewState &&
      !isActiveTurnState(details.correctionState),
  );
}

export function TicketChecks(props: {
  details: TicketCheckDetails | undefined;
  building: boolean;
  preparing?: boolean | undefined;
  paused?: boolean | undefined;
  unsubmitted?: boolean | undefined;
  inactive?: boolean | undefined;
  fallback?: string | undefined;
}) {
  const unsubmitted = () =>
    !props.details?.checksStopId &&
    props.unsubmitted &&
    !props.details?.reviewCurrent &&
    Boolean(props.details?.verificationState);
  const passed = () =>
    !unsubmitted() &&
    props.details?.verificationState === "succeeded" &&
    props.details?.reviewState === "passed";
  const waitingForCapacity = () =>
    !unsubmitted() &&
    !props.building &&
    !props.paused &&
    !props.inactive &&
    checksWaitingForCapacity(props.details);
  const label = () => {
    if (props.details?.checksStopId) return t("tickets.checksPaused");
    if (props.paused) return t("tickets.checksCodingPaused");
    if (isActiveTurnState(props.details?.correctionState)) return t("tickets.checksAutoCorrection");
    if (!unsubmitted() && ["pending", "running"].includes(props.details?.reviewState ?? ""))
      return t("tickets.checksReviewInProgress");
    if (props.building)
      return props.preparing ? t("tickets.checksPreparingImpl") : t("tickets.checksImplInProgress");
    if (unsubmitted()) return t("tickets.checksCorrectionsUnsubmitted");
    switch (props.details?.verificationState) {
      case "succeeded":
        return props.details?.reviewState === "passed"
          ? t("tickets.checksAndReviewPassed")
          : props.details?.reviewState === "changes-requested"
            ? t("tickets.checksReviewFoundDefects")
            : props.details?.reviewState === "incomplete"
              ? t("tickets.checksAutoReviewIncomplete")
              : ["failed", "stopped", "uncertain"].includes(props.details?.reviewState ?? "")
                ? t("tickets.checksAutoReviewInterrupted")
                : t("tickets.checksRunningAutoReview");
      case "failed":
        return props.details?.verificationFailureKind === "execution-failed"
          ? t("tickets.checksEnvFailed")
          : t("tickets.checksNeedAttention");
      case "running":
        return t("tickets.checksRunning");
      case "runner-starting":
      case "pending":
        return props.details?.verificationPreparationFailure
          ? t("tickets.checksPrepNeedsAttention")
          : waitingForCapacity()
            ? t("tickets.checksWaitingCapacity")
            : t("tickets.checksPreparing");
      case "cancelled":
        return t("tickets.checksStopped");
      default:
        return undefined;
    }
  };
  const busy = () =>
    !props.paused &&
    !props.details?.checksStopId &&
    (isActiveTurnState(props.details?.correctionState) ||
      props.building ||
      (!unsubmitted() &&
        (["pending", "runner-starting", "running"].includes(
          props.details?.verificationState ?? "",
        ) ||
          (props.details?.verificationState === "succeeded" &&
            (!props.details.reviewState ||
              ["pending", "running"].includes(props.details.reviewState))))));
  return (
    <Show when={label()} fallback={props.fallback ? <span>{props.fallback}</span> : undefined}>
      <details class="ticket-checks my-2 text-sm text-ink-muted">
        <summary class="flex w-fit cursor-pointer list-none items-center gap-1.5 focus-visible:rounded-pill focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:items-center pointer-coarse:py-2 [&>span:last-child]:whitespace-normal">
          <Show when={!busy()}>
            <span
              class={`check-indicator inline-flex size-4 items-center justify-center rounded-pill border border-current text-xs ${passed() ? "passed text-success" : "attention text-warning"}`}
              aria-hidden="true"
            >
              {passed() ? "✓" : "!"}
            </span>
          </Show>
          <span>{label()}</span>
        </summary>
        <div class="ticket-check-details mt-2 grid gap-2 rounded-sm border-0 bg-panel px-3 py-2 text-sm leading-[var(--leading-body)] [&_p]:m-0 [&_p]:[overflow-wrap:anywhere] [&_details_p]:mt-2 [&_a]:text-river-deep pointer-coarse:[&_a]:inline-flex pointer-coarse:[&_a]:min-h-[var(--touch-target)] pointer-coarse:[&_a]:items-center pointer-coarse:[&_summary]:box-border pointer-coarse:[&_summary]:min-h-[44px] pointer-coarse:[&_summary]:py-3">
          <Show
            when={props.building && !props.details?.reviewCurrent}
            fallback={
              <Show when={!props.details?.checksRetryAttemptId}>
                <p>
                  {unsubmitted()
                    ? t("tickets.checksDetailUnsubmitted")
                    : props.details?.checksStopId
                      ? t("tickets.checksDetailPaused")
                      : props.details?.promotionState
                        ? t("tickets.checksDetailMerged")
                        : props.details?.approvedAt
                          ? t("tickets.checksDetailApproved")
                          : passed()
                            ? t("tickets.checksDetailNeedsApproval")
                            : waitingForCapacity()
                              ? t("tickets.checksCapacityMessage")
                              : t("tickets.checksDetailBlocked")}
                </p>
              </Show>
            }
          >
            <p>
              {props.details?.verificationState
                ? t("tickets.checksDetailCorrectionsNotApproved")
                : props.preparing
                  ? t("tickets.checksDetailPreparing")
                  : t("tickets.checksDetailImplementing")}
            </p>
          </Show>
          <Show when={forgejoSsoURL(props.details?.actionRunUrl)}>
            {(href) => (
              <a href={href()} target="_blank" rel="noreferrer">
                {t("tickets.checksViewCiLogs")}
              </a>
            )}
          </Show>
          <Show
            when={
              props.details?.verificationSummary && (!props.building || props.details.reviewCurrent)
            }
          >
            <p>{props.details?.verificationSummary}</p>
          </Show>
          <Show
            when={
              !unsubmitted() &&
              ["pending", "runner-starting"].includes(props.details?.verificationState ?? "") &&
              props.details?.verificationPreparationFailure
            }
          >
            <p>
              {t("tickets.checksLastPrepIssue", {
                issue: props.details?.verificationPreparationFailure,
              })}
            </p>
          </Show>
          <Show when={props.details?.reviewSummary}>
            <p>{props.details?.reviewSummary}</p>
          </Show>
          <Show when={props.details?.deliveryPolicyId}>
            <p>{t("tickets.checksDelegationNote")}</p>
          </Show>
          <For each={props.details?.reviewFindings}>
            {(finding) => (
              <details>
                <summary>
                  {finding.severity === "blocking"
                    ? t("tickets.checksFindingDefect")
                    : t("tickets.checksFindingSuggestion")}{" "}
                  · {finding.title}
                </summary>
                <p>{finding.explanation}</p>
                <Show when={finding.path}>
                  <p>
                    <code>
                      {finding.path}
                      {finding.line ? `:${finding.line}` : ""}
                    </code>
                  </p>
                </Show>
                <p>{finding.reproduction}</p>
              </details>
            )}
          </For>
          <Show when={props.details?.promotionState}>
            <p>{t("tickets.checksMainPreviewState", { state: props.details?.promotionState })}</p>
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
        </div>
      </details>
    </Show>
  );
}
