import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import type {
  SystemTopologyReleaseSummary,
  SystemTopologySnapshot,
} from "#domain/project/system-topology";
import { plainErrorMessage } from "../command-error";
import { ProviderIcon } from "../deploy-targets/provider-icon";
import { formatTime, t } from "../i18n/client";
import { Icon } from "../icon";
import { ReleaseSettings } from "../releases/settings";
import {
  listProjectDeployTargets,
  planProjectDeployPromotion,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import type { SystemDeployData } from "./system-studio-workspace";

export function SystemReleasesPanel(props: {
  projectID: string;
  headerNav?: JSX.Element | undefined;
  active: boolean;
  sharedTopology?: SystemTopologySnapshot | null | undefined;
  sharedDeployData?: SystemDeployData | null | undefined;
  onRefresh?: (() => Promise<void> | void) | undefined;
  onPlanReady?: ((targetID: string) => void) | undefined;
}) {
  const [localTargets, setLocalTargets] = createSignal<DeployTargetView[]>([]);
  const [localPromotions, setLocalPromotions] = createSignal<DeployPromotionView[]>([]);
  const [localReleases, setLocalReleases] = createSignal<SystemTopologyReleaseSummary[]>([]);
  const [planningKey, setPlanningKey] = createSignal<string | null>(null);
  const [error, setError] = createSignal("");

  const isControlled = () => props.onRefresh !== undefined;
  const targets = createMemo(() =>
    isControlled() ? (props.sharedDeployData?.targets ?? []) : localTargets(),
  );
  const promotions = createMemo(() =>
    isControlled() ? (props.sharedDeployData?.promotions ?? []) : localPromotions(),
  );
  const releases = createMemo(() =>
    isControlled() ? (props.sharedTopology?.releases ?? []) : localReleases(),
  );

  async function refresh() {
    if (!props.projectID) return;
    setError("");
    if (props.onRefresh) {
      await props.onRefresh();
      return;
    }
    try {
      const [deployData, topo] = await Promise.all([
        serverCall(listProjectDeployTargets({ data: [props.projectID] })),
        serverCall(getProjectSystemTopology({ data: [props.projectID] })),
      ]);
      setLocalTargets(deployData.targets);
      setLocalPromotions(deployData.promotions);
      setLocalReleases(topo.releases ?? []);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      if (!id || !active || isControlled()) return;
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

  const targetById = (id: string) => targets().find((tgt) => tgt.id === id);
  const targetNameById = (id: string) => targetById(id)?.name ?? id.slice(0, 8);

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent text-ink">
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
        <button
          type="button"
          class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
          onClick={() => void refresh()}
        >
          <Icon name="refresh" />
          <span>{t("desktop.systemRefresh")}</span>
        </button>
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

          {/* Live Environments Status Strip (1-click Promote Latest & Rollback Previous) */}
          <Show when={targets().length > 0}>
            <section class="grid border-b border-line-subtle">
              <div class="flex items-center justify-between bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-6 py-1.5 font-mono text-[10.5px] font-medium tracking-[0.04em] text-ink-faint uppercase">
                <span>{t("desktop.systemEnvMatrixTitle")}</span>
                <span>{t("desktop.systemNavReleases")}</span>
              </div>
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={targets()}>
                  {(target) => {
                    const latestRel = () => releases()[0];
                    const previousRel = () =>
                      releases().find((r) => r.version !== target.lastReleaseVersion);
                    const needsPromote = () =>
                      Boolean(latestRel() && latestRel()?.version !== target.lastReleaseVersion);
                    const rollbackTarget = () =>
                      target.lastReleaseVersion && previousRel() ? previousRel() : undefined;
                    return (
                      <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                        <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                          <span
                            class={`size-2 flex-none rounded-full ${
                              target.lastDeployedAt ? "bg-[var(--color-success)]" : "bg-ink-faint"
                            }`}
                          />
                          <ProviderIcon provider={target.provider} size={16} />
                          <strong class="text-[13px] font-medium text-ink">{target.name}</strong>
                          <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                            {target.environment}
                          </span>
                          <span class="font-mono text-[11px] text-ink-muted">
                            {target.lastReleaseVersion ? `v${target.lastReleaseVersion}` : "—"}
                          </span>
                          <Show when={target.lastDeployedAt}>
                            {(at) => (
                              <span class="font-mono text-[11px] text-ink-faint">
                                · {formatTime(at())}
                              </span>
                            )}
                          </Show>
                        </div>

                        <div class="flex flex-none items-center gap-2">
                          <Show when={needsPromote() && latestRel()}>
                            {(rel) => (
                              <button
                                type="button"
                                disabled={planningKey() === `${target.id}:${rel().id}`}
                                class="inline-flex h-7 cursor-pointer items-center rounded-[6px] border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink shadow-none transition-colors hover:border-line-strong hover:bg-code disabled:opacity-50"
                                onClick={() => void planReleaseOnTarget(target.id, rel().id)}
                              >
                                {t("desktop.systemPromoteToTarget", {
                                  target: `v${rel().version}`,
                                })}
                              </button>
                            )}
                          </Show>
                          <Show when={rollbackTarget()}>
                            {(rel) => (
                              <button
                                type="button"
                                disabled={planningKey() === `${target.id}:${rel().id}`}
                                class="inline-flex h-7 cursor-pointer items-center rounded-[6px] border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:bg-code hover:text-ink disabled:opacity-50"
                                onClick={() => void planReleaseOnTarget(target.id, rel().id)}
                              >
                                {t("desktop.systemRollbackTo", { version: rel().version })}
                              </button>
                            )}
                          </Show>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </section>
          </Show>

          {/* Compact Release History with Live Chips + On-Demand Target Picker */}
          <Show when={targets().length > 0 && releases().length > 0}>
            <section class="grid border-b border-line-subtle">
              <div class="px-6 pt-4 pb-2">
                <h2 class="m-0 font-sans text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
                  {t("desktop.systemStagePromotions")}
                </h2>
              </div>
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={releases().slice(0, 8)}>
                  {(rel) => {
                    const liveTargets = () =>
                      targets().filter((tgt) => tgt.lastReleaseVersion === rel.version);
                    const promotableTargets = () =>
                      targets().filter((tgt) => tgt.lastReleaseVersion !== rel.version);
                    return (
                      <div class="flex flex-wrap items-center justify-between gap-3 px-6 py-2.5 text-xs hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                        <div class="flex flex-wrap items-center gap-2.5">
                          <strong class="font-mono text-ink">v{rel.version}</strong>
                          <span class="font-mono text-[11px] text-ink-faint">
                            {rel.commitSha.slice(0, 7)}
                          </span>
                          <span class="text-ink-faint">·</span>
                          <span class="text-ink-muted">{formatTime(rel.publishedAt)}</span>
                          <For each={liveTargets()}>
                            {(tgt) => (
                              <span class="inline-flex items-center gap-1 rounded-pill bg-success-surface px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--color-success)]">
                                <span class="size-1.5 rounded-full bg-[var(--color-success)]" />
                                <span>{tgt.name}</span>
                              </span>
                            )}
                          </For>
                        </div>

                        <Show when={promotableTargets().length > 0}>
                          <Menu>
                            <MenuTrigger class="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] border border-line-subtle bg-transparent px-2.5 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-strong hover:bg-code hover:text-ink [&_svg]:size-3">
                              <span>{t("desktop.deployTargetsPlan")}</span>
                              <Icon name="chevron" />
                            </MenuTrigger>
                            <MenuContent align="end" class="w-48">
                              <For each={promotableTargets()}>
                                {(tgt) => (
                                  <MenuItem
                                    value={tgt.id}
                                    disabled={planningKey() === `${tgt.id}:${rel.id}`}
                                    onSelect={() => void planReleaseOnTarget(tgt.id, rel.id)}
                                  >
                                    <span class="inline-flex items-center gap-2">
                                      <ProviderIcon provider={tgt.provider} size={13} />
                                      <span>{tgt.name}</span>
                                    </span>
                                  </MenuItem>
                                )}
                              </For>
                            </MenuContent>
                          </Menu>
                        </Show>
                      </div>
                    );
                  }}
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
                              : promo.state === "plan_ready" ||
                                  promo.state === "planning" ||
                                  promo.state === "applying"
                                ? "bg-river-deep"
                                : promo.state === "uncertain" ||
                                    promo.state === "failed" ||
                                    promo.state === "plan_failed"
                                  ? "bg-[var(--color-danger)]"
                                  : "bg-ink-faint"
                          }`}
                        />
                        <Show when={targetById(promo.targetId)}>
                          {(tgt) => <ProviderIcon provider={tgt().provider} size={14} />}
                        </Show>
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
          <div class="px-6 py-4">
            <ReleaseSettings projectID={props.projectID} active={props.active} embedded />
          </div>
        </div>
      </div>
    </div>
  );
}
