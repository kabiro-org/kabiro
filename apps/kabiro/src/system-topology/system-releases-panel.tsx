import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import type { SystemTopologyReleaseSummary } from "#domain/project/system-topology";
import { plainErrorMessage } from "../command-error";
import { formatTime, t } from "../i18n/client";
import { ReleaseSettings } from "../releases/settings";
import {
  listProjectDeployTargets,
  planProjectDeployPromotion,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";

export function SystemReleasesPanel(props: {
  projectID: string;
  headerNav?: JSX.Element | undefined;
  active: boolean;
  onPlanReady?: ((targetID: string) => void) | undefined;
}) {
  const [targets, setTargets] = createSignal<DeployTargetView[]>([]);
  const [promotions, setPromotions] = createSignal<DeployPromotionView[]>([]);
  const [releases, setReleases] = createSignal<SystemTopologyReleaseSummary[]>([]);
  const [planningKey, setPlanningKey] = createSignal<string | null>(null);
  const [error, setError] = createSignal("");

  async function refresh() {
    if (!props.projectID) return;
    setError("");
    try {
      const [deployData, topo] = await Promise.all([
        serverCall(listProjectDeployTargets({ data: [props.projectID] })),
        serverCall(getProjectSystemTopology({ data: [props.projectID] })),
      ]);
      setTargets(deployData.targets);
      setPromotions(deployData.promotions);
      setReleases(topo.releases ?? []);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      if (!id || !active) return;
      void refresh();
    },
  );

  async function planReleaseOnTarget(targetID: string, releaseID: string) {
    const key = `${targetID}:${releaseID}`;
    setPlanningKey(key);
    setError("");
    try {
      await serverCall(
        planProjectDeployPromotion({ data: [props.projectID, targetID, releaseID] }),
      );
      await refresh();
      props.onPlanReady?.(targetID);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setPlanningKey(null);
    }
  }

  const targetNameById = (id: string) =>
    targets().find((tgt) => tgt.id === id)?.name ?? id.slice(0, 8);

  return (
    <div class="flex h-full min-h-0 flex-col bg-window text-ink">
      <header class="flex h-11 flex-none items-center justify-between gap-3 border-b border-line-subtle px-5">
        <div class="flex min-w-0 items-center gap-2.5">
          <Show
            when={props.headerNav}
            fallback={
              <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.systemNavReleases")}
              </h1>
            }
          >
            {props.headerNav}
          </Show>
        </div>
      </header>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="grid w-full">
          <Show when={error()}>
            {(msg) => (
              <div class="border-b border-line-danger bg-danger-surface px-6 py-2.5 text-xs text-danger">
                {msg()}
              </div>
            )}
          </Show>

          {/* Stage Promotion & 1-Click Rollback */}
          <Show when={targets().length > 0 && releases().length > 0}>
            <section class="grid border-b border-line-subtle">
              <div class="px-6 pt-4 pb-2">
                <h2 class="m-0 font-sans text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
                  {t("desktop.systemStagePromotions")}
                </h2>
              </div>
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={releases().slice(0, 8)}>
                  {(rel, idx) => (
                    <div class="flex flex-wrap items-center justify-between gap-3 px-6 py-2.5 text-xs hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                      <div class="flex items-center gap-2.5">
                        <strong class="font-mono text-ink">v{rel.version}</strong>
                        <span class="font-mono text-[11px] text-ink-faint">
                          {rel.commitSha.slice(0, 7)}
                        </span>
                        <span class="text-ink-faint">·</span>
                        <span class="text-ink-muted">{formatTime(rel.publishedAt)}</span>
                      </div>
                      <div class="flex flex-wrap items-center gap-1.5">
                        <For each={targets()}>
                          {(target) => {
                            const isCurrent = () => target.lastReleaseVersion === rel.version;
                            const isRollback = () =>
                              idx() > 0 && Boolean(target.lastReleaseVersion) && !isCurrent();
                            const key = `${target.id}:${rel.id}`;
                            return (
                              <button
                                type="button"
                                disabled={planningKey() === key || isCurrent()}
                                class="cursor-pointer rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-[11px] font-medium text-ink-soft transition-colors hover:border-line-accent hover:text-ink disabled:cursor-default disabled:opacity-50"
                                onClick={() => void planReleaseOnTarget(target.id, rel.id)}
                              >
                                {isCurrent()
                                  ? `${target.name} · live`
                                  : isRollback()
                                    ? t("desktop.systemRollbackTo", { version: rel.version })
                                    : t("desktop.systemPromoteToTarget", { target: target.name })}
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </section>
          </Show>

          {/* Promotion Audit Trail */}
          <Show when={promotions().length > 0}>
            <section class="grid border-b border-line-subtle">
              <div class="px-6 pt-4 pb-2">
                <h2 class="m-0 font-sans text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
                  {t("desktop.systemAuditTrail")}
                </h2>
              </div>
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={promotions().slice(0, 12)}>
                  {(promo) => (
                    <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-2.5 text-xs hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                      <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                        <span
                          class={`size-1.5 flex-none rounded-full ${
                            promo.state === "succeeded"
                              ? "bg-[var(--color-success)]"
                              : promo.state === "plan_ready"
                                ? "bg-river-deep"
                                : promo.state === "uncertain" ||
                                    promo.state === "failed" ||
                                    promo.state === "plan_failed"
                                  ? "bg-[var(--color-danger)]"
                                  : "bg-ink-faint"
                          }`}
                        />
                        <strong class="font-medium text-ink">
                          {targetNameById(promo.targetId)}
                        </strong>
                        <span class="font-mono text-[11px] text-ink-muted">
                          v{promo.releaseVersion}
                        </span>
                        <span class="rounded-pill bg-card-subtle px-2 py-0.5 font-mono text-[10px] text-ink-soft">
                          {promo.state}
                        </span>
                        <Show when={promo.summaryMessage}>
                          <span class="truncate text-ink-muted">{promo.summaryMessage}</span>
                        </Show>
                      </div>
                      <span class="flex-none font-mono text-[11px] tabular-nums text-ink-faint">
                        {formatTime(promo.updatedAt)}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </section>
          </Show>

          {/* Immutable Release Publisher & Access */}
          <div class="px-6 py-5">
            <ReleaseSettings projectID={props.projectID} active={props.active} embedded />
          </div>
        </div>
      </div>
    </div>
  );
}
