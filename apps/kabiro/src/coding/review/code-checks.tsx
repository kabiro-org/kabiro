import { createMemo, createSignal, For, Show } from "solid-js";
import { isSafetyProofUnproven, type ReviewSafetyProof } from "#domain/review";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { forgejoSsoURL } from "../../shared/source-review";
import type { ChangeCodeDiff, DeliveryView } from "../delivery/contracts";
import type { ReviewCriterionItem } from "./panel-state";

export type ChangeGuideDelivery = DeliveryView;
export type CodeChecksDrawerTab = "ci" | "criteria" | "safety";

const MARK: Record<string, string> = {
  success: "✓ text-success",
  passed: "✓ text-success",
  failure: "✕ text-danger",
  failed: "! text-danger",
  cancelled: "– text-ink-faint",
  skipped: "○ text-ink-faint",
  pending: "● text-river-deep",
  unverified: "○ text-ink-muted",
  unknown: "○ text-ink-muted",
};
const DOT = {
  passed: "bg-success",
  failed: "bg-danger",
  running: "bg-river-deep animate-pulse",
  neutral: "bg-ink-faint",
} as const;
const TAB =
  "cursor-pointer rounded-pill border-0 bg-transparent px-2.5 py-1 text-xs font-medium text-ink-muted hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink";
const BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2 py-0.5 text-xs font-medium hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]";
const LIST = "m-0 grid list-none divide-y divide-line-subtle/60 p-0";

const ExtLink = (p: { href?: string | undefined; label: string }) => (
  <Show when={p.href}>
    {(href) => (
      <a
        class="px-2 font-mono text-[11px] text-ink-muted no-underline hover:text-ink"
        href={href()}
        target="_blank"
        rel="noopener noreferrer"
      >
        {p.label} ↗
      </a>
    )}
  </Show>
);

const StatusGlyph = (p: { status: string }) => {
  const parts = () => (MARK[p.status] ?? "○ text-ink-muted").split(" ");
  return (
    <span class={`font-mono text-[11px] font-semibold ${parts()[1]}`} aria-hidden="true">
      {parts()[0]}
    </span>
  );
};

function ciBadge(d: DeliveryView | undefined): { label: string; tone: keyof typeof DOT } {
  const [st, jobs] = [d?.verificationState, d?.verificationJobs ?? []];
  const failed = jobs.filter((j) => j.status === "failure").length;
  if (st === "failed" || failed > 0)
    return {
      label: failed
        ? formatPlural(failed, {
            one: "workspace.codeChecksFailedJobsOne",
            other: "workspace.codeChecksFailedJobsOther",
          })
        : t("workspace.guideBadgeCiFailed"),
      tone: "failed",
    };
  if (st === "running" || st === "pending")
    return { label: t("workspace.guideBadgeRunningCi"), tone: "running" };
  if (st === "succeeded")
    return {
      label: jobs.length
        ? formatPlural(jobs.length, {
            one: "workspace.codeChecksPassedJobsOne",
            other: "workspace.codeChecksPassedJobsOther",
          })
        : t("workspace.guideBadgeCiPassed"),
      tone: "passed",
    };
  return d?.reviewState === "passed"
    ? { label: t("workspace.guideBadgeReviewPassed"), tone: "passed" }
    : { label: t("workspace.guideBadgeInProgress"), tone: "neutral" };
}

type SafetyMergeVerdict = "safe" | "caution" | "unverified";
type RiskLevel = "low" | "medium" | "high";

function safetyMergeVerdict(proof: ReviewSafetyProof): SafetyMergeVerdict {
  if (isSafetyProofUnproven(proof)) return "unverified";
  if (proof.risks.some((r) => r.impact === "high" || r.likelihood === "high")) return "caution";
  return "safe";
}

function safetyStripLabel(proof: ReviewSafetyProof): string {
  const verdict = safetyMergeVerdict(proof);
  if (verdict === "unverified") return t("workspace.safetyMergeNeedsCheck");
  if (verdict === "caution") return t("workspace.safetyMergeCaution");
  if (proof.risks.length > 0) {
    return formatPlural(proof.risks.length, {
      one: "workspace.safetyMergeSafeWithNotesOne",
      other: "workspace.safetyMergeSafeWithNotesOther",
    });
  }
  return t("workspace.safetyMergeSafe");
}

