import { createMemo, createSignal, For, Show } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { forgejoSsoURL } from "../../shared/source-review";
import {
  buildCriteriaMatrix,
  classifyReviewPath,
  type FindingFilter,
  filterReviewFindings,
  summarizeFindingsScope,
} from "./panel-state";

const PILL_TONE_CLASS = {
  passed: "text-success",
  warning: "text-warning",
  running: "text-river-deep",
  neutral: "text-ink-muted",
} as const;

function renderInlineCode(text: string) {
  const parts: Array<{ code: boolean; text: string }> = [];
  let last = 0;
  for (const match of text.matchAll(/`((?:\\`|[^`\n])+)`/g)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ code: false, text: text.slice(last, start) });
    parts.push({ code: true, text: (match[1] ?? "").replaceAll("\\`", "`") });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ code: false, text: text.slice(last) });
  return parts.map((part) =>
    part.code ? (
      <code class="px-1 py-0.5 rounded-[4px] bg-code font-mono text-[0.875em]">{part.text}</code>
    ) : (
      part.text
    ),
  );
}

const INLINE_STAT_CLASS =
  "change-guide-inline-stat text-ink-muted font-sans text-xs font-normal leading-[1.3] before:content-['·'] before:mr-2 before:text-ink-faint";

export interface ChangeGuideDelivery {
  readonly reviewState?: string | undefined;
  readonly reviewSummary?: string | undefined;
  readonly reviewUi?: "checked" | "not-applicable" | "unverified" | undefined;
  readonly reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  readonly reviewFindings?: CandidateReviewResult["findings"] | undefined;
  readonly verificationState?: string | undefined;
  readonly verificationSummary?: string | undefined;
  readonly actionRunUrl?: string | undefined;
  readonly pullRequestUrl?: string | undefined;
  readonly pullRequestNumber?: number | undefined;
}

function reviewBadgeLabel(delivery: ChangeGuideDelivery): {
  label: string;
  tone: "passed" | "warning" | "running" | "neutral";
} {
  const blockingCount = (delivery.reviewFindings ?? []).filter(
    (finding) => finding.severity === "blocking",
  ).length;
  if (delivery.reviewState === "passed" && delivery.verificationState === "succeeded")
    return { label: t("workspace.guideBadgeCiAndReviewPassed"), tone: "passed" };
  if (delivery.reviewState === "failed")
    return { label: t("workspace.guideBadgeAutoReviewFailed"), tone: "warning" };
  if (delivery.reviewState === "stopped")
    return { label: t("workspace.guideBadgeAutoReviewStopped"), tone: "warning" };
  if (delivery.reviewState === "changes-requested")
    return { label: t("workspace.guideBadgeChangesRequested"), tone: "warning" };
  if (delivery.reviewState === "incomplete") {
    if (delivery.verificationState === "succeeded" && blockingCount === 0) {
      return { label: t("workspace.guideBadgeCiPassedManualCheck"), tone: "neutral" };
    }
    return { label: t("common.autoReviewIncomplete"), tone: "warning" };
  }
  if (delivery.reviewState === "running" || delivery.reviewState === "pending")
    return { label: t("workspace.guideBadgeRunningAutoReview"), tone: "running" };
  if (delivery.verificationState === "succeeded")
    return { label: t("workspace.guideBadgeCiPassed"), tone: "passed" };
  if (delivery.verificationState === "failed")
    return { label: t("workspace.guideBadgeCiFailed"), tone: "warning" };
  if (delivery.verificationState === "running" || delivery.verificationState === "pending")
    return { label: t("workspace.guideBadgeRunningCi"), tone: "running" };
  if (delivery.reviewState === "passed")
    return { label: t("workspace.guideBadgeReviewPassed"), tone: "passed" };
  return { label: t("workspace.guideBadgeInProgress"), tone: "neutral" };
}

/**
 * Linear-style single-line collapsible PR & Checks disclosure:
 * Rests calmly as one 36px status row above the visual review canvas (no tab switchers,
 * no text wall). Clicking expands the summary, acceptance criteria matrix, and findings.
 */
