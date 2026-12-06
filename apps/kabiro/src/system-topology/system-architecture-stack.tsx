import { For, Show } from "solid-js";
import type { DeployPlanAction, DeployTargetView } from "#domain/project/deploy-targets";
import type { SystemTopologyNode, SystemTopologySnapshot } from "#domain/project/system-topology";
import { ProviderIcon } from "../deploy-targets/provider-icon";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { ArchitectureNodeCard, type CardConnectionChip } from "./topology-node-card";

export type ArchitecturalTier = {
  id: string;
  label: string;
  nodes: SystemTopologyNode[];
};

export type SystemArchitectureStackProps = {
  projectName: string;
  snapshot: SystemTopologySnapshot | null;
  activeTarget: DeployTargetView | undefined;
  architecturalTiers: readonly ArchitecturalTier[];
  filteredNodeCount: number;
  needsOtelWiring: boolean;
  selectedNodeId: string | null;
  focusNodeId: string | null;
  connectedNodeIds: ReadonlySet<string>;
  planActionByNodeId: ReadonlyMap<string, DeployPlanAction>;
  connectionsByNodeId: ReadonlyMap<string, CardConnectionChip[]>;
  onHoverNode: (nodeId: string | null) => void;
  onSelectNode: (node: SystemTopologyNode) => void;
  onApplyWebPostgresStarter: () => void;
  onInstrumentOtel: () => void;
  onOpenSignals: () => void;
};

export type SystemCanvasEmptyStateProps = {
  canManageNav: boolean;
  onApplyWebPostgresStarter: () => void;
  onOpenTargets: () => void;
  onOpenSignals: () => void;
};

export function SystemCanvasEmptyState(props: SystemCanvasEmptyStateProps) {
  return (
    <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
      <div class="flex flex-wrap items-center justify-center gap-2">
        <Button
          type="button"
          class="primary-button h-8 px-3.5 text-xs"
          onClick={() => props.onApplyWebPostgresStarter()}
        >
          <Icon name="plus" />
          <span>{t("desktop.systemStarterWebPostgres")}</span>
        </Button>
        <Show when={props.canManageNav}>
          <Button
            type="button"
            class="quiet-button h-8 px-3 text-xs"
            onClick={() => props.onOpenTargets()}
          >
            <Icon name="cloud" />
            <span>{t("desktop.deployTargetsConnect")}</span>
          </Button>
          <Button
            type="button"
            class="quiet-button h-8 px-3 text-xs"
            onClick={() => props.onOpenSignals()}
          >
            <Icon name="signal" />
            <span>{t("desktop.systemConnectOtel")}</span>
          </Button>
        </Show>
      </div>
    </div>
  );
}

export function SystemArchitectureStack(props: SystemArchitectureStackProps) {
  return (
    <>
      <Show when={(props.snapshot?.summary.openIncidents ?? 0) > 0}>
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line-danger/60 bg-danger-surface/65 px-4 py-2.5 text-xs">
          <div class="flex items-center gap-2 text-danger">
            <span class="size-2 rounded-full bg-[var(--color-danger)]" />
            <strong class="font-medium">
              {props.snapshot?.summary.openIncidents} {t("desktop.systemStatIncidents")}
            </strong>
            <Show when={props.snapshot?.recentIncidents[0]}>
              {(inc) => <span class="truncate text-ink-soft">— {inc().title}</span>}
            </Show>
          </div>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent text-xs font-medium text-danger hover:underline"
            onClick={() => props.onOpenSignals()}
          >
            {t("desktop.systemNavSignals")} →
          </button>
        </div>
      </Show>

      <section class="grid gap-5 rounded-[12px] border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_72%,transparent)] p-5">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3.5 text-xs">
          <div class="flex flex-wrap items-center gap-2.5">
            <Show
              when={props.activeTarget}
              fallback={<span class="font-medium text-ink">{props.projectName}</span>}
            >
              {(tgt) => (
                <>
                  <ProviderIcon provider={tgt().provider} size={16} />
                  <strong class="font-semibold text-ink">{tgt().name}</strong>
                  <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                    {tgt().environment}
                  </span>
                  <Show when={tgt().stackConfig?.["region"]}>
                    {(reg) => <span class="font-mono text-[11px] text-ink-faint">{reg()}</span>}
                  </Show>
                </>
              )}
            </Show>
            <Show when={props.snapshot?.latestRelease}>
              {(rel) => (
                <span class="font-mono text-[11px] text-ink-muted">
                  · v{rel().version} ({rel().commitSha.slice(0, 7)})
                </span>
              )}
            </Show>
          </div>

          <div class="flex flex-wrap items-center gap-2.5 font-mono text-[11px] text-ink-muted">
            <Show when={props.snapshot}>
              {(snap) => (
                <span class="inline-flex items-center gap-1.5 tabular-nums">
                  <span
                    class={`size-1.5 rounded-full ${
                      snap().summary.openIncidents > 0
                        ? "bg-[var(--color-danger)]"
                        : snap().summary.productionTraces > 0
                          ? "bg-[var(--color-success)]"
                          : "bg-ink-faint"
                    }`}
                  />
                  <span>
                    {t("desktop.systemStatsSummary", {
                      nodes: String(props.filteredNodeCount),
                      traces: String(snap().summary.productionTraces),
                    })}
                  </span>
                </span>
              )}
            </Show>
            <Show when={props.needsOtelWiring}>
              <span class="h-3 w-px bg-line-subtle" />
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep shadow-none hover:underline [&_svg]:size-3"
                onClick={() => props.onInstrumentOtel()}
              >
                <Icon name="agent" />
                <span>{t("desktop.systemInstrumentWithAi")}</span>
              </button>
            </Show>
          </div>
        </div>

        <Show
          when={props.architecturalTiers.length > 0}
          fallback={
            <div class="flex flex-wrap items-center justify-between gap-3 py-6 text-xs text-ink-muted">
              <span>{t("desktop.systemEmpty")}</span>
              <Button
                type="button"
                class="quiet-button h-7.5 px-3 text-xs"
                onClick={() => props.onApplyWebPostgresStarter()}
              >
                <Icon name="plus" />
                <span>{t("desktop.systemStarterWebPostgres")}</span>
              </Button>
            </div>
          }
        >
          <div class="grid gap-5">
            <For each={props.architecturalTiers}>
              {(tier, idx) => (
                <div
                  class={
                    idx() > 0 ? "grid gap-2.5 border-t border-line-subtle pt-4" : "grid gap-2.5"
                  }
                >
                  <div class="flex items-center justify-between">
                    <span class="font-mono text-[10.5px] font-semibold tracking-[0.05em] text-ink-faint uppercase">
                      {tier.label}
                    </span>
                    <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                      {tier.nodes.length}
                    </span>
                  </div>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    <For each={tier.nodes}>
                      {(node) => {
                        const isConnected = () =>
                          Boolean(props.focusNodeId && props.connectedNodeIds.has(node.id));
                        return (
                          <ArchitectureNodeCard
                            node={node}
                            selected={props.selectedNodeId === node.id}
                            connectedHighlight={isConnected() && props.selectedNodeId !== node.id}
                            dimmed={Boolean(props.focusNodeId && !isConnected())}
                            planAction={props.planActionByNodeId.get(node.id)}
                            connections={props.connectionsByNodeId.get(node.id) ?? []}
                            onHoverChange={(hovered) => props.onHoverNode(hovered ? node.id : null)}
                            onClick={() => props.onSelectNode(node)}
                          />
                        );
                      }}
                    </For>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>
    </>
  );
}