function riskSeverity(risk: ReviewSafetyProof["risks"][number]): RiskLevel {
  if (risk.impact === "high" || risk.likelihood === "high") return "high";
  if (risk.impact === "medium" || risk.likelihood === "medium") return "medium";
  return "low";
}

const RISK_LABEL = {
  low: "workspace.safetyRiskLow",
  medium: "workspace.safetyRiskMedium",
  high: "workspace.safetyRiskHigh",
} as const;

function SafetyProofBody(props: { proof: ReviewSafetyProof; canDevelop?: boolean | undefined }) {
  const verdict = () => safetyMergeVerdict(props.proof);
  const hasRisks = () => props.proof.risks.length > 0;
  return (
    <div class="grid gap-3.5 text-xs">
      <div class="grid gap-1.5">
        <div class="flex flex-wrap items-center gap-2">
          <span
            class={`inline-flex items-center gap-1 rounded-pill px-2 py-0.5 text-[11px] font-medium ${verdict() === "safe" ? "bg-[color-mix(in_srgb,var(--color-success)_13%,transparent)] text-success" : "bg-warning-soft text-warning"}`}
          >
            <Show when={verdict() === "safe"}>
              <span aria-hidden="true">✓</span>
            </Show>
            {verdict() === "safe"
              ? t("workspace.safetyMergeSafe")
              : verdict() === "caution"
                ? t("workspace.safetyMergeCaution")
                : t("workspace.safetyMergeNeedsCheck")}
          </span>
        </div>
        <strong class="text-[13px] font-semibold leading-snug text-ink">{props.proof.fact}</strong>
        <p class="m-0 leading-relaxed text-ink-muted">{props.proof.proof}</p>
        <Show when={verdict() === "unverified"}>
          <p class="m-0 leading-relaxed text-warning">{t("workspace.safetyMergeUnverifiedNote")}</p>
        </Show>
      </div>

      <Show when={hasRisks()}>
        <div class="grid gap-1.5 border-t border-line-subtle pt-3">
          <span class="text-[11px] font-medium text-ink-muted">
            {verdict() === "safe"
              ? t("workspace.safetyNotesHeading")
              : t("workspace.safetyWatchHeading")}
          </span>
          <ul class={LIST}>
            <For each={props.proof.risks} keyed={(r) => `${r.path}:${r.line ?? ""}:${r.title}`}>
              {(risk) => {
                const level = () => riskSeverity(risk());
                return (
                  <li class="grid gap-1 py-2 first:pt-0 last:pb-0">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <strong class="font-medium text-ink">{risk().title}</strong>
                      <span
                        class={`rounded-pill px-2 py-0.5 text-[10.5px] font-medium ${level() === "high" ? "bg-danger-surface text-danger" : level() === "medium" ? "bg-warning-soft text-warning" : "bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] text-ink-muted"}`}
                      >
                        {t(RISK_LABEL[level()])}
                      </span>
                    </div>
                    <p class="m-0 leading-relaxed text-ink-soft">{risk().detail}</p>
                    <Show when={risk().check}>
                      {(chk) => (
                        <p class="m-0 text-[11px] text-ink-muted">
                          <span class="font-medium text-ink-soft">
                            {t("workspace.guideCheckLabel")}
                          </span>{" "}
                          {chk()}
                        </p>
                      )}
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </div>
      </Show>

      <Show when={props.proof.cleared.length > 0}>
        <div class="grid gap-1.5 border-t border-line-subtle pt-3">
          <span class="text-[11px] font-medium text-ink-muted">
            {t("workspace.safetyCheckedHeading")}
          </span>
          <ul class="m-0 grid list-none gap-1 p-0">
            <For each={props.proof.cleared} keyed={(c) => c}>
              {(item) => (
                <li class="flex items-start gap-1.5 text-ink-soft">
                  <span class="mt-0.5 font-mono text-[11px] text-success" aria-hidden="true">
                    ✓
                  </span>
                  <span>{item()}</span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>

      <Show when={props.canDevelop !== false}>
        <div class="border-t border-line-subtle pt-2">
          <Collapsible>
            <CollapsibleTrigger class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-faint hover:text-ink-muted">
              {t("workspace.safetyTechnicalDetails")}
            </CollapsibleTrigger>
            <CollapsiblePanel class="mt-1.5 grid gap-1 font-mono text-[11px] text-ink-muted">
              <span>{t("workspace.safetyProofDepth", { level: props.proof.level })}</span>
              <For
                each={props.proof.risks}
                keyed={(r) => `tech:${r.path}:${r.line ?? ""}:${r.title}`}
              >
                {(risk) => (
                  <span>
                    {risk().path}
                    {risk().line ? `:${risk().line}` : ""}
                  </span>
                )}
              </For>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      </Show>
    </div>
  );
}

function ChecksBody(props: {
  tab: CodeChecksDrawerTab;
  delivery: DeliveryView | undefined;
  criteria: readonly ReviewCriterionItem[];
  showFindings?: boolean;
  canDevelop?: boolean | undefined;
  onOpenSpec?: (() => void) | undefined;
}) {
  return (
    <Show
      when={props.tab !== "safety"}
      fallback={
        <Show when={props.delivery?.reviewSafetyProof}>
          {(proof) => <SafetyProofBody proof={proof()} canDevelop={props.canDevelop} />}
        </Show>
      }
    >
      <Show
        when={props.tab !== "criteria"}
        fallback={
          <div class="grid gap-2.5">
            <ul class={LIST}>
              <For each={props.criteria} keyed={(i) => i.index}>
                {(item) => (
                  <li class="grid grid-cols-[18px_minmax(0,1fr)] items-start gap-2 py-2 text-xs first:pt-0">
                    <StatusGlyph status={item().status} />
                    <div class="grid min-w-0 gap-1">
                      <span class="text-ink">{item().text}</span>
                      {item().evidence && (
                        <Collapsible>
                          <CollapsibleTrigger class="cursor-pointer text-[11px] font-medium text-ink-faint hover:text-ink-muted">
                            {t("workspace.guideEvidence")}
                          </CollapsibleTrigger>
                          <CollapsiblePanel>
                            <p class="m-0 mt-1 rounded-md bg-subpane px-2.5 py-1.5 text-[11.5px] text-ink-muted">
                              {item().evidence}
                            </p>
                          </CollapsiblePanel>
                        </Collapsible>
                      )}
                    </div>
                  </li>
                )}
              </For>
            </ul>
            <Show when={props.onOpenSpec}>
              <div class="flex justify-end border-t border-line-subtle pt-2">
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                  onClick={() => props.onOpenSpec?.()}
                >
                  {t("tickets.chapterProduct")} →
                </button>
              </div>
            </Show>
          </div>
        }
      >
        <div class="grid gap-2.5">
          {(props.delivery?.verificationJobs?.length ?? 0) > 0 && (
            <ul class={LIST}>
              <For each={props.delivery?.verificationJobs ?? []} keyed={(j) => j.id}>
                {(job) => (
                  <li class="py-2 first:pt-0">
                    <Collapsible defaultOpen={job().status === "failure"}>
                      <CollapsibleTrigger
                        class="flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs"
                        disabled={!job().steps.length && !job().failureOutput}
                      >
                        <StatusGlyph status={job().status} />
                        <span class="min-w-0 flex-1 truncate font-medium text-ink">
                          {job().name}
                        </span>
                        {job().failedStepName && (
                          <span class="truncate font-mono text-[11px] text-ink-muted">
                            {job().failedStepName}
                          </span>
                        )}
                      </CollapsibleTrigger>
                      {(job().steps.length > 0 || job().failureOutput) && (
                        <CollapsiblePanel class="mt-2 grid gap-2 ps-5">
                          <ol class="m-0 grid list-none gap-1 p-0">
                            <For each={job().steps} keyed={(s) => `${s.number}:${s.name}`}>
                              {(s) => (
                                <li class="flex items-center gap-2 text-[11.5px] text-ink-muted">
                                  <StatusGlyph status={s().status} />
                                  <span>{s().name}</span>
                                </li>
                              )}
                            </For>
                          </ol>
                          {job().failureOutput && (
                            <pre class="m-0 max-h-60 overflow-auto whitespace-pre-wrap rounded-md border border-line-subtle px-3 py-2 font-mono text-[11px] text-ink-soft">
                              {job().failureOutput}
                            </pre>
                          )}
                        </CollapsiblePanel>
                      )}
                    </Collapsible>
                  </li>
                )}
              </For>
            </ul>
          )}
          {props.delivery?.verificationSummary && (
            <p class="m-0 text-xs text-ink-muted">{props.delivery.verificationSummary}</p>
          )}
          {props.showFindings && (props.delivery?.reviewFindings?.length ?? 0) > 0 && (
            <ul class={LIST}>
              <For
                each={props.delivery?.reviewFindings ?? []}
                keyed={(f) => `${f.severity}:${f.title}:${f.path ?? ""}:${f.line ?? ""}`}
              >
                {(f) => (
                  <li class="grid gap-1 py-2 text-xs">
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        class={`rounded-xs px-1.5 py-0.5 font-mono text-[10px] uppercase ${f().severity === "blocking" ? "bg-danger-surface text-danger" : "bg-subpane text-ink-muted"}`}
                      >
                        {t(
                          f().severity === "blocking"
                            ? "workspace.guideSeverityBlocking"
                            : "workspace.guideSeverityAdvisory",
                        )}
                      </span>
                      <strong class="font-medium text-ink">{f().title}</strong>
                      {props.canDevelop !== false && f().path && (
                        <span class="font-mono text-[11px] text-ink-faint">
                          {f().path}
                          {f().line ? `:${f().line}` : ""}
                        </span>
                      )}
                    </div>
                    <p class="m-0 text-ink-soft">{f().explanation}</p>
                    {f().reproduction && (
                      <p class="m-0 text-ink-muted">
                        <strong>{t("workspace.guideCheckLabel")}</strong> {f().reproduction}
                      </p>
                    )}
                  </li>
                )}
              </For>
            </ul>
          )}
          <Show when={props.canDevelop !== false && forgejoSsoURL(props.delivery?.actionRunUrl)}>
            {(href) => (
              <div class="flex justify-end border-t border-line-subtle pt-2">
                <a
                  class="text-xs font-medium text-ink-muted no-underline hover:text-ink"
                  href={href()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t("common.viewCiLogs")} ↗
                </a>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </Show>
  );
}

export function CodeChecksStrip(props: {
  delivery: DeliveryView | undefined;
  criteria?: readonly ReviewCriterionItem[] | undefined;
  canDevelop?: boolean | undefined;
  diffMeta?:
    | Pick<
        ChangeCodeDiff,
        "totalAdditions" | "totalDeletions" | "pullRequestNumber" | "pullRequestUrl"
      >
    | undefined;
  activeDrawer?: CodeChecksDrawerTab | null | undefined;
  onToggleDrawer?: ((tab: CodeChecksDrawerTab) => void) | undefined;
}) {
  const badge = createMemo(() => ciBadge(props.delivery));
  const criteria = () => props.criteria ?? [];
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
    <Show when={Boolean(hasChecks() || props.diffMeta)}>
      <section class="border-b border-line-subtle" aria-label={t("workspace.codeChecksAria")}>
        <div class="flex min-h-9 flex-wrap items-center justify-between gap-2 pb-2 text-xs">
          <div class="flex flex-wrap items-center gap-1.5">
            {hasChecks() && props.delivery && (
              <>
                <button
                  type="button"
                  class={`${BTN} ${badge().tone === "failed" ? "text-danger" : "text-ink-muted hover:text-ink"}`}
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
                  <Show when={badge().tone !== "passed"}>
                    <span class={`size-1.5 rounded-full ${DOT[badge().tone]}`} aria-hidden="true" />
                  </Show>
                  {badge().label}
                </button>
                {criteria().length > 0 && (
                  <button
                    type="button"
                    class={`${BTN} text-ink-muted hover:text-ink`}
                    aria-expanded={props.activeDrawer === "criteria" ? "true" : "false"}
                    onClick={() => props.onToggleDrawer?.("criteria")}
                  >
                    {t("workspace.guideCriteriaVerified", {
                      passed: criteria().filter((c) => c.status === "passed").length,
                      total: criteria().length,
                    })}
                  </button>
                )}
                <Show when={props.delivery.reviewSafetyProof}>
                  {(proof) => {
                    const verdict = () => safetyMergeVerdict(proof());
                    return (
                      <button
                        type="button"
                        class={`${BTN} ${verdict() === "safe" ? "text-ink-muted hover:text-ink" : "text-warning"}`}
                        aria-expanded={props.activeDrawer === "safety" ? "true" : "false"}
                        onClick={() => props.onToggleDrawer?.("safety")}
                      >
                        <Show when={verdict() !== "safe"}>
                          <span
                            class="size-1.5 flex-none rounded-full bg-warning"
                            aria-hidden="true"
                          />
                        </Show>
                        <span>{safetyStripLabel(proof())}</span>
                      </button>
                    );
                  }}
                </Show>
              </>
            )}
            {props.diffMeta && (
              <span class="hidden items-center gap-1.5 font-mono text-[11px] tabular-nums sm:inline-flex">
                <span class="text-success">+{props.diffMeta.totalAdditions}</span>
                <span class="text-danger">-{props.diffMeta.totalDeletions}</span>
              </span>
            )}
          </div>
          {props.canDevelop !== false && (
            <div class="flex items-center gap-1.5">
              <ExtLink
                href={
                  hasCiDetail() && props.onToggleDrawer
                    ? undefined
                    : forgejoSsoURL(props.delivery?.actionRunUrl)
                }
                label={t("common.viewCiLogs")}
              />
              <ExtLink
                href={forgejoSsoURL(
                  props.delivery?.pullRequestUrl ?? props.diffMeta?.pullRequestUrl,
                )}
                label={
                  prNumber()
                    ? t("workspace.guidePullRequestNumber", { number: prNumber() })
                    : t("workspace.guidePullRequest")
                }
              />
            </div>
          )}
        </div>
      </section>
    </Show>
  );
}

function InlineChecksPopoverStrip(props: {
  delivery: DeliveryView;
  criteria: readonly ReviewCriterionItem[];
  canDevelop?: boolean | undefined;
  onOpenSpec?: (() => void) | undefined;
}) {
  const badge = createMemo(() => ciBadge(props.delivery));
  const [openTab, setOpenTab] = createSignal<CodeChecksDrawerTab | null>(null);
  const hasCiDetail = () =>
    Boolean(
      props.delivery.verificationJobs?.length ||
        props.delivery.verificationSummary ||
        props.delivery.reviewSummary ||
        props.delivery.reviewFindings?.length,
    );
  const prNumber = () => props.delivery.pullRequestNumber;
  return (
    <section class="mb-2 border-b border-line-subtle" aria-label={t("workspace.codeChecksAria")}>
      <div class="flex min-h-8 flex-wrap items-center justify-between gap-2 pb-1.5 text-xs">
        <div class="flex flex-wrap items-center gap-1.5">
          <Popover
            open={openTab() === "ci"}
            onOpenChange={(v) => setOpenTab(v ? "ci" : openTab() === "ci" ? null : openTab())}
          >
            <PopoverTrigger
              class={`${BTN} ${badge().tone === "failed" ? "text-danger" : "text-ink-muted hover:text-ink"}`}
              disabled={!hasCiDetail()}
            >
              <Show when={badge().tone !== "passed"}>
                <span class={`size-1.5 rounded-full ${DOT[badge().tone]}`} aria-hidden="true" />
              </Show>
              {badge().label}
            </PopoverTrigger>
            <PopoverContent
              side="bottom"
              align="start"
              class="w-[min(30rem,calc(100vw-24px))] rounded-menu p-3.5 text-ink"
            >
              <ChecksBody
                tab="ci"
                delivery={props.delivery}
                criteria={props.criteria}
                canDevelop={props.canDevelop}
                showFindings
              />
            </PopoverContent>
          </Popover>

          <Show when={props.criteria.length > 0}>
            <Popover
              open={openTab() === "criteria"}
              onOpenChange={(v) =>
                setOpenTab(v ? "criteria" : openTab() === "criteria" ? null : openTab())
              }
            >
              <PopoverTrigger class={`${BTN} text-ink-muted hover:text-ink`}>
                {t("workspace.guideCriteriaVerified", {
                  passed: props.criteria.filter((c) => c.status === "passed").length,
                  total: props.criteria.length,
                })}
              </PopoverTrigger>
              <PopoverContent
                side="bottom"
                align="start"
                class="w-[min(30rem,calc(100vw-24px))] rounded-menu p-3.5 text-ink"
              >
                <ChecksBody
                  tab="criteria"
                  delivery={props.delivery}
                  criteria={props.criteria}
                  canDevelop={props.canDevelop}
                  onOpenSpec={() => {
                    setOpenTab(null);
                    props.onOpenSpec?.();
                  }}
                />
              </PopoverContent>
            </Popover>
          </Show>

          <Show when={props.delivery.reviewSafetyProof}>
            {(proof) => {
              const verdict = () => safetyMergeVerdict(proof());
              return (
                <Popover
                  open={openTab() === "safety"}
                  onOpenChange={(v) =>
                    setOpenTab(v ? "safety" : openTab() === "safety" ? null : openTab())
                  }
                >
                  <PopoverTrigger
                    class={`${BTN} ${verdict() === "safe" ? "text-ink-muted hover:text-ink" : "text-warning"}`}
                  >
                    <Show when={verdict() !== "safe"}>
                      <span class="size-1.5 flex-none rounded-full bg-warning" aria-hidden="true" />
                    </Show>
                    <span>{safetyStripLabel(proof())}</span>
                  </PopoverTrigger>
                  <PopoverContent
                    side="bottom"
                    align="start"
                    class="w-[min(30rem,calc(100vw-24px))] rounded-menu p-3.5 text-ink"
                  >
                    <ChecksBody
                      tab="safety"
                      delivery={props.delivery}
                      criteria={props.criteria}
                      canDevelop={props.canDevelop}
                    />
                  </PopoverContent>
                </Popover>
              );
            }}
          </Show>
        </div>

        {props.canDevelop !== false && (
          <div class="flex items-center gap-1.5">
            <ExtLink
              href={forgejoSsoURL(props.delivery.pullRequestUrl)}
              label={
                prNumber()
                  ? t("workspace.guidePullRequestNumber", { number: prNumber() })
                  : t("workspace.guidePullRequest")
              }
            />
          </div>
        )}
      </div>
    </section>
  );
}

export function CodeChecksPanel(props: {
  variant: "inline" | "drawer";
  tab?: CodeChecksDrawerTab | undefined;
  delivery: DeliveryView | undefined;
  criteria: readonly ReviewCriterionItem[];
  canDevelop?: boolean | undefined;
  onSelectTab?: ((tab: CodeChecksDrawerTab) => void) | undefined;
  onOpenSpec?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  return (
    <Show
      when={props.variant === "drawer"}
      fallback={
        <Show when={props.delivery}>
          {(delivery) => (
            <InlineChecksPopoverStrip
              delivery={delivery()}
              criteria={props.criteria}
              canDevelop={props.canDevelop}
              onOpenSpec={props.onOpenSpec}
            />
          )}
        </Show>
      }
    >
      <aside
        tabindex="-1"
        class="flex min-h-0 flex-col border-s border-line-subtle bg-subpane outline-none"
        aria-label={t("workspace.codeChecksAria")}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            props.onClose?.();
          }
        }}
      >
        <header class="flex items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
          <ToggleGroup
            class="inline-flex items-center gap-0.5"
            deselectable={false}
            value={[props.tab ?? "ci"]}
            onValueChange={(v) => v[0] && props.onSelectTab?.(v[0] as CodeChecksDrawerTab)}
          >
            <Toggle value="ci" class={TAB}>
              {t("workspace.codeDrawerTabChecks")}
            </Toggle>
            {props.criteria.length > 0 && (
              <Toggle value="criteria" class={TAB}>
                {t("workspace.codeDrawerTabCriteria")}
              </Toggle>
            )}
            {props.delivery?.reviewSafetyProof && (
              <Toggle value="safety" class={TAB}>
                {t("workspace.codeDrawerTabSafety")}
              </Toggle>
            )}
          </ToggleGroup>
          <Button
            variant="icon"
            size="xs"
            class="rounded-pill"
            aria-label={t("workspace.codeDrawerClose")}
            onClick={() => props.onClose?.()}
          >
            <Icon name="close" />
          </Button>
        </header>
        <div class="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
          <ChecksBody
            tab={props.tab ?? "ci"}
            delivery={props.delivery}
            criteria={props.criteria}
            canDevelop={props.canDevelop}
          />
        </div>
      </aside>
    </Show>
  );
}
