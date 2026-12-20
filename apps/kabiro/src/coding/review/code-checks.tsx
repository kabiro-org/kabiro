import type { JSX } from "@solidjs/web";
import { bindLayer } from "@ui-sdk/core";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import type { CandidateReviewResult } from "#domain/review";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { forgejoSsoURL } from "../../shared/source-review";
import type { VerificationJobView } from "../delivery/contracts";
import {
  buildCriteriaMatrix,
  classifyReviewPath,
  type FindingFilter,
  filterReviewFindings,
  type ReviewCriterionItem,
  summarizeFindingsScope,
} from "./panel-state";

export interface ChangeGuideDelivery {
  readonly reviewState?: string | undefined;
  readonly reviewSummary?: string | undefined;
  readonly reviewUi?: "checked" | "not-applicable" | "unverified" | undefined;
  readonly reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  readonly reviewFindings?: CandidateReviewResult["findings"] | undefined;
  readonly verificationState?: string | undefined;
  readonly verificationSummary?: string | undefined;
  readonly verificationJobs?: readonly VerificationJobView[] | undefined;
  readonly actionRunUrl?: string | undefined;
  readonly pullRequestUrl?: string | undefined;
  readonly pullRequestNumber?: number | undefined;
}
export type CodeChecksDrawerTab = "ci" | "criteria";

const CHECK_GLYPH: Record<VerificationJobView["status"], { glyph: string; cls: string }> = {
  success: { glyph: "✓", cls: "text-success" },
  failure: { glyph: "✕", cls: "text-danger" },
  cancelled: { glyph: "–", cls: "text-ink-faint" },
  skipped: { glyph: "○", cls: "text-ink-faint" },
  pending: { glyph: "●", cls: "text-river-deep" },
  unknown: { glyph: "○", cls: "text-ink-muted" },
};
const DOT_TONE = {
  passed: "bg-success",
  failed: "bg-danger",
  running:
    "bg-river-deep animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none",
  neutral: "bg-ink-faint",
} as const;
const DRAWER_TAB =
  "cursor-pointer rounded-pill border-0 bg-transparent px-2.5 py-1 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink";
const STRIP_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)]";
const LIST_CLS = "m-0 grid list-none divide-y divide-line-subtle/60 p-0";

const ExternalLinkChip = (props: { url: string | undefined; label: string; class?: string }) => (
  <Show when={props.url}>
    {(url) => (
      <a
        class={`inline-flex items-center gap-1 rounded-pill py-0.5 font-mono text-[11px] font-medium text-ink-muted no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink ${props.class ?? "px-2"}`}
        href={url()}
        target="_blank"
        rel="noopener noreferrer"
      >
        <span>{props.label}</span>
        <span aria-hidden="true">↗</span>
      </a>
    )}
  </Show>
);

const StatusDot = (props: { tone: keyof typeof DOT_TONE }) => (
  <span class={`size-[6px] flex-none rounded-full ${DOT_TONE[props.tone]}`} aria-hidden="true" />
);

function ciBadge(delivery: ChangeGuideDelivery | undefined): {
  label: string;
  tone: keyof typeof DOT_TONE;
} {
  const state = delivery?.verificationState;
  const jobs = delivery?.verificationJobs ?? [];
  const failed = jobs.filter((j) => j.status === "failure").length;
  if (state === "failed" || failed > 0)
    return {
      label: failed
        ? formatPlural(failed, {
            one: "workspace.codeChecksFailedJobsOne",
            other: "workspace.codeChecksFailedJobsOther",
          })
        : t("workspace.guideBadgeCiFailed"),
      tone: "failed",
    };
  if (state === "running" || state === "pending")
    return { label: t("workspace.guideBadgeRunningCi"), tone: "running" };
  if (state === "succeeded")
    return {
      label: jobs.length
        ? formatPlural(jobs.length, {
            one: "workspace.codeChecksPassedJobsOne",
            other: "workspace.codeChecksPassedJobsOther",
          })
        : t("workspace.guideBadgeCiPassed"),
      tone: "passed",
    };
  return delivery?.reviewState === "passed"
    ? { label: t("workspace.guideBadgeReviewPassed"), tone: "passed" }
    : { label: t("workspace.guideBadgeInProgress"), tone: "neutral" };
}

