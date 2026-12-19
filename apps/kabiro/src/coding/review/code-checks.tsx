import type { JSX } from "@solidjs/web";
import { bindLayer } from "@ui-sdk/core";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { forgejoSsoURL } from "../../shared/source-review";
import type { VerificationJobView } from "../delivery/contracts";
import type { ChangeGuideDelivery } from "./change-guide";
import { buildCriteriaMatrix } from "./panel-state";

export type CodeChecksDrawerTab = "ci" | "criteria";

const CHECK_STATUS_GLYPH: Record<VerificationJobView["status"], { glyph: string; cls: string }> = {
  success: { glyph: "✓", cls: "text-success" },
  failure: { glyph: "✕", cls: "text-danger" },
  cancelled: { glyph: "–", cls: "text-ink-faint" },
  skipped: { glyph: "○", cls: "text-ink-faint" },
  pending: { glyph: "●", cls: "text-river-deep" },
  unknown: { glyph: "○", cls: "text-ink-muted" },
};

const DOT_TONE_CLASS = {
  passed: "bg-success",
  failed: "bg-danger",
  running:
    "bg-river-deep animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none",
  neutral: "bg-ink-faint",
} as const;

function ciBadge(delivery: ChangeGuideDelivery | undefined): {
  label: string;
  tone: "passed" | "failed" | "running" | "neutral";
} {
  const state = delivery?.verificationState;
  const jobs = delivery?.verificationJobs ?? [];
  const failedJobs = jobs.filter((j) => j.status === "failure").length;
  if (state === "failed" || failedJobs > 0) {
    return {
      label:
        failedJobs > 0
          ? formatPlural(failedJobs, {
              one: "workspace.codeChecksFailedJobsOne",
              other: "workspace.codeChecksFailedJobsOther",
            })
          : t("workspace.guideBadgeCiFailed"),
      tone: "failed",
    };
  }
  if (state === "running" || state === "pending") {
    return { label: t("workspace.guideBadgeRunningCi"), tone: "running" };
  }
  if (state === "succeeded") {
    return {
      label:
        jobs.length > 0
          ? formatPlural(jobs.length, {
              one: "workspace.codeChecksPassedJobsOne",
              other: "workspace.codeChecksPassedJobsOther",
            })
          : t("workspace.guideBadgeCiPassed"),
      tone: "passed",
    };
  }
  if (delivery?.reviewState === "passed") {
    return { label: t("workspace.guideBadgeReviewPassed"), tone: "passed" };
  }
  return { label: t("workspace.guideBadgeInProgress"), tone: "neutral" };
}