export function ChangeGuide(props: {
  delivery: ChangeGuideDelivery | undefined;
  requirement: RequirementContent | undefined;
}) {
  const [filter, setFilter] = createSignal<FindingFilter>("all");

  const hasGuideData = createMemo(() => {
    const d = props.delivery;
    if (!d) return false;
    return Boolean(
      d.reviewSummary ||
        d.verificationSummary ||
        d.reviewState ||
        d.verificationState ||
        d.actionRunUrl ||
        d.pullRequestUrl ||
        (d.reviewFindings?.length ?? 0) > 0 ||
        (d.reviewCriteria?.length ?? 0) > 0,
    );
  });

  const badge = createMemo(() => (props.delivery ? reviewBadgeLabel(props.delivery) : undefined));
  const summaryText = createMemo(() => {
    const d = props.delivery;
    if (!d) return "";
    const hasStructured =
      (d.reviewCriteria?.length ?? 0) > 0 || (d.reviewFindings?.length ?? 0) > 0;
    if (d.verificationState === "failed" && d.verificationSummary) return d.verificationSummary;
    if (hasStructured) return "";
    return d.verificationSummary || "";
  });

  const criteria = createMemo(() =>
    buildCriteriaMatrix(
      props.requirement?.acceptanceCriteria ?? [],
      props.delivery?.reviewCriteria,
    ),
  );

  const passedCriteriaCount = createMemo(
    () => criteria().filter((entry) => entry.status === "passed").length,
  );

  const scope = createMemo(() => summarizeFindingsScope(props.delivery?.reviewFindings));
  const filteredFindings = createMemo(() =>
    filterReviewFindings(props.delivery?.reviewFindings, filter()),
  );
  const needsAttention = createMemo(() => {
    const d = props.delivery;
    if (!d) return false;
    return Boolean(
      scope().blockingCount > 0 ||
        criteria().some((entry) => entry.status === "failed") ||
        d.verificationState === "failed" ||
        d.reviewState === "failed" ||
        d.reviewState === "changes-requested",
    );
  });
  const [manualOpen, setManualOpen] = createSignal<boolean | undefined>(undefined);
  const open = () => manualOpen() ?? needsAttention();

  return (
    <Show when={hasGuideData() && props.delivery}>
      {(delivery) => (
        <Collapsible
          open={open()}
          onOpenChange={(next) => setManualOpen(next)}
          class="change-guide group box-border w-full min-w-0 mb-3 border border-line-subtle rounded-md bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default data-[open]:border-line-default"
          aria-label={t("workspace.guideAria")}
        >
          <div class="change-guide-row flex flex-wrap items-center justify-between gap-2 min-h-[36px] px-3 py-1.5 select-none max-[540px]:flex-col max-[540px]:items-start">
            <CollapsibleTrigger class="change-guide-heading-group flex flex-1 flex-wrap items-center gap-2 min-w-0">
              <Show when={badge()}>
                {(info) => (
                  <span
                    class={`change-guide-pill is-${info().tone} inline-flex items-center gap-1.5 font-sans text-xs font-medium leading-[1.3] ${PILL_TONE_CLASS[info().tone]}`}
                  >
                    <span
                      class="change-guide-dot size-[7px] rounded-full bg-current"
                      aria-hidden="true"
                    />
                    <span>{info().label}</span>
                  </span>
                )}
              </Show>
              <Show when={criteria().length > 0}>
                <span class={INLINE_STAT_CLASS}>
                  {t("workspace.guideCriteriaVerified", {
                    passed: passedCriteriaCount(),
                    total: criteria().length,
                  })}
                </span>
              </Show>
              <Show when={delivery().reviewUi === "checked"}>
                <span class={INLINE_STAT_CLASS}>{t("workspace.guideUiChecked")}</span>
              </Show>
              <Show when={scope().totalFiles > 0}>
                <span
                  class={INLINE_STAT_CLASS}
                  data-tip={t("workspace.guideScopeTip")}
                  data-tip-speed="quick"
                >
                  {t("workspace.guideCoreFilesCount", { count: scope().coreFiles })}
                  <Show when={scope().testFiles + scope().generatedFiles > 0}>
                    {" · "}
                    {t("workspace.guideTestAndGeneratedCount", {
                      count: scope().testFiles + scope().generatedFiles,
                    })}
                  </Show>
                </span>
              </Show>
            </CollapsibleTrigger>
            <div class="change-guide-row-end inline-flex items-center gap-2 flex-none">
              <Show when={forgejoSsoURL(delivery().actionRunUrl)}>
                {(url) => (
                  <a
                    class="change-guide-ci-link flex-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs text-ink-muted font-mono text-xs font-medium leading-[1.2] no-underline whitespace-nowrap hover:bg-accent hover:text-river-deep"
                    href={url()}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-tip={t("workspace.guideOpenCiLogsTip")}
                    data-tip-speed="quick"
                  >
                    <span>{t("common.viewCiLogs")}</span>
                    <span aria-hidden="true">↗</span>
                  </a>
                )}
              </Show>
              <Show when={forgejoSsoURL(delivery().pullRequestUrl)}>
                {(url) => (
                  <a
                    class="change-guide-pr-link flex-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs text-ink-muted font-mono text-xs font-medium leading-[1.2] no-underline whitespace-nowrap hover:bg-accent hover:text-river-deep"
                    href={url()}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-tip={t("workspace.guideOpenPullRequestTip")}
                    data-tip-speed="quick"
                  >
                    <span>
                      {delivery().pullRequestNumber
                        ? t("workspace.guidePullRequestNumber", {
                            number: delivery().pullRequestNumber,
                          })
                        : t("workspace.guidePullRequest")}
                    </span>
                    <span aria-hidden="true">↗</span>
                  </a>
                )}
              </Show>
              <CollapsibleTrigger
                class="change-guide-chevron inline-grid place-items-center text-ink-faint transition-transform duration-[var(--duration-fast)] ease-standard group-data-[open]:rotate-180 [&>svg]:size-[14px]"
                aria-label={t("workspace.guideAria")}
              >
                <Icon name="chevron" />
              </CollapsibleTrigger>
            </div>
          </div>

          <CollapsiblePanel class="change-guide-body grid gap-3 p-3 border-t border-line-subtle">
            <Show when={summaryText()}>
              <p class="change-guide-story m-0 text-ink-soft text-sm leading-[1.55] [overflow-wrap:anywhere]">
                {summaryText()}
              </p>
            </Show>

            <Show when={criteria().length > 0}>
              <div class="change-guide-section grid gap-2 pt-2.5 border-t border-line-subtle">
                <span class="change-guide-section-title text-ink-muted font-sans text-xs font-semibold leading-[1.3]">
                  {t("common.chatAcceptanceCriteria")}
                </span>
                <ul class="change-guide-criteria grid gap-2 m-0 p-0 list-none">
                  <For each={criteria()} keyed={(item) => item.index}>
                    {(item) => (
                      <li
                        class="change-guide-criterion group/criterion grid grid-cols-[18px_minmax(0,1fr)] gap-2 items-start text-sm"
                        data-status={item().status}
                      >
                        <span
                          class="change-guide-criterion-mark inline-grid place-items-center size-[18px] mt-0.5 rounded-full font-mono text-[11px] font-semibold leading-none text-ink-muted bg-chrome group-data-[status=passed]/criterion:text-success group-data-[status=passed]/criterion:bg-success-soft group-data-[status=failed]/criterion:text-danger group-data-[status=failed]/criterion:bg-danger-surface"
                          aria-hidden="true"
                        >
                          {item().status === "passed"
                            ? "✓"
                            : item().status === "failed"
                              ? "!"
                              : "○"}
                        </span>
                        <div class="change-guide-criterion-body grid gap-1 min-w-0">
                          <span class="change-guide-criterion-text text-ink leading-[1.45]">
                            {renderInlineCode(item().text)}
                          </span>
                          <Show when={Boolean(item().evidence)}>
                            <Collapsible class="change-guide-evidence-details text-xs">
                              <CollapsibleTrigger class="text-ink-faint font-medium cursor-pointer select-none text-xs">
                                {t("workspace.guideEvidence")}
                              </CollapsibleTrigger>
                              <CollapsiblePanel>
                                <p class="change-guide-criterion-evidence m-0 mt-1 px-2.5 py-2 rounded-xs bg-chrome text-ink-muted text-xs leading-[1.5] [overflow-wrap:anywhere]">
                                  {item().evidence}
                                </p>
                              </CollapsiblePanel>
                            </Collapsible>
                          </Show>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>

            <Show when={(delivery().reviewFindings?.length ?? 0) > 0}>
              <div class="change-guide-section grid gap-2 pt-2.5 border-t border-line-subtle">
                <div class="change-guide-findings-bar flex flex-wrap items-center justify-between gap-2">
                  <span class="change-guide-section-title text-ink-muted font-sans text-xs font-semibold leading-[1.3]">
                    {t("workspace.guideFindingsHeading", { count: filteredFindings().length })}
                  </span>
                  <fieldset
                    class="change-guide-filters inline-flex flex-wrap gap-1 m-0 p-0 border-0"
                    aria-label={t("workspace.guideFilterFindingsAria")}
                  >
                    <For
                      each={
                        [
                          { id: "all", label: t("common.all") },
                          {
                            id: "blocking",
                            label: t("workspace.guideFilterBlocking", {
                              count: scope().blockingCount,
                            }),
                          },
                          {
                            id: "advisory",
                            label: t("workspace.guideFilterAdvisory", {
                              count: scope().advisoryCount,
                            }),
                          },
                          { id: "core", label: t("workspace.guideFilterCore") },
                        ] as const
                      }
                    >
                      {(option) => (
                        <button
                          type="button"
                          class="change-guide-filter px-2 py-0.5 border border-line-subtle rounded-pill bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-[1.3] cursor-pointer aria-pressed:border-line-accent aria-pressed:text-river-deep aria-pressed:bg-accent"
                          aria-pressed={filter() === option.id ? "true" : "false"}
                          onClick={() => setFilter(option.id)}
                        >
                          {option.label}
                        </button>
                      )}
                    </For>
                  </fieldset>
                </div>
                <ul class="change-guide-findings grid gap-2 m-0 p-0 list-none">
                  <For each={filteredFindings()}>
                    {(finding) => {
                      const category = () => classifyReviewPath(finding.path);
                      return (
                        <li
                          class="change-guide-finding group/finding border border-line-subtle rounded-sm bg-chrome data-[severity=blocking]:border-[color-mix(in_srgb,var(--color-danger)_35%,var(--line-subtle))]"
                          data-severity={finding.severity}
                        >
                          <Collapsible defaultOpen={finding.severity === "blocking"}>
                            <CollapsibleTrigger class="change-guide-finding-summary flex w-full flex-wrap items-center gap-2 px-2.5 py-2 cursor-pointer text-sm">
                              <span class="change-guide-finding-badge px-1.5 py-0.5 rounded-xs font-mono text-[10px] font-semibold leading-[1.2] uppercase text-ink-muted bg-window group-data-[severity=blocking]/finding:text-danger group-data-[severity=blocking]/finding:bg-danger-surface">
                                {finding.severity === "blocking"
                                  ? t("workspace.guideSeverityBlocking")
                                  : finding.severity === "advisory"
                                    ? t("workspace.guideSeverityAdvisory")
                                    : finding.severity}
                              </span>
                              <strong class="change-guide-finding-title flex-1 min-w-0 font-medium">
                                {finding.title}
                              </strong>
                              <Show when={finding.path}>
                                {(path) => (
                                  <span
                                    class="change-guide-finding-path text-ink-muted font-mono text-[11px] font-medium leading-[1.2]"
                                    data-category={category()}
                                  >
                                    {path()}
                                    <Show when={finding.line}>:{finding.line}</Show>
                                  </span>
                                )}
                              </Show>
                            </CollapsibleTrigger>
                            <CollapsiblePanel class="change-guide-finding-body grid gap-1.5 px-2.5 pt-0 pb-2.5 text-ink-soft text-xs leading-[1.5] [&>p]:m-0">
                              <p>{finding.explanation}</p>
                              <Show when={finding.reproduction}>
                                <p class="change-guide-finding-repro text-ink-muted">
                                  <strong>{t("workspace.guideCheckLabel")}</strong>{" "}
                                  {finding.reproduction}
                                </p>
                              </Show>
                            </CollapsiblePanel>
                          </Collapsible>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </div>
            </Show>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </Show>
  );
}
