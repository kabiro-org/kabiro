import { For, Show } from "solid-js";
import type {
  SystemNodeHealth,
  SystemNodeKind,
  SystemRuntimeSummary,
  SystemTopologyFinding,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { formatTime, type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { InfraBrandIcon } from "./infra-brand-icon";
import { buildFindingTicketDraft } from "./system-canvas-state";

const KIND_META: Record<SystemNodeKind, { icon: IconName; label: TranslationKey }> = {
  app: { icon: "preview", label: "desktop.systemKindApp" },
  service: { icon: "ide", label: "desktop.systemKindService" },
  worker: { icon: "epic", label: "desktop.systemKindWorker" },
  datastore: { icon: "knowledge", label: "desktop.systemKindDatastore" },
  external: { icon: "link", label: "desktop.systemKindExternal" },
  pipeline: { icon: "release", label: "desktop.systemKindPipeline" },
  mcp: { icon: "link", label: "desktop.systemKindMcp" },
  release: { icon: "check", label: "desktop.systemKindRelease" },
};

const HEALTH_META: Record<SystemNodeHealth, { dot: string; label: TranslationKey }> = {
  healthy: { dot: "bg-[var(--color-success)]", label: "desktop.systemHealthHealthy" },
  error: { dot: "bg-[var(--color-danger)]", label: "desktop.systemHealthError" },
  degraded: { dot: "bg-[var(--color-warning)]", label: "desktop.systemHealthDegraded" },
  unknown: { dot: "bg-ink-faint", label: "desktop.systemHealthObserved" },
};

const STAGING_META: Record<
  SystemRuntimeSummary["stagingState"],
  { dot: string; labelKey: TranslationKey }
> = {
  ready: { dot: "bg-[var(--color-success)]", labelKey: "desktop.systemStagingReady" },
  starting: { dot: "bg-[var(--color-warning)]", labelKey: "desktop.systemStagingStarting" },
  paused: { dot: "bg-ink-muted", labelKey: "desktop.systemStagingPaused" },
  failed: { dot: "bg-[var(--color-danger)]", labelKey: "desktop.systemStagingFailed" },
  stopped: { dot: "bg-ink-faint", labelKey: "desktop.systemStagingStopped" },
  none: { dot: "bg-ink-faint/60", labelKey: "desktop.systemStagingNone" },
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

function NodeIconBadge(props: { node: SystemTopologyNode; iconBoxClass: string }) {
  const brand = () => detectInfraBrand(props.node.id, props.node.label);
  return (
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
      <div class="flex min-w-0 items-start justify-between gap-2.5 px-3.5 pt-3 pb-2.5">
        <div class="flex min-w-0 items-start gap-2.5">
          <NodeIconBadge
            node={props.node}
            iconBoxClass="mt-0.5 inline-grid size-7 flex-none place-items-center rounded-[7px] bg-code text-ink-soft [&_svg]:size-3.5"
          />
          <div class="grid min-w-0 gap-0.5">
            <div class="flex min-w-0 items-center gap-1.5">
              <strong class="truncate text-[13px] font-medium text-ink">{props.node.label}</strong>
              <Show when={props.node.tech}>
                {(tech) => (
                  <span class="flex-none rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                    {tech()}
                  </span>
                )}
              </Show>
            </div>
            <span class="line-clamp-2 text-[11.5px] leading-snug text-ink-muted">
              {props.node.subtitle || props.node.version || t(KIND_META[props.node.kind].label)}
            </span>
          </div>
        </div>

        <div class="mt-1 flex flex-none items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-muted">
          <Show
            when={!isDraft()}
            fallback={
              <span class="rounded-pill bg-card-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
                {t("desktop.systemBadgeWorkspace")}
              </span>
            }
          >
            <Show when={props.node.metrics.openIncidents > 0}>
              <span class="font-semibold text-danger">{props.node.metrics.openIncidents} err</span>
            </Show>
            <Show
              when={
                props.node.metrics.openIncidents === 0 && props.node.metrics.avgDurationMs !== null
              }
            >
              <span>{formatMs(props.node.metrics.avgDurationMs ?? 0)}</span>
            </Show>
            <span
              class={`size-2 flex-none rounded-full ${health().dot}`}
              title={t(health().label)}
            />
          </Show>
        </div>
      </div>

      <Show when={props.connections.length > 0}>
        <div class="flex flex-wrap items-center gap-1.5 border-t border-line-subtle bg-window/55 px-3.5 py-1.5">
          <For
            each={props.connections.slice(0, 3)}
            keyed={(c) => `${c.targetId}:${c.detail ?? ""}`}
          >
            {(conn) => (
              <span
                class={`inline-flex max-w-full items-center gap-1 rounded-[5px] px-1.5 py-0.5 font-mono text-[10px] ${
                  conn().inferred
                    ? "border border-dashed border-line-subtle text-ink-faint"
                    : "bg-code text-ink-muted"
                }`}
              >
                <span class="opacity-65">→</span>
                <span class="truncate">{conn().targetLabel}</span>
                <Show when={conn().detail}>
                  {(d) => <span class="text-ink-faint">· {d()}</span>}
                </Show>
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

function LiveRuntimeStrip(props: {
  runtime: SystemRuntimeSummary;
  onOpenEnvironments?: (() => void) | undefined;
}) {
  const staging = () => STAGING_META[props.runtime.stagingState];
  const hasDetails = () =>
    props.runtime.stagingState !== "none" ||
    props.runtime.apps.length > 0 ||
    props.runtime.containers.length > 0 ||
    props.runtime.environments.length > 0;

  return (
    <Show when={hasDetails()}>
      <section
        aria-label={t("desktop.systemRuntimeTitle")}
        class="grid gap-3 rounded-[12px] border border-line-subtle bg-card/65 px-5 py-3.5 text-xs"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-3">
            <span class="font-mono text-[10.5px] font-semibold tracking-[0.05em] text-ink-faint uppercase">
              {t("desktop.systemRuntimeTitle")}
            </span>
            <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2.5 py-0.5 font-medium text-ink">
              <span class={`size-1.5 rounded-full ${staging().dot}`} />
              <span>{t(staging().labelKey)}</span>
              <Show when={props.runtime.stagingRevision}>
                {(sha) => (
                  <span class="font-mono text-[10.5px] text-ink-faint">{sha().slice(0, 7)}</span>
                )}
              </Show>
            </span>
            <Show when={props.runtime.activeWorkspaces > 0}>
              <span class="font-mono text-[11px] tabular-nums text-ink-muted">
                {t("desktop.systemActiveWorkspaces", {
                  count: String(props.runtime.activeWorkspaces),
                })}
              </span>
            </Show>
          </div>
          <Show when={props.onOpenEnvironments && props.runtime.environments.length > 0}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
              onClick={() => props.onOpenEnvironments?.()}
            >
              {t("settingsCore.navEnvironments")} →
            </button>
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <For each={props.runtime.apps} keyed={(app) => app.id}>
            {(app) => (
              <span class="inline-flex items-center gap-1.5 rounded-md border border-line-subtle bg-window px-2 py-1 font-mono text-[11px] text-ink">
                <span
                  class={`size-1.5 rounded-full ${
                    app().stagingReady ? "bg-[var(--color-success)]" : "bg-ink-faint"
                  }`}
                />
                <span class="font-sans font-medium">{app().label}</span>
                <span class="text-ink-muted">:{app().port}</span>
                <span class="text-ink-faint">{app().healthPath}</span>
              </span>
            )}
          </For>
          <For each={props.runtime.containers} keyed={(c) => c.name}>
            {(c) => (
              <span
                title={c().image || c().name}
                class="inline-flex items-center gap-1.5 rounded-md border border-line-subtle bg-window/70 px-2 py-1 font-mono text-[11px] text-ink-muted"
              >
                <span class="text-ink-faint">container</span>
                <span class="text-ink">{c().name}</span>
                <Show when={c().volumes.length > 0}>
                  <span class="text-ink-faint">({c().volumes.join(", ")})</span>
                </Show>
              </span>
            )}
          </For>
          <For each={props.runtime.environments} keyed={(env) => env.name}>
            {(env) => (
              <span class="inline-flex items-center gap-1.5 rounded-md border border-line-subtle bg-window/70 px-2 py-1 font-mono text-[11px] text-ink-muted">
                <span>{env().name}</span>
                <span class="text-ink-faint">· {env().variableCount} env</span>
              </span>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

function FindingsPanel(props: {
  findings: readonly SystemTopologyFinding[];
  canDevelop: boolean;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onFixFinding: (finding: SystemTopologyFinding) => void;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
}) {
  return (
    <Show when={props.findings.length > 0}>
      <section class="grid gap-3 rounded-[12px] border border-line-subtle bg-card/65 p-5">
        <div class="flex items-center justify-between gap-2">
          <span class="font-mono text-[10.5px] font-semibold tracking-[0.05em] text-ink-faint uppercase">
            {t("desktop.systemFindingsTitle")}
          </span>
          <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
            {props.findings.length}
          </span>
        </div>
        <div class="divide-y divide-line-subtle border-t border-line-subtle">
          <For each={props.findings} keyed={(f) => f.id}>
            {(finding) => (
              <article class="grid gap-2 py-3 text-xs">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="grid min-w-0 flex-1 gap-1">
                    <div class="flex items-center gap-2">
                      <span
                        class={`size-1.5 flex-none rounded-full ${
                          finding().severity === "warning"
                            ? "bg-[var(--color-warning)]"
                            : "bg-river-deep"
                        }`}
                      />
                      <strong class="font-medium text-ink">{finding().title}</strong>
                    </div>
                    <p class="m-0 leading-relaxed text-ink-muted">{finding().detail}</p>
                    <Show when={finding().evidencePaths.length > 0}>
                      <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <For each={finding().evidencePaths}>
                          {(path) => (
                            <Show
                              when={props.onOpenIDE}
                              fallback={
                                <code class="rounded-xs bg-code px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft">
                                  {path}
                                </code>
                              }
                            >
                              <button
                                type="button"
                                class="inline-flex cursor-pointer items-center gap-1 rounded-xs border border-line-subtle bg-window px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft transition-colors hover:border-line-accent hover:text-ink [&_svg]:size-3"
                                onClick={() => props.onOpenIDE?.({ path })}
                              >
                                <Icon name="ide" />
                                <span>{path}</span>
                              </button>
                            </Show>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                  <div class="flex flex-none items-center gap-1.5">
                    <Button
                      type="button"
                      variant="quiet"
                      size="xs"
                      class="h-7 px-2.5 text-xs"
                      onClick={() => props.onFixFinding(finding())}
                    >
                      <Icon name="ide" />
                      <span>
                        {t(
                          props.canDevelop
                            ? "desktop.systemFixInCoding"
                            : "desktop.systemDraftTicket",
                        )}
                      </span>
                    </Button>
                    <Show when={props.canDevelop && props.onCreateTicketDraft}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        class="h-7 px-2 text-xs text-ink-muted hover:text-ink"
                        onClick={() =>
                          props.onCreateTicketDraft?.(buildFindingTicketDraft(finding()))
                        }
                      >
                        <span>{t("desktop.systemDraftTicket")}</span>
                      </Button>
                    </Show>
                  </div>
                </div>
              </article>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

type ArchitecturalTier = { id: string; label: string; nodes: SystemTopologyNode[] };

export type SystemArchitectureStackProps = {
  projectName: string;
  canDevelop: boolean;
  snapshot: SystemTopologySnapshot | null;
  architecturalTiers: readonly ArchitecturalTier[];
  selectedNodeId: string | null;
  focusNodeId: string | null;
  connectedNodeIds: ReadonlySet<string>;
  connectionsByNodeId: ReadonlyMap<string, CardConnectionChip[]>;
  onHoverNode: (nodeId: string | null) => void;
  onSelectNode: (node: SystemTopologyNode) => void;
  onMapSystem: () => void;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenSignals: () => void;
  onOpenEnvironments?: (() => void) | undefined;
  onFixFinding: (finding: SystemTopologyFinding) => void;
};

export type SystemCanvasEmptyStateProps = {
  canManageNav: boolean;
  canDevelop: boolean;
  onMapSystem: () => void;
  onGenerateGitOps: () => void;
  onOpenSignals: () => void;
};

export function SystemCanvasEmptyState(props: SystemCanvasEmptyStateProps) {
  return (
    <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
      <div class="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" variant="primary" size="sm" onClick={props.onMapSystem}>
          <Icon name={props.canDevelop ? "ide" : "ticket"} />
          <span>{t("desktop.systemMapArchitecture")}</span>
        </Button>
        <Button type="button" variant="quiet" size="sm" onClick={props.onGenerateGitOps}>
          <Icon name="release" />
          <span>{t("desktop.systemGenerateGitOps")}</span>
        </Button>
        <Show when={props.canManageNav}>
          <Button type="button" variant="quiet" size="sm" onClick={props.onOpenSignals}>
            <Icon name="signal" />
            <span>{t("desktop.systemConnectOtel")}</span>
          </Button>
        </Show>
      </div>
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

      <Show when={props.snapshot?.runtime}>
        {(rt) => <LiveRuntimeStrip runtime={rt()} onOpenEnvironments={props.onOpenEnvironments} />}
      </Show>

      <section class="grid gap-5 rounded-[12px] border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_72%,transparent)] p-5">
        <div class="flex flex-wrap items-start justify-between gap-3 border-b border-line-subtle pb-3.5 text-xs">
          <div class="grid min-w-0 gap-1">
            <div class="flex flex-wrap items-center gap-2">
              <strong class="font-semibold text-ink">{props.projectName}</strong>
              <Show when={props.snapshot?.latestRelease}>
                {(rel) => (
                  <span class="font-mono text-[11px] text-ink-muted">
                    · v{rel().version} ({rel().commitSha.slice(0, 7)})
                  </span>
                )}
              </Show>
              <For each={deliveryArtifacts().slice(0, 6)} keyed={(art) => art.tool}>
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
            <Show when={props.snapshot?.architecture?.summary}>
              {(summary) => <p class="m-0 text-xs text-ink-muted">{summary()}</p>}
            </Show>
          </div>

          <div class="flex flex-wrap items-center gap-2.5 font-mono text-[11px] text-ink-muted">
            <Show
              when={
                props.onOpenIDE &&
                (props.snapshot?.architecture || (props.snapshot?.runtime.apps.length ?? 0) > 0)
              }
              fallback={
                <Show when={props.snapshot?.architecture}>
                  <span class="text-ink-faint">.kabiro/system.json</span>
                </Show>
              }
            >
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-mono text-[11px] text-ink-muted hover:text-ink [&_svg]:size-3"
                onClick={() => props.onOpenIDE?.({ path: ".kabiro/system.json" })}
              >
                <Icon name="ide" />
                <span>.kabiro/system.json</span>
              </button>
            </Show>
            <Show when={!props.snapshot?.architecture}>
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep shadow-none hover:underline [&_svg]:size-3"
                onClick={() => props.onMapSystem()}
              >
                <Icon name={props.canDevelop ? "ide" : "ticket"} />
                <span>{t("desktop.systemMapPrompt")}</span>
              </button>
            </Show>
          </div>
        </div>

        <Show when={props.snapshot?.workspaceOverlayPaths.includes(".kabiro/system.json")}>
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-dashed border-line-strong/80 bg-surface/70 px-3 py-2 text-xs text-ink-muted">
            <span class="flex items-center gap-2">
              <span class="rounded-pill bg-window px-1.5 py-0.5 font-mono text-[10px] text-ink">
                {t("desktop.systemBadgeWorkspace")}
              </span>
              <span>{t("desktop.systemWorkspaceDraftBanner")}</span>
            </span>
          </div>
        </Show>

        <Show
          when={props.architecturalTiers.length > 0}
          fallback={
            <div class="flex flex-wrap items-center justify-between gap-3 py-6 text-xs text-ink-muted">
              <span>{t("desktop.systemEmpty")}</span>
              <Button type="button" variant="quiet" size="xs" onClick={props.onMapSystem}>
                <Icon name={props.canDevelop ? "ide" : "ticket"} />
                <span>{t("desktop.systemMapArchitecture")}</span>
              </Button>
            </div>
          }
        >
          <div class="grid gap-5">
            <For each={props.architecturalTiers} keyed={(tier) => tier.id}>
              {(tier, idx) => (
                <div
                  class={
                    idx() > 0 ? "grid gap-2.5 border-t border-line-subtle pt-4" : "grid gap-2.5"
                  }
                >
                  <div class="flex items-center justify-between">
                    <span class="font-mono text-[10.5px] font-semibold tracking-[0.05em] text-ink-faint uppercase">
                      {tier().label}
                    </span>
                    <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                      {tier().nodes.length}
                    </span>
                  </div>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    <For each={tier().nodes} keyed={(node) => node.id}>
                      {(node) => {
                        const isConnected = () =>
                          Boolean(props.focusNodeId && props.connectedNodeIds.has(node().id));
                        return (
                          <ArchitectureNodeCard
                            node={node()}
                            selected={props.selectedNodeId === node().id}
                            connectedHighlight={isConnected() && props.selectedNodeId !== node().id}
                            dimmed={Boolean(props.focusNodeId && !isConnected())}
                            connections={props.connectionsByNodeId.get(node().id) ?? []}
                            onHoverChange={(hovered) =>
                              props.onHoverNode(hovered ? node().id : null)
                            }
                            onClick={() => props.onSelectNode(node())}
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

      <FindingsPanel
        findings={props.snapshot?.findings ?? []}
        canDevelop={props.canDevelop}
        onOpenIDE={props.onOpenIDE}
        onFixFinding={props.onFixFinding}
        onCreateTicketDraft={props.onCreateTicketDraft}
      />
    </>
  );
}

export function NodeInspectorDrawer(props: {
  projectName: string;
  node: SystemTopologyNode;
  onClose: () => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenReleases?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onEditInCoding?: (() => void) | undefined;
  onDraftTicket?: (() => void) | undefined;
}) {
  const health = () => HEALTH_META[props.node.health];
  const hasTelemetry = () =>
    Boolean(
      props.node.version ||
        props.node.environment ||
        props.node.metrics.runs > 0 ||
        props.node.metrics.avgDurationMs !== null,
    );
  const facts = () => [
    ...(props.node.version
      ? [{ label: t("common.version"), value: props.node.version, tabular: false }]
      : []),
    ...(props.node.environment
      ? [{ label: t("common.environment"), value: props.node.environment, tabular: false }]
      : []),
    ...(props.node.metrics.avgDurationMs !== null
      ? [
          {
            label: t("desktop.systemFieldLatency"),
            value: formatMs(props.node.metrics.avgDurationMs),
            tabular: true,
          },
        ]
      : []),
    ...(props.node.metrics.runs > 0
      ? [
          {
            label: t("desktop.systemFieldRuns"),
            value: `${props.node.metrics.runs} (${props.node.metrics.errors} err)`,
            tabular: true,
          },
        ]
      : []),
  ];

  return (
    <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-card/85 lg:border-t-0 lg:border-l">
      <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <NodeIconBadge
            node={props.node}
            iconBoxClass="inline-grid size-7 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-4"
          />
          <div class="grid min-w-0">
            <h2 class="m-0 truncate font-sans text-sm font-semibold text-ink">
              {props.node.label}
            </h2>
            <div class="flex items-center gap-1.5 text-[11px] text-ink-muted">
              <span class={`size-1.5 rounded-full ${health().dot}`} />
              <span>{t(health().label)}</span>
              <span>·</span>
              <span>{props.node.tech || t(KIND_META[props.node.kind].label)}</span>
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
          <Show when={props.node.subtitle}>
            {(role) => (
              <p class="m-0 border-b border-line-subtle pb-4 text-xs leading-relaxed text-ink-soft">
                {role()}
              </p>
            )}
          </Show>

          <Show when={hasTelemetry()}>
            <dl class="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-line-subtle pb-4 text-xs">
              <For each={facts()} keyed={(f) => f.label}>
                {(fact) => (
                  <div>
                    <dt class="text-[11px] text-ink-faint">{fact().label}</dt>
                    <dd
                      class={`m-0 mt-0.5 font-mono font-medium text-ink${fact().tabular ? " tabular-nums" : ""}`}
                    >
                      {fact().value}
                    </dd>
                  </div>
                )}
              </For>
            </dl>
          </Show>

          <Show when={props.node.evidencePaths.length > 0}>
            <div class="grid gap-1.5 border-b border-line-subtle pb-4">
              <span class="text-[11px] text-ink-faint">{t("desktop.systemFieldSource")}</span>
              <div class="grid gap-1">
                <For each={props.node.evidencePaths}>
                  {(path) => (
                    <Show
                      when={props.onOpenIDE}
                      fallback={
                        <code class="truncate rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
                          {path}
                        </code>
                      }
                    >
                      <button
                        type="button"
                        class="flex w-full cursor-pointer items-center gap-1.5 truncate rounded-xs border border-line-subtle bg-window px-2 py-1 text-left font-mono text-[11px] text-ink transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3 [&_svg]:flex-none"
                        onClick={() => props.onOpenIDE?.({ path })}
                      >
                        <Icon name="ide" />
                        <span class="truncate">{path}</span>
                      </button>
                    </Show>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={props.node.recentIncidents.length > 0}>
            <div class="grid gap-2 border-b border-line-subtle pb-4">
              <span class="text-[11px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                {t("desktop.systemRecentIncidents")}
              </span>
              <div class="divide-y divide-line-subtle">
                <For each={props.node.recentIncidents} keyed={(inc) => inc.id}>
                  {(inc) => (
                    <div class="grid gap-1 py-2 text-xs">
                      <div class="flex items-start justify-between gap-2">
                        <span class="font-medium text-ink">{inc().title}</span>
                        <span class="font-mono text-[10px] text-ink-faint">
                          {formatTime(inc().createdAt)}
                        </span>
                      </div>
                      <Show when={inc().route || inc().version}>
                        <span class="font-mono text-[10.5px] text-ink-muted">
                          {[inc().version, inc().route].filter(Boolean).join(" · ")}
                        </span>
                      </Show>
                      <Show when={inc().ticketId && props.onOpenTicket}>
                        <button
                          type="button"
                          class="w-fit cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                          onClick={() => {
                            const tid = inc().ticketId;
                            if (tid) props.onOpenTicket?.(tid);
                          }}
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
              <Show when={props.onDraftTicket}>
                <button
                  type="button"
                  class={INSPECTOR_LINK_BTN}
                  onClick={() => props.onDraftTicket?.()}
                >
                  <Icon name="ticket" />
                  <span>{t("desktop.systemDraftTicket")}</span>
                </button>
              </Show>
            </div>
            <Show when={props.onEditInCoding}>
              <button
                type="button"
                class="quiet-button h-7.5 px-2.5 text-xs font-medium"
                onClick={() => props.onEditInCoding?.()}
              >
                <Icon name="ide" />
                <span>{t("desktop.systemEditInCoding")}</span>
              </button>
            </Show>
          </div>
        </div>
      </div>
    </aside>
  );
}