function VerificationJobRow(props: { job: VerificationJobView }) {
  const [manualOpen, setManualOpen] = createSignal<boolean | undefined>(undefined);
  const hasDetails = () => Boolean(props.job.steps.length > 0 || props.job.failureOutput);
  const open = () => manualOpen() ?? props.job.status === "failure";
  const glyph = () => CHECK_STATUS_GLYPH[props.job.status];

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
              <For each={props.job.steps}>
                {(step) => {
                  const st = () => CHECK_STATUS_GLYPH[step.status];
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
                          step.status === "failure"
                            ? "font-medium text-ink"
                            : step.status === "skipped"
                              ? "text-ink-faint"
                              : "text-ink-muted"
                        }
                      >
                        {step.name}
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

export function CodeChecksStrip(props: {
  delivery: ChangeGuideDelivery | undefined;
  requirement: RequirementContent | undefined;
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
  const jobs = () => props.delivery?.verificationJobs ?? [];
  const criteria = createMemo(() =>
    buildCriteriaMatrix(
      props.requirement?.acceptanceCriteria ?? [],
      props.delivery?.reviewCriteria,
    ),
  );
  const passedCriteria = createMemo(() => criteria().filter((c) => c.status === "passed").length);
  const failedCriteria = createMemo(() => criteria().filter((c) => c.status === "failed").length);
  const hasCiDetail = () =>
    Boolean(
      jobs().length > 0 || props.delivery?.verificationSummary || props.delivery?.reviewSummary,
    );
  const hasChecks = () =>
    Boolean(
      props.delivery &&
        (props.delivery.verificationState ||
          props.delivery.reviewState ||
          props.delivery.actionRunUrl ||
          props.delivery.pullRequestUrl ||
          criteria().length > 0 ||
          jobs().length > 0),
    );
  const hasAny = () => Boolean(hasChecks() || props.diffMeta || props.leading || props.trailing);

  const ciLogsUrl = () =>
    hasCiDetail() && props.onToggleDrawer ? undefined : forgejoSsoURL(props.delivery?.actionRunUrl);
  const prUrl = () =>
    forgejoSsoURL(props.delivery?.pullRequestUrl ?? props.diffMeta?.pullRequestUrl);
  const prNumber = () => props.delivery?.pullRequestNumber ?? props.diffMeta?.pullRequestNumber;

  return (
    <Show when={hasAny()}>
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
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium text-ink shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] disabled:cursor-default disabled:hover:bg-transparent"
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
                <span
                  class={`size-[6px] flex-none rounded-full ${DOT_TONE_CLASS[badge().tone]}`}
                  aria-hidden="true"
                />
                <span>{badge().label}</span>
              </button>

              <Show when={criteria().length > 0}>
                <span class="text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <button
                  type="button"
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-expanded:text-ink"
                  aria-expanded={props.activeDrawer === "criteria" ? "true" : "false"}
                  onClick={() => props.onToggleDrawer?.("criteria")}
                >
                  <span class={failedCriteria() > 0 ? "text-danger" : undefined}>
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
            <Show when={ciLogsUrl()}>
              {(url) => (
                <a
                  class="inline-flex items-center gap-1 rounded-pill px-2 py-0.5 font-mono text-[11px] font-medium text-ink-muted no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                  href={url()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>{t("common.viewCiLogs")}</span>
                  <span aria-hidden="true">↗</span>
                </a>
              )}
            </Show>
            <Show when={prUrl()}>
              {(url) => (
                <a
                  class="inline-flex items-center gap-1 rounded-pill px-2 py-0.5 font-mono text-[11px] font-medium text-ink-muted no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                  href={url()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>
                    {prNumber()
                      ? t("workspace.guidePullRequestNumber", {
                          number: prNumber(),
                        })
                      : t("workspace.guidePullRequest")}
                  </span>
                  <span aria-hidden="true">↗</span>
                </a>
              )}
            </Show>
          </div>
        </div>
      </section>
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
  const jobs = () => props.delivery?.verificationJobs ?? [];
  const criteria = createMemo(() =>
    buildCriteriaMatrix(
      props.requirement?.acceptanceCriteria ?? [],
      props.delivery?.reviewCriteria,
    ),
  );
  const badge = createMemo(() => ciBadge(props.delivery));
  const ciLogsUrl = () => forgejoSsoURL(props.delivery?.actionRunUrl);

  onSettled(() => {
    const element = panel;
    if (!element?.isConnected) return;
    return bindLayer(element, {
      contains: () => true,
      onDismiss: (reason) => {
        if (reason !== "escape-key") return;
        const workspace = element.closest(".workspace-window");
        if (workspace?.contains(document.activeElement)) props.onClose();
      },
    });
  });

  return (
    <aside
      ref={panel}
      tabindex="-1"
      class="code-checks-drawer flex min-h-0 flex-col border-s border-line-subtle bg-panel outline-none"
      aria-label={t("workspace.codeChecksAria")}
    >
      <header class="flex items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <ToggleGroup
          class="inline-flex items-center gap-0.5"
          deselectable={false}
          value={[props.tab]}
          onValueChange={(values) => {
            const next = values[0] as CodeChecksDrawerTab | undefined;
            if (next) props.onSelectTab(next);
          }}
        >
          <Toggle
            value="ci"
            class="cursor-pointer rounded-pill border-0 bg-transparent px-2.5 py-1 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink"
          >
            {t("workspace.codeDrawerTabChecks")}
          </Toggle>
          <Show when={criteria().length > 0}>
            <Toggle
              value="criteria"
              class="cursor-pointer rounded-pill border-0 bg-transparent px-2.5 py-1 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink"
            >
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
        <Switch>
          <Match when={props.tab === "ci"}>
            <div class="grid gap-3">
              <div class="flex items-center justify-between gap-2 text-xs">
                <span class="inline-flex items-center gap-1.5 font-medium text-ink">
                  <span
                    class={`size-[6px] flex-none rounded-full ${DOT_TONE_CLASS[badge().tone]}`}
                    aria-hidden="true"
                  />
                  <span>{badge().label}</span>
                </span>
                <Show when={ciLogsUrl()}>
                  {(url) => (
                    <a
                      class="inline-flex items-center gap-1 rounded-pill px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                      href={url()}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{t("common.viewCiLogs")}</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                  )}
                </Show>
              </div>

              <Show when={jobs().length > 0}>
                <ul class="m-0 grid list-none divide-y divide-line-subtle/60 border-t border-line-subtle/70 pt-2.5 p-0">
                  <For each={jobs()}>{(job) => <VerificationJobRow job={job} />}</For>
                </ul>
              </Show>

              <Show when={props.delivery?.verificationSummary}>
                {(summary) => (
                  <p class="m-0 border-t border-line-subtle/70 pt-2.5 text-xs leading-[1.55] text-ink-muted [overflow-wrap:anywhere]">
                    {summary()}
                  </p>
                )}
              </Show>
            </div>
          </Match>

          <Match when={props.tab === "criteria"}>
            <ul class="m-0 grid list-none divide-y divide-line-subtle/60 p-0">
              <For each={criteria()} keyed={(item) => item.index}>
                {(item) => (
                  <li
                    class="group/criterion grid grid-cols-[18px_minmax(0,1fr)] items-start gap-2 py-2.5 first:pt-0 last:pb-0 text-xs"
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
      </div>
    </aside>
  );
}
