import { For, Show } from "solid-js";
import { slugifyAgentName } from "#domain/project-agents";
import type {
  SystemNodeHealth,
  SystemNodeKind,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { AgentOrb } from "../../agents/studio/agent-orb";
import { formatTime, type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { InfraBrandIcon } from "./infra-brand-icon";
import { buildInspectNodeHandoff } from "./system-canvas-state";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

const KIND_META: Record<SystemNodeKind, { icon: IconName; label: TranslationKey }> = {
  release: { icon: "check", label: "desktop.systemKindRelease" },
  service: { icon: "ide", label: "desktop.systemKindService" },
  agent: { icon: "agent", label: "desktop.agentsColAgent" },
  workflow: { icon: "epic", label: "desktop.systemKindWorkflow" },
  datastore: { icon: "knowledge", label: "desktop.systemKindDatastore" },
  mcp: { icon: "link", label: "desktop.systemKindMcp" },
};

const HEALTH_META: Record<SystemNodeHealth, { dot: string; label: TranslationKey }> = {
  healthy: { dot: "bg-[var(--color-success)]", label: "desktop.systemHealthHealthy" },
  error: { dot: "bg-[var(--color-danger)]", label: "desktop.systemHealthError" },
  degraded: { dot: "bg-[var(--color-warning)]", label: "desktop.systemHealthDegraded" },
  unknown: { dot: "bg-ink-faint", label: "desktop.systemHealthObserved" },
};

const INSPECTOR_LINK_BTN =
  "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";

function detectInfraBrand(id: string, label: string): "postgres" | "redis" | null {
  const hay = `${id} ${label}`.toLowerCase();
  if (hay.includes("postgres")) return "postgres";
  if (hay.includes("redis") || hay.includes("valkey")) return "redis";
  return null;
}

const kindIcon = (kind: SystemNodeKind): IconName => KIND_META[kind].icon;
const formatMs = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;

export function SystemComponentIcon(props: {
  id: string;
  label: string;
  kind: SystemNodeKind;
  brandSize: number;
  boxClass: string;
}) {
  const brand = () => detectInfraBrand(props.id, props.label);
  return (
    <span class={props.boxClass}>
      <Show when={brand()} fallback={<Icon name={kindIcon(props.kind)} />}>
        {(b) => <InfraBrandIcon brand={b()} size={props.brandSize} />}
      </Show>
    </span>
  );
}

function NodeIconBadge(props: { node: SystemTopologyNode; orbSize: number; iconBoxClass: string }) {
  const brand = () => detectInfraBrand(props.node.id, props.node.label);
  return (
    <Show
      when={props.node.kind === "agent"}
      fallback={
        <Show
          when={brand()}
          fallback={
            <span class={props.iconBoxClass}>
              <Icon name={kindIcon(props.node.kind)} />
            </span>
          }
        >
          {(b) => <InfraBrandIcon brand={b()} size={22} />}
        </Show>
      }
    >
      <AgentOrb seed={slugifyAgentName(props.node.label)} size={props.orbSize} />
    </Show>
  );
}

export type CardConnectionChip = {
  targetId: string;
  targetLabel: string;
  detail?: string | undefined;
  inferred?: boolean | undefined;
};

function ArchitectureNodeCard(props: {
  node: SystemTopologyNode;
  selected: boolean;
  connectedHighlight: boolean;
  dimmed: boolean;
  connections: readonly CardConnectionChip[];
  onClick: () => void;
  onHoverChange: (hovered: boolean) => void;
}) {
  const isDraft = () => props.node.source === "workspace";
  const health = () => HEALTH_META[props.node.health];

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
          <NodeIconBadge
            node={props.node}
            orbSize={24}
            iconBoxClass="inline-grid size-7 flex-none place-items-center rounded-[7px] bg-code text-ink-soft [&_svg]:size-3.5"
          />
          <div class="grid min-w-0">
            <strong class="truncate text-[13px] font-medium text-ink">{props.node.label}</strong>
            <span class="truncate text-[11px] text-ink-faint">
              {props.node.version ||
                (props.node.subtitle === "Project database"
                  ? t("desktop.systemKindDatastore")
                  : props.node.subtitle) ||
                t(KIND_META[props.node.kind].label)}
            </span>
          </div>
        </div>

        <div class="flex flex-none items-center gap-2">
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
                class={`size-2 flex-none rounded-full ${health().dot}`}
                title={t(health().label)}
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

function StarterActionButtons(props: {
  primaryStarter?: boolean;
  onApplyWebPostgresStarter: () => void;
  onGenerateGitOps: () => void;
  showSignals?: boolean;
  onOpenSignals?: () => void;
}) {
  const sizeClass = () => (props.primaryStarter ? "h-8" : "h-7.5");
  return (
    <div class="flex flex-wrap items-center justify-center gap-2">
      <Button
        type="button"
        class={`${props.primaryStarter ? "primary-button px-3.5" : "quiet-button px-3"} ${sizeClass()} text-xs`}
        onClick={props.onApplyWebPostgresStarter}
      >
        <Icon name="plus" />
        <span>{t("desktop.systemStarterWebPostgres")}</span>
      </Button>
      <Button
        type="button"
        class={`quiet-button ${sizeClass()} px-3 text-xs`}
        onClick={props.onGenerateGitOps}
      >
        <Icon name="agent" />
        <span>{t("desktop.systemGenerateGitOps")}</span>
      </Button>
      <Show when={props.showSignals && props.onOpenSignals}>
        <Button
          type="button"
          class={`quiet-button ${sizeClass()} px-3 text-xs`}
          onClick={() => props.onOpenSignals?.()}
        >
          <Icon name="signal" />
          <span>{t("desktop.systemConnectOtel")}</span>
        </Button>
      </Show>
    </div>
  );
}

type ArchitecturalTier = { id: string; label: string; nodes: SystemTopologyNode[] };

export type SystemArchitectureStackProps = {
  projectName: string;
  snapshot: SystemTopologySnapshot | null;
  architecturalTiers: readonly ArchitecturalTier[];
  filteredNodeCount: number;
  needsOtelWiring: boolean;
  selectedNodeId: string | null;
  focusNodeId: string | null;
  connectedNodeIds: ReadonlySet<string>;
  connectionsByNodeId: ReadonlyMap<string, CardConnectionChip[]>;
  onHoverNode: (nodeId: string | null) => void;
  onSelectNode: (node: SystemTopologyNode) => void;
  onApplyWebPostgresStarter: () => void;
  onGenerateGitOps: () => void;
  onInstrumentOtel: () => void;
  onOpenSignals: () => void;
};

export type SystemCanvasEmptyStateProps = {
  canManageNav: boolean;
  onApplyWebPostgresStarter: () => void;
  onGenerateGitOps: () => void;
  onOpenSignals: () => void;
};

export function SystemCanvasEmptyState(props: SystemCanvasEmptyStateProps) {
  return (
    <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
      <StarterActionButtons
        primaryStarter
        showSignals={props.canManageNav}
        onApplyWebPostgresStarter={props.onApplyWebPostgresStarter}
        onGenerateGitOps={props.onGenerateGitOps}
        onOpenSignals={props.onOpenSignals}
      />
    </div>
  );
}

export function SystemArchitectureStack(props: SystemArchitectureStackProps) {
  const deliveryArtifacts = () => {
    const grouped = new Map<string, string[]>();
    for (const art of props.snapshot?.deliveryArtifacts ?? []) {
      const paths = grouped.get(art.tool) ?? [];
      paths.push(art.path);
      grouped.set(art.tool, paths);
    }
    return [...grouped.entries()].map(([tool, paths]) => ({
      tool,
      path: paths.join(", "),
    }));
  };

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
          <div class="flex flex-wrap items-center gap-2">
            <strong class="font-semibold text-ink">{props.projectName}</strong>
            <Show when={props.snapshot?.latestRelease}>
              {(rel) => (
                <span class="font-mono text-[11px] text-ink-muted">
                  · v{rel().version} ({rel().commitSha.slice(0, 7)})
                </span>
              )}
            </Show>
            <For each={deliveryArtifacts().slice(0, 5)} keyed={(art) => art.tool}>
              {(art) => (
                <span
                  title={art().path}
                  class="rounded-pill border border-line-subtle bg-window px-2 py-0.5 font-mono text-[10px] text-ink-muted"
                >
                  {art().tool}
                </span>
              )}
            </For>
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
              <StarterActionButtons
                onApplyWebPostgresStarter={props.onApplyWebPostgresStarter}
                onGenerateGitOps={props.onGenerateGitOps}
              />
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

export function NodeInspectorDrawer(props: {
  projectName: string;
  node: SystemTopologyNode;
  onClose: () => void;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenReleases?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onOpenStudioOrchestrator?: ((handoff: StudioOrchestratorHandoff) => void) | undefined;
}) {
  const health = () => HEALTH_META[props.node.health];
  const facts = () => [
    { label: t("common.version"), value: props.node.version || "—", tabular: false },
    { label: t("common.environment"), value: props.node.environment || "—", tabular: false },
    {
      label: t("desktop.systemFieldLatency"),
      value:
        props.node.metrics.avgDurationMs !== null
          ? formatMs(props.node.metrics.avgDurationMs)
          : "—",
      tabular: true,
    },
    {
      label: t("desktop.systemFieldRuns"),
      value:
        props.node.metrics.runs > 0
          ? `${props.node.metrics.runs} (${props.node.metrics.errors} err)`
          : "—",
      tabular: true,
    },
  ];

  return (
    <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-card/85 lg:border-t-0 lg:border-l">
      <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <NodeIconBadge
            node={props.node}
            orbSize={26}
            iconBoxClass="inline-grid size-7 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-4"
          />
          <div class="grid min-w-0">
            <h2 class="m-0 truncate font-sans text-sm font-semibold text-ink">
              {props.node.label}
            </h2>
            <div class="flex items-center gap-1.5 text-[11px] text-ink-muted">
              <Show
                when={props.node.source === "workspace"}
                fallback={
                  <>
                    <span class={`size-1.5 rounded-full ${health().dot}`} />
                    <span>{t(health().label)}</span>
                  </>
                }
              >
                <span>Workspace</span>
              </Show>
              <span>·</span>
              <span>{t(KIND_META[props.node.kind].label)}</span>
            </div>
          </div>
        </div>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent px-1 text-sm text-ink-muted hover:text-ink"
          aria-label="Close inspector"
          onClick={() => props.onClose()}
        >
          ×
        </button>
      </div>

      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
        <div class="grid gap-4">
          <dl class="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-line-subtle pb-4 text-xs">
            <For each={facts()}>
              {(fact) => (
                <div>
                  <dt class="text-[11px] text-ink-faint">{fact.label}</dt>
                  <dd
                    class={`m-0 mt-0.5 font-mono font-medium text-ink${fact.tabular ? " tabular-nums" : ""}`}
                  >
                    {fact.value}
                  </dd>
                </div>
              )}
            </For>
          </dl>

          <Show when={props.node.repoPath}>
            {(path) => (
              <div class="grid gap-1 border-b border-line-subtle pb-4">
                <span class="text-[11px] text-ink-faint">{t("desktop.systemFieldSource")}</span>
                <code class="truncate rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
                  {path()}
                </code>
              </div>
            )}
          </Show>

          <Show when={props.node.recentIncidents.length > 0}>
            <div class="grid gap-2 border-b border-line-subtle pb-4">
              <span class="text-[11px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                {t("desktop.systemRecentIncidents")}
              </span>
              <div class="divide-y divide-line-subtle">
                <For each={props.node.recentIncidents}>
                  {(inc) => (
                    <div class="grid gap-1 py-2 text-xs">
                      <div class="flex items-start justify-between gap-2">
                        <span class="font-medium text-ink">{inc.title}</span>
                        <span class="font-mono text-[10px] text-ink-faint">
                          {formatTime(inc.createdAt)}
                        </span>
                      </div>
                      <Show when={inc.route || inc.version}>
                        <span class="font-mono text-[10.5px] text-ink-muted">
                          {[inc.version, inc.route].filter(Boolean).join(" · ")}
                        </span>
                      </Show>
                      <Show when={inc.ticketId && props.onOpenTicket}>
                        <button
                          type="button"
                          class="w-fit cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                          onClick={() => inc.ticketId && props.onOpenTicket?.(inc.ticketId)}
                        >
                          {t("desktop.openTicket")} →
                        </button>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div class="flex items-center gap-1">
              <Show
                when={
                  (props.node.kind === "agent" || props.node.kind === "workflow") &&
                  props.onOpenAgents
                }
              >
                <button
                  type="button"
                  class={INSPECTOR_LINK_BTN}
                  onClick={() =>
                    props.onOpenAgents?.(
                      props.node.kind === "workflow"
                        ? {
                            kind: "workflow",
                            id: props.node.workflowId || props.node.id.replace(/^workflow:/, ""),
                          }
                        : {
                            kind: "agent",
                            id: props.node.agentId || props.node.id.replace(/^agent:/, ""),
                          },
                    )
                  }
                >
                  <Icon name="agents" />
                  <span>{t("desktop.systemOpenAgentsStudio")}</span>
                </button>
              </Show>
              <Show when={props.node.kind === "release" && props.onOpenReleases}>
                <button
                  type="button"
                  class={INSPECTOR_LINK_BTN}
                  onClick={() => props.onOpenReleases?.()}
                >
                  <Icon name="release" />
                  <span>{t("desktop.systemOpenReleases")}</span>
                </button>
              </Show>
            </div>
            <button
              type="button"
              class="quiet-button h-7.5 px-2.5 text-xs font-medium"
              onClick={() =>
                props.onOpenStudioOrchestrator?.(
                  buildInspectNodeHandoff(props.projectName, props.node),
                )
              }
            >
              <Icon name="agent" />
              <span>{t("desktop.systemInspectWithAi")}</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
