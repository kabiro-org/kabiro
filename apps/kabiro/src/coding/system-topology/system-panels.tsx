import { createMemo, For, Show } from "solid-js";
import type {
  SystemNodeKind,
  SystemTopologyFinding,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import {
  type CardConnectionChip,
  formatMs,
  groupDeliveryArtifacts,
  HEALTH_META,
  KIND_META,
  STAGING_META,
} from "./system-view";

const SECTION_LABEL =
  "font-mono text-[10.5px] font-semibold uppercase tracking-[0.05em] text-ink-faint";
const CHIP =
  "inline-flex items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2 py-1 font-mono text-[11px] text-ink-muted";
const TEXT_LINK = "cursor-pointer border-0 bg-transparent p-0 text-xs font-medium hover:underline";

const Dot = (p: { cls: string; sm?: boolean; title?: string }) => (
  <span class={[p.sm ? "size-1.5" : "size-2", "flex-none rounded-full", p.cls]} title={p.title} />
);

export const SystemComponentIcon = (props: { kind: SystemNodeKind; boxClass: string }) => (
  <span class={props.boxClass}>
    <Icon name={KIND_META[props.kind][0]} />
  </span>
);

export const EvidencePathChips = (p: {
  paths: readonly string[];
  stack?: boolean | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) => (
  <div class={p.stack ? "grid gap-1" : "flex flex-wrap items-center gap-1.5 pt-0.5"}>
    <For each={p.paths}>
      {(path) =>
        p.onOpenIDE ? (
          <button
            type="button"
            class={[
              "cursor-pointer items-center rounded-xs border border-line-subtle bg-subpane font-mono transition-colors hover:border-line-accent [&_svg]:size-3",
              p.stack
                ? "flex w-full gap-1.5 truncate px-2 py-1 text-left text-[11px] text-ink hover:text-river-deep [&_svg]:flex-none"
                : "inline-flex gap-1 px-1.5 py-0.5 text-[10.5px] text-ink-soft hover:text-ink",
            ]}
            onClick={() => p.onOpenIDE?.({ path })}
          >
            <Icon name="ide" />
            <span class={p.stack ? "truncate" : undefined}>{path}</span>
          </button>
        ) : (
          <code
            class={[
              "rounded-xs bg-code font-mono",
              p.stack
                ? "truncate px-2 py-1 text-[11px] text-ink"
                : "px-1.5 py-0.5 text-[10.5px] text-ink-soft",
            ]}
          >
            {path}
          </code>
        )
      }
    </For>
  </div>
);

const SectionHeader = (p: { label: string; count: number }) => (
  <div class="flex items-center justify-between gap-2">
    <span class={SECTION_LABEL}>{p.label}</span>
    <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">{p.count}</span>
  </div>
);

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
      data-selected={String(props.selected)}
      data-highlighted={String(props.connectedHighlight)}
      data-dimmed={String(props.dimmed)}
      data-draft={String(isDraft())}
      class={[
        "group flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-sm border bg-subpane p-0 text-left shadow-none transition-[border-color,background-color,opacity] duration-[var(--duration-fast)] ease-standard hover:border-line-strong hover:bg-row-hover data-[dimmed=true]:opacity-45 data-[highlighted=true]:border-river-deep/55 data-[selected=true]:border-river-deep data-[selected=true]:bg-accent/35 data-[selected=true]:ring-1 data-[selected=true]:ring-river-deep/25",
        isDraft() ? "border-dashed border-line-strong/80" : "border-line-subtle",
      ]}
      onClick={() => props.onClick()}
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}
    >
      <div class="flex min-w-0 items-start justify-between gap-2.5 px-3.5 pt-3 pb-2.5">
        <div class="flex min-w-0 items-start gap-2.5">
          <SystemComponentIcon
            kind={props.node.kind}
            boxClass="mt-0.5 inline-grid size-7 flex-none place-items-center rounded-[7px] bg-code text-ink-soft [&_svg]:size-3.5"
          />
          <div class="grid min-w-0 gap-0.5">
            <div class="flex min-w-0 items-center gap-1.5">
              <strong class="truncate text-[13px] font-medium text-ink">{props.node.label}</strong>
              {props.node.tech && (
                <span class="flex-none rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                  {props.node.tech}
                </span>
              )}
            </div>
            <span class="line-clamp-2 text-[11.5px] leading-snug text-ink-muted">
              {props.node.subtitle || props.node.version || t(KIND_META[props.node.kind][1])}
            </span>
          </div>
        </div>
        <div class="mt-1 flex flex-none items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-muted">
          {isDraft() ? (
            <span class="rounded-pill bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
              {t("desktop.systemBadgeWorkspace")}
            </span>
          ) : (
            <>
              {props.node.metrics.openIncidents > 0 ? (
                <span class="font-semibold text-danger">
                  {props.node.metrics.openIncidents} err
                </span>
              ) : (
                props.node.metrics.avgDurationMs !== null && (
                  <span>{formatMs(props.node.metrics.avgDurationMs)}</span>
                )
              )}
              <Dot cls={health()[0]} title={t(health()[1])} />
            </>
          )}
        </div>
      </div>
      {props.connections.length > 0 && (
        <div class="flex flex-wrap items-center gap-1.5 border-t border-line-subtle bg-transparent px-3.5 py-1.5">
          <For
            each={props.connections.slice(0, 3)}
            keyed={(c) => `${c.targetId}:${c.detail ?? ""}`}
          >
            {(conn) => (
              <span
                class={[
                  "inline-flex max-w-full items-center gap-1 rounded-[5px] px-1.5 py-0.5 font-mono text-[10px]",
                  conn().inferred
                    ? "border border-dashed border-line-subtle text-ink-faint"
                    : "bg-code text-ink-muted",
                ]}
              >
                <span class="opacity-65">→</span>
                <span class="truncate">{conn().targetLabel}</span>
                {conn().detail && <span class="text-ink-faint">· {conn().detail}</span>}
              </span>
            )}
          </For>
          {props.connections.length > 3 && (
            <span class="font-mono text-[10px] text-ink-faint">
              +{props.connections.length - 3}
            </span>
          )}
        </div>
      )}
    </button>
  );
}