function VerificationJobRow(props: { job: VerificationJobView }) {
  const [manualOpen, setManualOpen] = createSignal<boolean | undefined>(undefined);
  const hasDetails = () => Boolean(props.job.steps.length || props.job.failureOutput);
  const open = () => manualOpen() ?? props.job.status === "failure";
  const glyph = () => CHECK_GLYPH[props.job.status];
  return (
    <li class="py-2.5 first:pt-0 last:pb-0">
      <button
        type="button"
        class="group/job flex w-full min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs shadow-none disabled:cursor-default"
        disabled={!hasDetails()}
        aria-expanded={hasDetails() ? (open() ? "true" : "false") : undefined}
        data-open={open() ? "" : undefined}
        onClick={() => hasDetails() && setManualOpen(!open())}
      >
        <span
          class={`w-3.5 flex-none text-center font-mono text-[11px] font-semibold ${glyph().cls}`}
        >
          {glyph().glyph}
        </span>
        <span class="min-w-0 flex-1 truncate font-medium text-ink">{props.job.name}</span>
        <Show when={props.job.failedStepName}>
          {(step) => (
            <span class="max-w-[8rem] truncate font-mono text-[11px] text-ink-muted">{step()}</span>
          )}
        </Show>
        <Show when={hasDetails()}>
          <span
            class="inline-flex size-3.5 flex-none items-center justify-center text-ink-faint transition-transform duration-[var(--duration-fast)] -rotate-90 group-data-[open]/job:rotate-0 [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        </Show>
      </button>
      <Show when={open() && hasDetails()}>
        <div class="mt-2 grid gap-2 ps-5.5">
          <Show when={props.job.steps.length > 0}>
            <ol class="m-0 grid list-none gap-1 p-0">
              <For each={props.job.steps} keyed={(s) => `${s.number}:${s.name}`}>
                {(step) => {
                  const st = () => CHECK_GLYPH[step().status];
                  return (
                    <li class="flex items-center gap-2 text-[11.5px] leading-[1.35]">
                      <span
                        class={`w-3 flex-none text-center font-mono text-[10.5px] font-semibold ${st().cls}`}
                        aria-hidden="true"
                      >
                        {st().glyph}
                      </span>
                      <span
                        class={
                          step().status === "failure"
                            ? "font-medium text-ink"
                            : step().status === "skipped"
                              ? "text-ink-faint"
                              : "text-ink-muted"
                        }
                      >
                        {step().name}
                      </span>
                    </li>
                  );
                }}
              </For>
            </ol>
          </Show>
          <Show when={props.job.failureOutput}>
            {(output) => (
              <pre class="m-0 max-h-60 overflow-auto whitespace-pre-wrap rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-2 font-mono text-[11px] leading-[1.55] text-ink-soft">
                {output()}
              </pre>
            )}
          </Show>
        </div>
      </Show>
    </li>
  );
}

