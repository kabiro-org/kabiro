import { createEffect, createSignal, For, Show } from "solid-js";
import type { CandidateReviewResult } from "#domain/conversation/candidate-review";
import { deliveryCleanupProgress } from "#domain/interface/ticket-progress";
import type { ProjectAgentEvalSummary } from "#domain/project/agents";
import { t } from "../i18n/client";
import { forgejoSsoURL } from "../source-review";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  checksWaitingForCapacity,
  formatAgentEvalGateLine,
  localizePromotionState,
} from "./ticket-section-state";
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

export function TicketChecks(props: {
  details: TicketCheckDetails | undefined;
  agentEvals?: ProjectAgentEvalSummary | undefined;
  building: boolean;
  preparing?: boolean | undefined;
  paused?: boolean | undefined;
  unsubmitted?: boolean | undefined;
  inactive?: boolean | undefined;
  fallback?: string | undefined;
  alertsOnly?: boolean | undefined;
}) {
  const unsubmitted = () =>
    !props.details?.checksStopId &&
    props.unsubmitted &&
    !props.details?.reviewCurrent &&
    Boolean(props.details?.verificationState);
  const passed = () =>
    !props.alertsOnly &&
    !unsubmitted() &&
    props.details?.verificationState === "succeeded" &&
    props.details?.reviewState === "passed";
  const waitingForCapacity = () =>
    !unsubmitted() &&
    !props.building &&
    !props.paused &&
    !props.inactive &&
    checksWaitingForCapacity(props.details);
  const hasPrepFailure = () =>
    !unsubmitted() &&
    ["pending", "runner-starting"].includes(props.details?.verificationState ?? "") &&
    Boolean(props.details?.verificationPreparationFailure);
  const label = () => {
    if (props.alertsOnly) {
      if (props.details?.checksStopId) return t("tickets.checksPaused");
      if (props.details?.promotionFailure) return t("tickets.checksMainPreviewNeedsAttention");
      if (props.details?.cleanupError) return t("tickets.checksCleanupAttention");
      if (hasPrepFailure()) return t("tickets.checksPrepNeedsAttention");
      if (waitingForCapacity()) return t("tickets.checksWaitingCapacity");
      return undefined;
    }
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
    !props.alertsOnly &&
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
  const outcome = () => {
    if (busy()) return "busy" as const;
    if (passed()) return "success" as const;
    if (
      props.details?.verificationState === "failed" ||
      props.details?.reviewState === "changes-requested" ||
      props.details?.reviewState === "failed"
    )
      return "danger" as const;
    return "neutral" as const;
  };
  const [impact, setImpact] = createSignal<"success" | "danger" | undefined>();
  let previousOutcome: ReturnType<typeof outcome> | undefined;
  createEffect(outcome, (current) => {
    const previous = previousOutcome;
    previousOutcome = current;
    if (previous === undefined || previous === current) return;
    if (current === "success" || current === "danger") {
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
          <Show when={!busy()}>
            <span
              class={`check-indicator inline-flex size-4 items-center justify-center rounded-pill border border-current text-xs ${passed() ? "passed text-success" : "attention text-warning"}`}
              data-impact={impact()}
              aria-hidden="true"
            >
              {passed() ? "✓" : "!"}
            </span>
          </Show>
          <span>{label()}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel class="ticket-check-details mt-2 grid gap-2 rounded-sm border-0 bg-panel px-3 py-2 text-sm leading-[var(--leading-body)] [&_p]:m-0 [&_p]:[overflow-wrap:anywhere] [&_a]:text-river-deep pointer-coarse:[&_a]:inline-flex pointer-coarse:[&_a]:min-h-[var(--touch-target)] pointer-coarse:[&_a]:items-center">
          <Show
            when={!props.alertsOnly}
            fallback={
              <>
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
                <Show when={props.details?.promotionState && props.details?.promotionFailure}>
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
              </>
            }
          >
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
                props.details?.verificationSummary &&
                (!props.building || props.details.reviewCurrent)
              }
            >
              <p>{props.details?.verificationSummary}</p>
            </Show>
            <Show when={hasPrepFailure()}>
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
            <Show when={formatAgentEvalGateLine(props.agentEvals)}>
              {(gate) => (
                <p
                  class={
                    gate().tone === "fail"
                      ? "font-medium text-danger"
                      : gate().tone === "pass"
                        ? "text-[var(--color-success)]"
                        : "text-ink-muted"
                  }
                >
                  {gate().text}
                </p>
              )}
            </Show>
            <For each={props.details?.reviewFindings}>
              {(finding) => (
                <Collapsible>
                  <CollapsibleTrigger class="text-sm text-ink-muted pointer-coarse:min-h-[44px] pointer-coarse:py-3">
                    {finding.severity === "blocking"
                      ? t("tickets.checksFindingDefect")
                      : t("tickets.checksFindingSuggestion")}{" "}
                    · {finding.title}
                  </CollapsibleTrigger>
                  <CollapsiblePanel class="grid gap-2 pt-2">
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
                  </CollapsiblePanel>
                </Collapsible>
              )}
            </For>
            <Show when={props.details?.promotionState}>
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
          </Show>
        </CollapsiblePanel>
      </Collapsible>
    </Show>
  );
}
