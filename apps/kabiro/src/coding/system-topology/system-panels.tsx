import { createMemo, For, Show } from "solid-js";
import type {
  SystemNodeHealth,
  SystemNodeKind,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology";
import { formatTime, type TranslationKey, t } from "../../app/i18n/client";
import { Icon, type IconName } from "../../app/ui/icon";

export const SYSTEM_TIERS = [
  ["edge", "desktop.systemTierEdge"],
  ["compute", "desktop.systemTierCompute"],
  ["data", "desktop.systemTierData"],
  ["delivery", "desktop.systemTierDelivery"],
] as const;

const KIND_META: Record<SystemNodeKind, readonly [IconName, TranslationKey]> = {
  app: ["preview", "desktop.systemKindApp"],
  service: ["ide", "desktop.systemKindService"],
  worker: ["epic", "desktop.systemKindWorker"],
  datastore: ["database", "desktop.systemKindDatastore"],
  external: ["link", "desktop.systemKindExternal"],
  pipeline: ["release", "desktop.systemKindPipeline"],
};
const HEALTH_META: Record<SystemNodeHealth, readonly [string, TranslationKey]> = {
  healthy: ["bg-[var(--color-success)]", "desktop.systemHealthHealthy"],
  error: ["bg-[var(--color-danger)]", "desktop.systemHealthError"],
  degraded: ["bg-[var(--color-warning)]", "desktop.systemHealthDegraded"],
  unknown: ["bg-ink-faint", "desktop.systemHealthObserved"],
};
const formatMs = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;

export function SystemArchitectureStack(props: {
  projectName: string;
  snapshot: SystemTopologySnapshot | null;
  tiers: readonly { id: string; label: string; nodes: SystemTopologyNode[] }[];
  connectionsByNodeId: ReadonlyMap<
    string,
    ReadonlyArray<{ targetId: string; targetLabel: string; detail?: string }>
  >;
  selectedNodeId: string | null;
  onSelectNode: (node: SystemTopologyNode) => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenSignals: () => void;
}) {
  const tools = createMemo(() =>
    [...new Set((props.snapshot?.deliveryArtifacts ?? []).map((a) => a.tool))].slice(0, 6),
  );
  const compactGrid = createMemo(
    () => props.tiers.length > 1 && props.tiers.every((tier) => tier.nodes.length === 1),
  );

  return (
    <>
      {(props.snapshot?.summary.openIncidents ?? 0) > 0 && (
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-danger/60 bg-danger-surface/65 px-4 py-2.5 text-xs">
          <div class="flex items-center gap-2 text-danger">
            <span class="size-2 flex-none rounded-full bg-[var(--color-danger)]" />
            <strong class="font-medium">
              {props.snapshot?.summary.openIncidents} {t("desktop.systemStatIncidents")}
            </strong>
            {props.snapshot?.recentIncidents[0] && (
              <span class="truncate text-ink-soft">
                — {props.snapshot.recentIncidents[0].title}
              </span>
            )}
          </div>
          <button
            type="button"
            class="min-h-0 cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-danger hover:underline"
            onClick={() => props.onOpenSignals()}
          >
            {t("desktop.systemNavSignals")} →
          </button>
        </div>
      )}

      <section class="grid gap-5">
        <div class="flex flex-wrap items-start justify-between gap-3 border-b border-line-subtle pb-3.5 text-xs">
          <div class="grid min-w-0 gap-1">
            <div class="flex flex-wrap items-center gap-2">
              <strong class="font-semibold text-ink">{props.projectName}</strong>
              {props.snapshot?.latestRelease && (
                <span class="font-mono text-[11px] text-ink-muted">
                  · v{props.snapshot.latestRelease.version} (
                  {props.snapshot.latestRelease.commitSha.slice(0, 7)})
                </span>
              )}
              <For each={tools()}>
                {(tool) => (
                  <span class="rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 font-mono text-[10px] text-ink-muted">
                    {tool}
                  </span>
                )}
              </For>
              <button
                type="button"
                class="inline-flex min-h-0 cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-river-deep"
                onClick={() => props.onOpenSignals()}
              >
                <span
                  class={[
                    "size-1.5 flex-none rounded-full",
                    (props.snapshot?.observedServices.length ?? 0) > 0
                      ? "bg-[var(--color-success)]"
                      : "bg-ink-faint",
                  ]}
                  aria-hidden="true"
                />
                <span>
                  {(props.snapshot?.observedServices.length ?? 0) > 0
                    ? t("desktop.systemSignalsLivePill", {
                        count: props.snapshot?.observedServices.length ?? 0,
                      })
                    : t("desktop.systemSignalsConnectPill")}
                </span>
              </button>
            </div>
            <p class="m-0 max-w-[70ch] text-xs leading-relaxed text-ink-muted">
              {props.snapshot?.architecture?.summary || t("desktop.systemTopologyIntro")}
            </p>
          </div>
          {props.onOpenIDE && props.snapshot?.mode === "declared" && (
            <button
              type="button"
              class="inline-flex min-h-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-mono text-[11px] text-ink-muted hover:text-ink [&_svg]:size-3"
              onClick={() => props.onOpenIDE?.({ path: ".kabiro/system.json" })}
            >
              <Icon name="ide" />
              <span>.kabiro/system.json</span>
            </button>
          )}
        </div>
        <div class={["grid gap-5", { "lg:grid-cols-2 lg:gap-x-6": compactGrid() }]}>
          <For each={props.tiers} keyed={(tier) => tier.id}>
            {(tier, idx) => (
              <div
                class={[
                  "grid content-start gap-2.5",
                  {
                    "border-t border-line-subtle pt-4": idx() > 0 && !compactGrid(),
                    "border-t border-line-subtle pt-4 lg:border-t-0 lg:pt-0":
                      idx() > 0 && compactGrid(),
                  },
                ]}
              >
                <div class="flex items-center justify-between gap-2 font-mono text-[10.5px] text-ink-faint">
                  <span class="font-semibold uppercase tracking-[0.05em]">{tier().label}</span>
                  <span class="tabular-nums">{tier().nodes.length}</span>
                </div>
                <div
                  class={[
                    "grid grid-cols-1 gap-3",
                    { "sm:grid-cols-2 xl:grid-cols-3": !compactGrid() },
                  ]}
                >
                  <For each={tier().nodes} keyed={(node) => node.id}>
                    {(node) => {
                      const health = () => HEALTH_META[node().health];
                      const conns = () => props.connectionsByNodeId.get(node().id) ?? [];
                      return (
                        <button
                          type="button"
                          data-system-node={node().id}
                          data-selected={String(props.selectedNodeId === node().id)}
                          class="flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-sm border border-line-subtle bg-subpane p-0 text-left shadow-none transition-colors hover:border-line-strong hover:bg-row-hover data-[selected=true]:border-river-deep data-[selected=true]:bg-accent/35 data-[selected=true]:ring-1 data-[selected=true]:ring-river-deep/25"
                          onClick={() => props.onSelectNode(node())}
                        >
                          <div class="flex min-w-0 items-start justify-between gap-2.5 px-3.5 pt-3 pb-2.5">
                            <div class="flex min-w-0 items-start gap-2.5">
                              <span class="mt-0.5 inline-grid size-7 flex-none place-items-center rounded-xs bg-code text-ink-soft [&_svg]:size-3.5">
                                <Icon name={KIND_META[node().kind][0]} />
                              </span>
                              <div class="grid min-w-0 gap-0.5">
                                <div class="flex min-w-0 items-center gap-1.5">
                                  <strong class="truncate text-[13px] font-medium text-ink">
                                    {node().label}
                                  </strong>
                                  {node().tech && (
                                    <span class="flex-none rounded-xs bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                                      {node().tech}
                                    </span>
                                  )}
                                </div>
                                <span class="line-clamp-2 text-[11.5px] leading-snug text-ink-muted">
                                  {node().subtitle ||
                                    node().version ||
                                    t(KIND_META[node().kind][1])}
                                </span>
                              </div>
                            </div>
                            <div class="mt-1 flex flex-none items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-muted">
                              {node().metrics.openIncidents > 0 ? (
                                <span class="font-semibold text-danger">
                                  {node().metrics.openIncidents} err
                                </span>
                              ) : (
                                node().metrics.avgDurationMs !== null && (
                                  <span>{formatMs(node().metrics.avgDurationMs as number)}</span>
                                )
                              )}
                              <span
                                class="inline-flex items-center gap-1.5 text-[11px] font-sans text-ink-faint"
                                title={t(health()[1])}
                              >
                                <span class={["size-2 flex-none rounded-full", health()[0]]} />
                                <span class="whitespace-nowrap">{t(health()[1])}</span>
                              </span>
                            </div>
                          </div>
                          <Show when={conns().length > 0}>
                            <div class="flex flex-wrap items-center gap-1.5 border-t border-line-subtle px-3.5 py-1.5">
                              <For
                                each={conns().slice(0, 3)}
                                keyed={(c) => `${c.targetId}:${c.detail ?? ""}`}
                              >
                                {(c) => (
                                  <span
                                    title={`${c().targetLabel}${c().detail ? ` · ${c().detail}` : ""}`}
                                    class="inline-flex max-w-full min-w-0 items-center gap-1 whitespace-nowrap rounded-xs bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-muted"
                                  >
                                    <span class="flex-none opacity-65">→</span>
                                    <span class="flex-none font-medium text-ink-soft">
                                      {c().targetLabel}
                                    </span>
                                    {c().detail && (
                                      <span class="min-w-0 truncate text-ink-faint">
                                        · {c().detail}
                                      </span>
                                    )}
                                  </span>
                                )}
                              </For>
                            </div>
                          </Show>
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
    </>
  );
}

export function NodeInspectorDrawer(props: {
  node: SystemTopologyNode;
  onClose: () => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onDraftTicket?: (() => void) | undefined;
  onDiscuss?: (() => void) | undefined;
}) {
  const health = () => HEALTH_META[props.node.health];
  const facts = createMemo(() =>
    [
      props.node.version && { label: t("common.version"), value: props.node.version },
      props.node.environment && { label: t("common.environment"), value: props.node.environment },
      props.node.metrics.avgDurationMs !== null && {
        label: t("desktop.systemFieldLatency"),
        value: formatMs(props.node.metrics.avgDurationMs),
      },
      props.node.metrics.runs > 0 && {
        label: t("desktop.systemFieldRuns"),
        value: `${props.node.metrics.runs} (${props.node.metrics.errors} err)`,
      },
    ].filter((x): x is { label: string; value: string } => Boolean(x)),
  );

  return (
    <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-subpane lg:border-t-0 lg:border-l">
      <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <span class="inline-grid size-7 flex-none place-items-center rounded-xs bg-code text-ink-soft [&_svg]:size-4">
            <Icon name={KIND_META[props.node.kind][0]} />
          </span>
          <div class="grid min-w-0">
            <h2 class="m-0 truncate font-sans text-sm font-semibold text-ink">
              {props.node.label}
            </h2>
            <div class="flex items-center gap-1.5 text-[11px] text-ink-muted">
              <span class={["size-1.5 flex-none rounded-full", health()[0]]} />
              <span>{t(health()[1])}</span>
              <span>·</span>
              <span>{props.node.tech || t(KIND_META[props.node.kind][1])}</span>
            </div>
          </div>
        </div>
        <button
          type="button"
          class="inline-grid size-6 min-h-0 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
          aria-label={t("common.close")}
          onClick={() => props.onClose()}
        >
          <Icon name="close" />
        </button>
      </div>
      <div class="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-5 pt-4 pb-24">
        {props.node.subtitle && (
          <p class="m-0 border-b border-line-subtle pb-4 text-xs leading-relaxed text-ink-soft">
            {props.node.subtitle}
          </p>
        )}
        {facts().length > 0 && (
          <dl class="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-line-subtle pb-4 text-xs">
            <For each={facts()} keyed={(f) => f.label}>
              {(f) => (
                <div>
                  <dt class="text-[11px] text-ink-faint">{f().label}</dt>
                  <dd class="m-0 mt-0.5 font-mono font-medium tabular-nums text-ink">
                    {f().value}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        )}
        {props.node.evidencePaths.length > 0 && (
          <div class="grid gap-1.5 border-b border-line-subtle pb-4">
            <span class="text-[11px] text-ink-faint">{t("desktop.systemFieldSource")}</span>
            <div class="grid gap-1">
              <For each={props.node.evidencePaths}>
                {(path) =>
                  props.onOpenIDE ? (
                    <button
                      type="button"
                      class="flex min-h-0 w-full cursor-pointer items-center gap-1.5 truncate rounded-xs border border-line-subtle bg-subpane px-2 py-1 text-left font-mono text-[11px] text-ink hover:border-line-accent hover:text-river-deep [&_svg]:size-3 [&_svg]:flex-none"
                      onClick={() => props.onOpenIDE?.({ path })}
                    >
                      <Icon name="ide" />
                      <span class="truncate">{path}</span>
                    </button>
                  ) : (
                    <code class="truncate rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
                      {path}
                    </code>
                  )
                }
              </For>
            </div>
          </div>
        )}
        {props.node.recentIncidents.length > 0 && (
          <div class="grid gap-1.5 border-b border-line-subtle pb-4">
            <span class="text-[11px] font-semibold uppercase tracking-[0.04em] text-ink-faint">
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
                    {(inc().route || inc().version) && (
                      <span class="font-mono text-[10.5px] text-ink-muted">
                        {[inc().version, inc().route].filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </div>
                )}
              </For>
            </div>
          </div>
        )}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          {props.onDiscuss && (
            <button
              type="button"
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-pill border border-line-accent/60 bg-accent px-2.5 text-xs font-medium text-river-deep transition-colors hover:bg-river-deep hover:text-ink-inverse [&_svg]:size-3.5"
              onClick={() => props.onDiscuss?.()}
            >
              <Icon name="agent" />
              <span>{t("desktop.discussWithKabiro")}</span>
            </button>
          )}
          {props.onDraftTicket && (
            <button
              type="button"
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:bg-code hover:text-ink [&_svg]:size-3.5"
              onClick={() => props.onDraftTicket?.()}
            >
              <Icon name="ticket" />
              <span>{t("desktop.systemDraftTicket")}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