function ReviewFindingsList(props: {
  findings: CandidateReviewResult["findings"];
  canDevelop?: boolean | undefined;
}) {
  const [filter, setFilter] = createSignal<FindingFilter>("all");
  const scope = createMemo(() => summarizeFindingsScope(props.findings));
  const filtered = createMemo(() => filterReviewFindings(props.findings, filter()));
  const options = createMemo(
    () =>
      [
        ["all", t("common.all")],
        ["blocking", t("workspace.guideFilterBlocking", { count: scope().blockingCount })],
        ["advisory", t("workspace.guideFilterAdvisory", { count: scope().advisoryCount })],
        ["core", t("workspace.guideFilterCore")],
      ] as const,
  );
  return (
    <div class="grid gap-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-sans text-xs font-semibold leading-[1.3] tabular-nums text-ink-muted">
          {t("workspace.guideFindingsHeading", { count: filtered().length })}
        </span>
        <fieldset
          class="m-0 inline-flex flex-wrap gap-1 border-0 p-0"
          aria-label={t("workspace.guideFilterFindingsAria")}
        >
          <For each={options()} keyed={([id]) => id}>
            {(opt) => (
              <button
                type="button"
                class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium leading-[1.3] tabular-nums text-ink-muted shadow-none hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink"
                aria-pressed={filter() === opt()[0] ? "true" : "false"}
                onClick={() => setFilter(opt()[0])}
              >
                {opt()[1]}
              </button>
            )}
          </For>
        </fieldset>
      </div>
      <ul class="m-0 grid list-none divide-y divide-line-subtle/70 p-0">
        <For
          each={filtered()}
          keyed={(f) => `${f.severity}:${f.title}:${f.path ?? ""}:${f.line ?? ""}`}
        >
          {(finding) => (
            <li
              class="group/finding py-1.5 first:pt-0 last:pb-0"
              data-severity={finding().severity}
            >
              <Collapsible defaultOpen={finding().severity === "blocking"}>
                <CollapsibleTrigger class="flex w-full cursor-pointer flex-wrap items-center gap-2 py-1 text-xs">
                  <span class="rounded-xs bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase leading-[1.2] text-ink-muted group-data-[severity=blocking]/finding:bg-danger-surface group-data-[severity=blocking]/finding:text-danger">
                    {t(
                      finding().severity === "blocking"
                        ? "workspace.guideSeverityBlocking"
                        : "workspace.guideSeverityAdvisory",
                    )}
                  </span>
                  <strong class="min-w-0 flex-1 font-medium text-ink">{finding().title}</strong>
                  <Show when={props.canDevelop !== false ? finding().path : undefined}>
                    {(path) => (
                      <span
                        class="font-mono text-[11px] font-normal leading-[1.2] tabular-nums text-ink-faint"
                        data-category={classifyReviewPath(path())}
                      >
                        {path()}
                        <Show when={finding().line}>:{finding().line}</Show>
                      </span>
                    )}
                  </Show>
                </CollapsibleTrigger>
                <CollapsiblePanel class="grid gap-1.5 pt-1 pb-1.5 ps-1 text-xs leading-[1.5] text-ink-soft [&>p]:m-0">
                  <p>{finding().explanation}</p>
                  <Show when={finding().reproduction}>
                    <p class="text-ink-muted">
                      <strong>{t("workspace.guideCheckLabel")}</strong> {finding().reproduction}
                    </p>
                  </Show>
                </CollapsiblePanel>
              </Collapsible>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

function ChecksContent(props: {
  tab: CodeChecksDrawerTab;
  delivery: ChangeGuideDelivery | undefined;
  criteria: readonly ReviewCriterionItem[];
  showHeader?: boolean;
  showFindings?: boolean;
  canDevelop?: boolean | undefined;
}) {
  const jobs = () => props.delivery?.verificationJobs ?? [];
  const findings = () => props.delivery?.reviewFindings ?? [];
  const badge = createMemo(() => ciBadge(props.delivery));
  return (
    <Switch>
      <Match when={props.tab === "ci"}>
        <div class="grid gap-3">
          <Show when={props.showHeader}>
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="inline-flex items-center gap-1.5 font-medium text-ink">
                <StatusDot tone={badge().tone} />
                <span>{badge().label}</span>
              </span>
              <Show when={props.canDevelop !== false}>
                <ExternalLinkChip
                  url={forgejoSsoURL(props.delivery?.actionRunUrl)}
                  label={t("common.viewCiLogs")}
                  class="px-1.5"
                />
              </Show>
            </div>
          </Show>
          <Show when={jobs().length > 0}>
            <ul class={[LIST_CLS, { "border-t border-line-subtle/70 pt-2.5": props.showHeader }]}>
              <For each={jobs()} keyed={(job) => job.id}>
                {(job) => <VerificationJobRow job={job()} />}
              </For>
            </ul>
          </Show>
          <Show when={props.delivery?.verificationSummary}>
            {(summary) => (
              <p
                class={[
                  "m-0 text-xs leading-[1.55] text-ink-muted [overflow-wrap:anywhere]",
                  { "border-t border-line-subtle/70 pt-2.5": props.showHeader },
                ]}
              >
                {summary()}
              </p>
            )}
          </Show>
          <Show when={props.showFindings && findings().length > 0}>
            <ReviewFindingsList findings={findings()} canDevelop={props.canDevelop} />
          </Show>
        </div>
      </Match>
      <Match when={props.tab === "criteria"}>
        <ul class={LIST_CLS}>
          <For each={props.criteria} keyed={(i) => i.index}>
            {(item) => (
              <li
                class="group/criterion grid grid-cols-[18px_minmax(0,1fr)] items-start gap-2 py-2.5 text-xs first:pt-0 last:pb-0"
                data-status={item().status}
              >
                <span
                  class="mt-0.5 inline-grid size-[16px] place-items-center rounded-full bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] font-mono text-[10px] font-semibold leading-none text-ink-muted group-data-[status=passed]/criterion:text-success group-data-[status=failed]/criterion:text-danger"
                  aria-hidden="true"
                >
                  {item().status === "passed" ? "✓" : item().status === "failed" ? "!" : "○"}
                </span>
                <div class="grid min-w-0 gap-1">
                  <span class="leading-[1.45] text-ink">{item().text}</span>
                  <Show when={item().evidence}>
                    {(evidence) => (
                      <Collapsible class="text-xs">
                        <CollapsibleTrigger class="cursor-pointer select-none text-[11px] font-medium text-ink-faint hover:text-ink-muted">
                          {t("workspace.guideEvidence")}
                        </CollapsibleTrigger>
                        <CollapsiblePanel>
                          <p class="m-0 mt-1 rounded-md bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-2.5 py-1.5 text-[11.5px] leading-[1.5] text-ink-muted [overflow-wrap:anywhere]">
                            {evidence()}
                          </p>
                        </CollapsiblePanel>
                      </Collapsible>
                    )}
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Match>
    </Switch>
  );
}

const useCriteria = (props: {
  delivery: ChangeGuideDelivery | undefined;
  requirement: RequirementContent | undefined;
}) =>
  createMemo(() =>
    buildCriteriaMatrix(
      props.requirement?.acceptanceCriteria ?? [],
      props.delivery?.reviewCriteria,
    ),
  );

export function CodeChecksStrip(props: {
  delivery: ChangeGuideDelivery | undefined;
  requirement: RequirementContent | undefined;
  canDevelop?: boolean | undefined;
  diffMeta?:
    | {
        readonly totalAdditions: number;
        readonly totalDeletions: number;
        readonly headBranch: string;
        readonly headSha?: string | undefined;
        readonly pullRequestNumber?: number | undefined;
        readonly pullRequestUrl?: string | undefined;
      }
    | undefined;
  leading?: JSX.Element | undefined;
  trailing?: JSX.Element | undefined;
  activeDrawer?: CodeChecksDrawerTab | null | undefined;
  onToggleDrawer?: ((tab: CodeChecksDrawerTab) => void) | undefined;
}) {
  const badge = createMemo(() => ciBadge(props.delivery));
  const criteria = useCriteria(props);
  const passedCriteria = createMemo(() => criteria().filter((c) => c.status === "passed").length);
  const failedCriteria = createMemo(() => criteria().filter((c) => c.status === "failed").length);
  const hasCiDetail = () =>
    Boolean(
      props.delivery?.verificationJobs?.length ||
        props.delivery?.verificationSummary ||
        props.delivery?.reviewSummary ||
        props.delivery?.reviewFindings?.length,
    );
  const hasChecks = () =>
    Boolean(
      props.delivery &&
        (props.delivery.verificationState ||
          props.delivery.reviewState ||
          props.delivery.actionRunUrl ||
          props.delivery.pullRequestUrl ||
          criteria().length ||
          hasCiDetail()),
    );
  const prNumber = () => props.delivery?.pullRequestNumber ?? props.diffMeta?.pullRequestNumber;

  return (
    <Show when={Boolean(hasChecks() || props.diffMeta || props.leading || props.trailing)}>
      <section
        class="code-checks-strip border-b border-line-subtle bg-transparent"
        aria-label={t("workspace.codeChecksAria")}
      >
        <div class="flex min-h-[36px] flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pb-2 text-xs">
          <div class="flex min-w-0 flex-wrap items-center gap-1.5">
            {props.leading}
            <Show when={hasChecks() && props.delivery}>
              <button
                type="button"
                class={`${STRIP_BTN} text-ink disabled:cursor-default disabled:hover:bg-transparent`}
                disabled={!hasCiDetail() || !props.onToggleDrawer}
                aria-expanded={
                  hasCiDetail() && props.onToggleDrawer
                    ? props.activeDrawer === "ci"
                      ? "true"
                      : "false"
                    : undefined
                }
                onClick={() => hasCiDetail() && props.onToggleDrawer?.("ci")}
              >
                <StatusDot tone={badge().tone} />
                <span>{badge().label}</span>
              </button>
              <Show when={criteria().length > 0}>
                <span class="text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <button
                  type="button"
                  class={`${STRIP_BTN} text-ink-muted hover:text-ink aria-expanded:text-ink`}
                  aria-expanded={props.activeDrawer === "criteria" ? "true" : "false"}
                  onClick={() => props.onToggleDrawer?.("criteria")}
                >
                  <span class={failedCriteria() > 0 ? "tabular-nums text-danger" : "tabular-nums"}>
                    {t("workspace.guideCriteriaVerified", {
                      passed: passedCriteria(),
                      total: criteria().length,
                    })}
                  </span>
                </button>
              </Show>
            </Show>
            <Show when={props.diffMeta}>
              {(meta) => (
                <span class="hidden items-center gap-1.5 font-mono text-[11px] tabular-nums sm:inline-flex">
                  <Show when={hasChecks()}>
                    <span class="text-ink-faint" aria-hidden="true">
                      ·
                    </span>
                  </Show>
                  <span class="text-success">+{meta().totalAdditions}</span>
                  <span class="text-danger">-{meta().totalDeletions}</span>
                  <span class="hidden text-ink-faint xl:inline">
                    {meta().headBranch}
                    <Show when={meta().headSha}>{(sha) => ` · ${sha().slice(0, 7)}`}</Show>
                  </span>
                </span>
              )}
            </Show>
          </div>
          <div class="flex flex-none flex-wrap items-center gap-1.5">
            {props.trailing}
            <Show when={props.canDevelop !== false}>
              <ExternalLinkChip
                url={
                  hasCiDetail() && props.onToggleDrawer
                    ? undefined
                    : forgejoSsoURL(props.delivery?.actionRunUrl)
                }
                label={t("common.viewCiLogs")}
              />
              <ExternalLinkChip
                url={forgejoSsoURL(
                  props.delivery?.pullRequestUrl ?? props.diffMeta?.pullRequestUrl,
                )}
                label={
                  prNumber()
                    ? t("workspace.guidePullRequestNumber", { number: prNumber() })
                    : t("workspace.guidePullRequest")
                }
              />
            </Show>
          </div>
        </div>
      </section>
    </Show>
  );
}

export function ReviewChecksDisclosure(props: {
  delivery: ChangeGuideDelivery | undefined;
  requirement: RequirementContent | undefined;
  canDevelop?: boolean | undefined;
}) {
  const criteria = useCriteria(props);
  const needsAttention = createMemo(() => {
    const d = props.delivery;
    return Boolean(
      d &&
        ((d.reviewFindings ?? []).some((f) => f.severity === "blocking") ||
          criteria().some((c) => c.status === "failed") ||
          d.verificationState === "failed" ||
          d.reviewState === "failed" ||
          d.reviewState === "changes-requested"),
    );
  });
  const [manualTab, setManualTab] = createSignal<CodeChecksDrawerTab | null | undefined>(undefined);
  const activeTab = () =>
    manualTab() !== undefined ? manualTab() : needsAttention() ? "ci" : null;
  return (
    <Show when={props.delivery}>
      {(delivery) => (
        <div class="mb-4 grid gap-3">
          <CodeChecksStrip
            delivery={delivery()}
            requirement={props.requirement}
            canDevelop={props.canDevelop}
            activeDrawer={activeTab()}
            onToggleDrawer={(tab) => setManualTab(activeTab() === tab ? null : tab)}
          />
          <Show when={activeTab()}>
            {(tab) => (
              <div class="border-b border-line-subtle pb-3 text-xs">
                <ChecksContent
                  tab={tab()}
                  delivery={delivery()}
                  criteria={criteria()}
                  canDevelop={props.canDevelop}
                  showFindings
                />
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}

export function CodeChecksDrawer(props: {
  tab: CodeChecksDrawerTab;
  delivery: ChangeGuideDelivery | undefined;
  requirement: RequirementContent | undefined;
  onSelectTab(tab: CodeChecksDrawerTab): void;
  onClose(): void;
}) {
  let panel: HTMLElement | undefined;
  const criteria = useCriteria(props);
  onSettled(() => {
    if (!panel?.isConnected) return;
    const element = panel;
    return bindLayer(element, {
      contains: () => true,
      onDismiss: (reason) => {
        if (
          reason === "escape-key" &&
          element.closest(".workspace-window")?.contains(document.activeElement)
        )
          props.onClose();
      },
    });
  });
  return (
    <aside
      ref={panel}
      tabindex="-1"
      class="code-checks-drawer flex min-h-0 flex-col border-s border-line-subtle bg-subpane outline-none"
      aria-label={t("workspace.codeChecksAria")}
    >
      <header class="flex items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <ToggleGroup
          class="inline-flex items-center gap-0.5"
          deselectable={false}
          value={[props.tab]}
          onValueChange={(v) => {
            if (v[0]) props.onSelectTab(v[0] as CodeChecksDrawerTab);
          }}
        >
          <Toggle value="ci" class={DRAWER_TAB}>
            {t("workspace.codeDrawerTabChecks")}
          </Toggle>
          <Show when={criteria().length > 0}>
            <Toggle value="criteria" class={DRAWER_TAB}>
              {t("workspace.codeDrawerTabCriteria")}
            </Toggle>
          </Show>
        </ToggleGroup>
        <Button
          variant="icon"
          size="xs"
          class="rounded-pill"
          aria-label={t("workspace.codeDrawerClose")}
          title={t("workspace.codeDrawerClose")}
          onClick={() => props.onClose()}
        >
          <Icon name="close" />
        </Button>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        <ChecksContent tab={props.tab} delivery={props.delivery} criteria={criteria()} showHeader />
      </div>
    </aside>
  );
}
