import { For, Show } from "solid-js";
import {
  canApplyPromotion,
  type DeployPromotionView,
  type DeployTargetView,
  isDryRunPromotion,
} from "#domain/project/deploy-targets";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";

function safeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Calm inline Linear/Vercel promotion bar rendered cleanly inside the Ops Center
 * (never floating over cards). Diff resources and runner logs expand on click
 * or automatically while a live plan/deploy is streaming.
 */
export function PromotionDock(props: {
  target: DeployTargetView;
  promotion: DeployPromotionView;
  canManageTargets: boolean;
  runnerConfigured: boolean;
  planning: boolean;
  applying: boolean;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onCloseDetails: () => void;
  onReplan: () => void;
  onReconcile: () => void;
  onCancelPlan: () => void;
  onApproveAndApply: () => void;
  onModelWithAi?: (() => void) | undefined;
}) {
  const canApproveRole = () => props.target.environment !== "production" || props.canManageTargets;
  const isDryRun = () => isDryRunPromotion(props.promotion);
  const isApplicable = () => canApplyPromotion(props.promotion, props.runnerConfigured);
  const isInFlight = () =>
    props.promotion.state === "planning" || props.promotion.state === "applying";
  const isErrorState = () =>
    props.promotion.state === "plan_failed" ||
    props.promotion.state === "failed" ||
    props.promotion.state === "uncertain";
  const hasDetails = () =>
    Boolean((props.promotion.plan?.resources.length ?? 0) > 0 || props.promotion.logs);
  const primaryLiveUrl = () => safeHttpUrl(props.promotion.liveUrls[0] ?? props.target.liveUrls[0]);
  const showExpanded = () =>
    (props.detailsOpen || (isInFlight() && Boolean(props.promotion.logs))) && hasDetails();

  return (
    <section
      data-canvas-dock="true"
      class="overflow-hidden rounded-[10px] border border-line-subtle bg-card text-xs"
    >
      <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
        <div class="flex min-w-0 flex-wrap items-center gap-2.5">
          <span
            class={`size-2 flex-none rounded-full ${
              isErrorState()
                ? "bg-[var(--color-danger)]"
                : isInFlight()
                  ? "animate-pulse bg-river-deep"
                  : props.promotion.state === "plan_ready"
                    ? "bg-river-deep"
                    : "bg-[var(--color-success)]"
            }`}
          />

          <Show when={props.promotion.state === "plan_ready" && props.promotion.plan}>
            {(plan) => (
              <button
                type="button"
                aria-expanded={showExpanded() ? "true" : "false"}
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-[5px] border-0 bg-code px-2 py-0.5 font-mono text-[11px] font-medium text-ink shadow-none transition-opacity hover:opacity-85"
                onClick={() => props.onToggleDetails()}
              >
                <Show when={plan().summary.create > 0}>
                  <span class="text-[var(--color-success)]">+{plan().summary.create}</span>
                </Show>
                <Show when={plan().summary.update > 0}>
                  <span class="text-river-deep">~{plan().summary.update}</span>
                </Show>
                <Show when={plan().summary.replace > 0}>
                  <span class="text-warning">↻{plan().summary.replace}</span>
                </Show>
                <Show when={plan().summary.delete > 0}>
                  <span class="text-danger">-{plan().summary.delete}</span>
                </Show>
                <Show
                  when={
                    plan().summary.create === 0 &&
                    plan().summary.update === 0 &&
                    plan().summary.replace === 0 &&
                    plan().summary.delete === 0
                  }
                >
                  <span class="text-ink-muted">0 changes</span>
                </Show>
              </button>
            )}
          </Show>

          <Show when={isDryRun() && props.promotion.state === "plan_ready"}>
            <span class="rounded-pill bg-card-subtle px-2 py-0.5 font-mono text-[10px] font-medium text-ink-muted">
              {t("desktop.deployTargetsDryRunBadge")}
            </span>
          </Show>

          <Show when={props.promotion.plan?.driftDetected}>
            <span class="rounded-pill bg-warning-surface px-2 py-0.5 font-mono text-[10px] font-medium text-warning">
              {t("desktop.deployTargetsDriftDetected")}
            </span>
          </Show>

          <span class="truncate text-ink-soft">
            {props.promotion.summaryMessage ||
              (props.promotion.state === "applying"
                ? t("desktop.deployTargetsApplying")
                : t("desktop.deployTargetsPlanning"))}
          </span>
        </div>

        <div class="flex flex-none items-center gap-2">
          <Show when={hasDetails()}>
            <button
              type="button"
              aria-expanded={showExpanded() ? "true" : "false"}
              class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink"
              onClick={() => props.onToggleDetails()}
            >
              {showExpanded()
                ? t("desktop.deployWizardSetupHide")
                : isInFlight()
                  ? t("desktop.deployTargetsLiveLogs")
                  : t("desktop.deployTargetsDetails")}
            </button>
          </Show>

          <Show when={props.promotion.state === "succeeded" && primaryLiveUrl()}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex h-7 items-center gap-1 rounded-[6px] bg-success-surface px-2.5 font-mono text-[11px] font-medium text-[var(--color-success)] no-underline hover:opacity-85"
              >
                <span>{t("desktop.deployTargetsVisitLive")}</span>
                <span>↗</span>
              </a>
            )}
          </Show>

          <Show when={isErrorState()}>
            <button
              type="button"
              class="quiet-button h-7 px-2.5 text-xs"
              disabled={props.planning}
              onClick={() =>
                props.promotion.state === "uncertain" ? props.onReconcile() : props.onReplan()
              }
            >
              {t("desktop.deployTargetsReplan")}
            </button>
          </Show>

          <Show when={props.promotion.state === "plan_ready"}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink disabled:opacity-45"
              disabled={props.planning || props.applying}
              onClick={() => props.onReplan()}
            >
              {t("desktop.deployTargetsReplan")}
            </button>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-faint shadow-none hover:text-danger disabled:opacity-45"
              disabled={props.planning || props.applying}
              onClick={() => props.onCancelPlan()}
            >
              {t("desktop.deployTargetsCancelPlan")}
            </button>

            <Show when={isApplicable()}>
              <Button
                type="button"
                class="primary-button h-7 px-3 text-xs"
                disabled={props.applying || !canApproveRole()}
                title={
                  !canApproveRole() ? t("desktop.deployTargetsProdManagerRequired") : undefined
                }
                onClick={() => props.onApproveAndApply()}
              >
                <Icon name="check" />
                <span>
                  {props.applying
                    ? t("desktop.deployTargetsApplying")
                    : t("desktop.deployTargetsApproveApply", {
                        version: `v${props.promotion.releaseVersion}`,
                      })}
                </span>
              </Button>
            </Show>
          </Show>
        </div>
      </div>

      {/* Collapsible Resource Diff & Live Runner Logs */}
      <Show when={showExpanded()}>
        <div class="grid gap-3 border-t border-line-subtle bg-window/55 px-4 py-3">
          <Show when={isDryRun() && !isInFlight() && props.onModelWithAi}>
            <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
              <span>{props.promotion.summaryMessage}</span>
              <button
                type="button"
                class="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-accent px-2.5 text-[11px] font-medium text-river-deep shadow-none hover:opacity-90 [&_svg]:size-3"
                onClick={() => props.onModelWithAi?.()}
              >
                <Icon name="agent" />
                <span>{t("desktop.systemModelWithAi")}</span>
              </button>
            </div>
          </Show>

          <Show when={(props.promotion.plan?.resources.length ?? 0) > 0}>
            <div class="divide-y divide-line-subtle rounded-[7px] border border-line-subtle bg-card px-3">
              <For each={props.promotion.plan?.resources ?? []}>
                {(res) => (
                  <div class="flex items-center justify-between gap-3 py-1.5 font-mono text-[11px]">
                    <div class="flex min-w-0 items-center gap-2">
                      <span
                        class={
                          res.action === "create"
                            ? "text-[var(--color-success)]"
                            : res.action === "delete"
                              ? "text-danger"
                              : res.action === "same"
                                ? "text-ink-faint"
                                : "text-river-deep"
                        }
                      >
                        {res.action === "create"
                          ? "+"
                          : res.action === "delete"
                            ? "-"
                            : res.action === "replace"
                              ? "↻"
                              : res.action === "same"
                                ? "="
                                : "~"}
                      </span>
                      <span class="truncate text-ink">{res.name}</span>
                    </div>
                    <span class="truncate text-[10px] text-ink-faint">{res.type}</span>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <Show when={props.promotion.logs}>
            {(logs) => (
              <div class="grid gap-1">
                <span class="font-mono text-[10px] font-medium text-ink-faint uppercase">
                  {isInFlight()
                    ? t("desktop.deployTargetsLiveLogs")
                    : t("desktop.deployTargetsRunnerLogs")}
                </span>
                <pre class="m-0 max-h-48 overflow-auto rounded-[7px] border border-line-subtle bg-code p-2.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                  {logs()}
                </pre>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </section>
  );
}
