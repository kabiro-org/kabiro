import { For, Show } from "solid-js";
import type { DeployPlanAction } from "#domain/project/deploy-targets";
import type {
  SystemNodeHealth,
  SystemNodeKind,
  SystemTopologyNode,
} from "#domain/project/system-topology";
import { InfraBrandIcon } from "../deploy-targets/provider-icon";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { AgentOrb } from "../project-agents/agent-orb";

export function detectInfraBrand(id: string, label: string): "postgres" | "redis" | null {
  const hay = `${id} ${label}`.toLowerCase();
  if (hay.includes("postgres")) return "postgres";
  if (hay.includes("redis") || hay.includes("valkey")) return "redis";
  return null;
}

export function kindIcon(kind: SystemNodeKind): IconName {
  switch (kind) {
    case "release":
      return "check";
    case "service":
      return "ide";
    case "workflow":
      return "epic";
    case "datastore":
      return "knowledge";
    case "mcp":
      return "link";
    default:
      return "agent";
  }
}

export function kindLabel(kind: SystemNodeKind): string {
  switch (kind) {
    case "release":
      return t("desktop.systemKindRelease");
    case "service":
      return t("desktop.systemKindService");
    case "agent":
      return t("desktop.systemKindAgent");
    case "workflow":
      return t("desktop.systemKindWorkflow");
    case "datastore":
      return t("desktop.systemKindDatastore");
    case "mcp":
      return t("desktop.systemKindMcp");
  }
}

export function healthDotClass(health: SystemNodeHealth): string {
  if (health === "healthy") return "bg-[var(--color-success)]";
  if (health === "error") return "bg-[var(--color-danger)]";
  if (health === "degraded") return "bg-[var(--color-warning)]";
  return "bg-ink-faint";
}

export function healthLabel(health: SystemNodeHealth): string {
  if (health === "healthy") return t("desktop.systemHealthHealthy");
  if (health === "error") return t("desktop.systemHealthError");
  if (health === "degraded") return t("desktop.systemHealthDegraded");
  return t("desktop.systemHealthObserved");
}

export function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

export type CardConnectionChip = {
  targetId: string;
  targetLabel: string;
  detail?: string | undefined;
  inferred?: boolean | undefined;
};

export function ArchitectureNodeCard(props: {
  node: SystemTopologyNode;
  selected: boolean;
  connectedHighlight: boolean;
  dimmed: boolean;
  planAction: DeployPlanAction | undefined;
  connections: readonly CardConnectionChip[];
  onClick: () => void;
  onHoverChange: (hovered: boolean) => void;
}) {
  const isDraft = () => props.node.source === "workspace";
  const brand = () => detectInfraBrand(props.node.id, props.node.label);

  return (
    <button
      type="button"
      data-system-node={props.node.id}
      data-selected={props.selected ? "true" : "false"}
      data-highlighted={props.connectedHighlight ? "true" : "false"}
      data-dimmed={props.dimmed ? "true" : "false"}
      data-draft={isDraft() ? "true" : "false"}
      class={`group flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-[10px] border bg-card p-0 text-left shadow-none transition-[border-color,box-shadow,opacity,background-color] hover:border-line-strong data-[dimmed=true]:opacity-45 data-[highlighted=true]:border-river-deep/55 data-[selected=true]:border-river-deep data-[selected=true]:ring-2 data-[selected=true]:ring-river-deep/20 ${
        isDraft() ? "border-dashed border-line-strong/80" : "border-line-subtle"
      }`}
      onClick={() => props.onClick()}
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}
    >
      <div class="flex min-w-0 items-center justify-between gap-2.5 px-3.5 pt-3 pb-2.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <Show
            when={props.node.kind === "agent"}
            fallback={
              <Show
                when={brand()}
                fallback={
                  <span class="inline-grid size-7 flex-none place-items-center rounded-[7px] bg-code text-ink-soft [&_svg]:size-3.5">
                    <Icon name={kindIcon(props.node.kind)} />
                  </span>
                }
              >
                {(b) => <InfraBrandIcon brand={b()} size={22} />}
              </Show>
            }
          >
            <AgentOrb seed={props.node.label.toLowerCase()} size={24} />
          </Show>
          <div class="grid min-w-0">
            <strong class="truncate text-[13px] font-medium text-ink">{props.node.label}</strong>
            <span class="truncate text-[11px] text-ink-faint">
              {props.node.version || props.node.subtitle || kindLabel(props.node.kind)}
            </span>
          </div>
        </div>

        <div class="flex flex-none items-center gap-2">
          <Show when={props.planAction}>
            {(act) => (
              <span
                data-plan-marker={act()}
                class={`inline-grid size-5 place-items-center rounded-full font-mono text-[11px] font-semibold ${
                  act() === "create"
                    ? "bg-success-surface text-[var(--color-success)]"
                    : act() === "delete"
                      ? "bg-danger-surface text-danger"
                      : "bg-accent text-river-deep"
                }`}
                title={`Planned: ${act()}`}
              >
                {act() === "create"
                  ? "+"
                  : act() === "delete"
                    ? "-"
                    : act() === "replace"
                      ? "↻"
                      : "~"}
              </span>
            )}
          </Show>

          <Show
            when={!isDraft()}
            fallback={
              <span class="rounded-pill bg-card-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
                workspace
              </span>
            }
          >
            <div class="flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-muted">
              <Show when={props.node.metrics.openIncidents > 0}>
                <span class="font-semibold text-danger">
                  {props.node.metrics.openIncidents} err
                </span>
              </Show>
              <Show
                when={
                  props.node.metrics.openIncidents === 0 &&
                  props.node.metrics.avgDurationMs !== null
                }
              >
                <span>{formatMs(props.node.metrics.avgDurationMs ?? 0)}</span>
              </Show>
              <span
                class={`size-2 flex-none rounded-full ${healthDotClass(props.node.health)}`}
                title={healthLabel(props.node.health)}
              />
            </div>
          </Show>
        </div>
      </div>

      <Show when={props.connections.length > 0}>
        <div class="flex flex-wrap items-center gap-1.5 border-t border-line-subtle bg-window/55 px-3.5 py-1.5">
          <For each={props.connections.slice(0, 3)}>
            {(conn) => (
              <span
                class={`inline-flex max-w-full items-center gap-1 rounded-[5px] px-1.5 py-0.5 font-mono text-[10px] ${
                  conn.inferred
                    ? "border border-dashed border-line-subtle text-ink-faint"
                    : "bg-code text-ink-muted"
                }`}
              >
                <span class="opacity-65">→</span>
                <span class="truncate">{conn.targetLabel}</span>
                <Show when={conn.detail}>{(d) => <span class="text-ink-faint">· {d()}</span>}</Show>
              </span>
            )}
          </For>
          <Show when={props.connections.length > 3}>
            <span class="font-mono text-[10px] text-ink-faint">
              +{props.connections.length - 3}
            </span>
          </Show>
        </div>
      </Show>
    </button>
  );
}