export function SystemArchitectureStack(props: {
  projectName: string;
  canDevelop: boolean;
  snapshot: SystemTopologySnapshot | null;
  tiers: readonly { id: string; label: string; nodes: SystemTopologyNode[] }[];
  selection: {
    selectedNodeId: string | null;
    focusNodeId: string | null;
    connectedNodeIds: ReadonlySet<string>;
    connectionsByNodeId: ReadonlyMap<string, CardConnectionChip[]>;
  };
  actions: {
    onHoverNode: (nodeId: string | null) => void;
    onSelectNode: (node: SystemTopologyNode) => void;
    onMapSystem: () => void;
    onDraftFinding?: ((finding: SystemTopologyFinding) => void) | undefined;
    onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
    onOpenSignals: () => void;
    onOpenEnvironments?: (() => void) | undefined;
    onFixFinding: (finding: SystemTopologyFinding) => void;
  };
}) {
  const deliveryArtifacts = createMemo(() =>
    groupDeliveryArtifacts(props.snapshot?.deliveryArtifacts ?? []),
  );
  const runtime = () => {
    const r = props.snapshot?.runtime;
    return r &&
      (r.stagingState !== "none" || r.apps.length || r.containers.length || r.environments.length)
      ? r
      : undefined;
  };

  return (
    <>
      {(props.snapshot?.summary.openIncidents ?? 0) > 0 && (
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line-danger/60 bg-danger-surface/65 px-4 py-2.5 text-xs">
          <div class="flex items-center gap-2 text-danger">
            <Dot cls="bg-[var(--color-danger)]" />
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
            class={`${TEXT_LINK} text-danger`}
            onClick={() => props.actions.onOpenSignals()}
          >
            {t("desktop.systemNavSignals")} →
          </button>
        </div>
      )}

      <Show when={runtime()}>
        {(rt) => {
          const staging = () => STAGING_META[rt().stagingState];
          return (
            <section
              aria-label={t("desktop.systemRuntimeTitle")}
              class="grid gap-2.5 border-b border-line-subtle bg-transparent pb-5 text-xs"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-3">
                  <span class={SECTION_LABEL}>{t("desktop.systemRuntimeTitle")}</span>
                  <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-subpane px-2.5 py-0.5 font-medium text-ink">
                    <Dot sm cls={staging()[0]} />
                    <span>{t(staging()[1])}</span>
                    {rt().stagingRevision && (
                      <span class="font-mono text-[10.5px] text-ink-faint">
                        {rt().stagingRevision?.slice(0, 7)}
                      </span>
                    )}
                  </span>
                  {rt().activeWorkspaces > 0 && (
                    <span class="font-mono text-[11px] tabular-nums text-ink-muted">
                      {t("desktop.systemActiveWorkspaces", {
                        count: String(rt().activeWorkspaces),
                      })}
                    </span>
                  )}
                </div>
                {props.actions.onOpenEnvironments && rt().environments.length > 0 && (
                  <button
                    type="button"
                    class={`${TEXT_LINK} text-river-deep`}
                    onClick={() => props.actions.onOpenEnvironments?.()}
                  >
                    {t("settingsCore.navEnvironments")} →
                  </button>
                )}
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <For each={rt().apps} keyed={(a) => a.id}>
                  {(app) => (
                    <span class={`${CHIP} text-ink!`}>
                      <Dot
                        sm
                        cls={app().stagingReady ? "bg-[var(--color-success)]" : "bg-ink-faint"}
                      />
                      <span class="font-sans font-medium">{app().label}</span>
                      <span class="text-ink-muted">:{app().port}</span>
                      <span class="text-ink-faint">{app().healthPath}</span>
                    </span>
                  )}
                </For>
                <For each={rt().containers} keyed={(c) => c.name}>
                  {(c) => (
                    <span title={c().image || c().name} class={CHIP}>
                      <span class="text-ink-faint">container</span>
                      <span class="text-ink">{c().name}</span>
                      {c().volumes.length > 0 && (
                        <span class="text-ink-faint">({c().volumes.join(", ")})</span>
                      )}
                    </span>
                  )}
                </For>
                <For each={rt().environments} keyed={(e) => e.name}>
                  {(env) => (
                    <span class={CHIP}>
                      <span>{env().name}</span>
                      <span class="text-ink-faint">· {env().variableCount} env</span>
                    </span>
                  )}
                </For>
              </div>
            </section>
          );
        }}
      </Show>

      <section class="grid gap-5 bg-transparent">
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
              <For each={deliveryArtifacts().slice(0, 6)} keyed={(a) => a.tool}>
                {(art) => (
                  <span
                    title={art().path}
                    class="rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 font-mono text-[10px] text-ink-muted"
                  >
                    {art().tool}
                  </span>
                )}
              </For>
            </div>
            {props.snapshot?.architecture?.summary && (
              <p class="m-0 text-xs text-ink-muted">{props.snapshot.architecture.summary}</p>
            )}
          </div>
          <div class="flex flex-wrap items-center gap-2.5 font-mono text-[11px] text-ink-muted">
            {props.actions.onOpenIDE &&
            (props.snapshot?.architecture || (props.snapshot?.runtime.apps.length ?? 0) > 0) ? (
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-mono text-[11px] text-ink-muted hover:text-ink [&_svg]:size-3"
                onClick={() => props.actions.onOpenIDE?.({ path: ".kabiro/system.json" })}
              >
                <Icon name="ide" />
                <span>.kabiro/system.json</span>
              </button>
            ) : (
              props.snapshot?.architecture && (
                <span class="text-ink-faint">.kabiro/system.json</span>
              )
            )}
          </div>
        </div>
        {props.snapshot?.workspaceOverlayPaths.includes(".kabiro/system.json") && (
          <div class="flex flex-wrap items-center gap-2 rounded-sm border border-dashed border-line-strong/80 bg-subpane px-3 py-2 text-xs text-ink-muted">
            <span class="rounded-pill bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink">
              {t("desktop.systemBadgeWorkspace")}
            </span>
            <span>{t("desktop.systemWorkspaceDraftBanner")}</span>
          </div>
        )}
        <Show
          when={props.tiers.length > 0}
          fallback={
            <div class="flex flex-wrap items-center justify-between gap-3 py-6 text-xs text-ink-muted">
              <span>{t("desktop.systemEmpty")}</span>
              <Button type="button" variant="quiet" size="xs" onClick={props.actions.onMapSystem}>
                <Icon name={props.canDevelop ? "ide" : "ticket"} />
                <span>{t("desktop.systemMapArchitecture")}</span>
              </Button>
            </div>
          }
        >
          <div class="grid gap-5">
            <For each={props.tiers} keyed={(tier) => tier.id}>
              {(tier, idx) => (
                <div class={["grid gap-2.5", { "border-t border-line-subtle pt-4": idx() > 0 }]}>
                  <SectionHeader label={tier().label} count={tier().nodes.length} />
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    <For each={tier().nodes} keyed={(node) => node.id}>
                      {(node) => {
                        const connected = () =>
                          Boolean(
                            props.selection.focusNodeId &&
                              props.selection.connectedNodeIds.has(node().id),
                          );
                        return (
                          <ArchitectureNodeCard
                            node={node()}
                            selected={props.selection.selectedNodeId === node().id}
                            connectedHighlight={
                              connected() && props.selection.selectedNodeId !== node().id
                            }
                            dimmed={Boolean(props.selection.focusNodeId && !connected())}
                            connections={props.selection.connectionsByNodeId.get(node().id) ?? []}
                            onHoverChange={(h) => props.actions.onHoverNode(h ? node().id : null)}
                            onClick={() => props.actions.onSelectNode(node())}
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

      {(props.snapshot?.findings.length ?? 0) > 0 && (
        <section class="grid gap-3 border-t border-line-subtle bg-transparent pt-5">
          <SectionHeader
            label={t("desktop.systemFindingsTitle")}
            count={props.snapshot?.findings.length ?? 0}
          />
          <div class="divide-y divide-line-subtle border-t border-line-subtle">
            <For each={props.snapshot?.findings ?? []} keyed={(f) => f.id}>
              {(finding) => (
                <article class="flex flex-wrap items-start justify-between gap-3 rounded-xs px-2 py-3 text-xs transition-colors hover:bg-row-hover">
                  <div class="grid min-w-0 flex-1 gap-1">
                    <div class="flex items-center gap-2">
                      <Dot
                        sm
                        cls={
                          finding().severity === "warning"
                            ? "bg-[var(--color-warning)]"
                            : "bg-river-deep"
                        }
                      />
                      <strong class="font-medium text-ink">{finding().title}</strong>
                    </div>
                    <p class="m-0 leading-relaxed text-ink-muted">{finding().detail}</p>
                    {finding().evidencePaths.length > 0 && (
                      <EvidencePathChips
                        paths={finding().evidencePaths}
                        onOpenIDE={props.actions.onOpenIDE}
                      />
                    )}
                  </div>
                  <div class="flex flex-none items-center gap-1.5">
                    <Button
                      type="button"
                      variant="quiet"
                      size="xs"
                      class="h-7 px-2.5 text-xs"
                      onClick={() => props.actions.onFixFinding(finding())}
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
                    {props.canDevelop && props.actions.onDraftFinding && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        class="h-7 px-2 text-xs text-ink-muted hover:text-ink"
                        onClick={() => props.actions.onDraftFinding?.(finding())}
                      >
                        <span>{t("desktop.systemDraftTicket")}</span>
                      </Button>
                    )}
                  </div>
                </article>
              )}
            </For>
          </div>
        </section>
      )}
    </>
  );
}
