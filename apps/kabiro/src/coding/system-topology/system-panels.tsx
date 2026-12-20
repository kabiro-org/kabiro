import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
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

const BRAND_PATHS: Record<"postgres" | "redis", ReadonlyArray<readonly [string, string]>> = {
  postgres: [
    [
      "#336791",
      "M115.731 77.44c-13.925 2.873-14.882-1.842-14.882-1.842 14.703-21.816 20.849-49.51 15.545-56.287C101.924.823 76.875 9.566 76.457 9.793l-.135.024c-2.751-.571-5.83-.911-9.291-.967-6.301-.103-11.08 1.652-14.707 4.402 0 0-44.684-18.408-42.606 23.151.442 8.842 12.672 66.899 27.26 49.363 5.332-6.412 10.483-11.834 10.483-11.834 2.559 1.699 5.622 2.567 8.833 2.255l.25-.212c-.078.796-.042 1.575.1 2.497-3.758 4.199-2.654 4.936-10.167 6.482-7.602 1.566-3.136 4.355-.22 5.084 3.534.884 11.712 2.136 17.237-5.598l-.221.882c1.473 1.18 2.507 7.672 2.334 13.557-.174 5.885-.29 9.926.871 13.082 1.16 3.156 2.316 10.256 12.192 8.14 8.252-1.768 12.528-6.351 13.124-13.995.422-5.435 1.377-4.631 1.438-9.49l.767-2.3c.884-7.367.14-9.743 5.225-8.638l1.235.108c3.742.17 8.639-.602 11.514-1.938 6.19-2.871 9.861-7.667 3.758-6.408z",
    ],
    [
      "#FFFFFF",
      "M75.957 122.307c-8.232 0-10.84-6.519-11.907-9.185-1.562-3.907-1.899-19.069-1.551-31.503a1.59 1.59 0 0 1 1.64-1.55 1.594 1.594 0 0 1 1.55 1.639c-.401 14.341.168 27.337 1.324 30.229 1.804 4.509 4.54 8.453 12.275 6.796 7.343-1.575 10.093-4.359 11.318-11.46.94-5.449 2.799-20.951 3.028-24.01a1.593 1.593 0 0 1 1.71-1.472 1.597 1.597 0 0 1 1.472 1.71c-.239 3.185-2.089 18.657-3.065 24.315-1.446 8.387-5.185 12.191-13.794 14.037-1.463.313-2.792.453-4 .454zM52.094 41.583c-.08.564 1.033 2.07 2.485 2.271 1.449.203 2.689-.975 2.768-1.539.079-.564-1.033-1.186-2.485-1.388-1.451-.202-2.691.092-2.768.656zm44.134-1.151c.079.564-1.033 2.07-2.484 2.272-1.45.202-2.691-.975-2.771-1.539-.076-.564 1.036-1.187 2.486-1.388 1.45-.203 2.689.092 2.769.655z",
    ],
  ],
  redis: [
    [
      "#A41E11",
      "M121.8 93.1c-6.7 3.5-41.4 17.7-48.8 21.6-7.4 3.9-11.5 3.8-17.3 1S13 98.1 6.3 94.9c-3.3-1.6-5-2.9-5-4.2V78s48-10.5 55.8-13.2c7.8-2.8 10.4-2.9 17-.5s46.1 9.5 52.6 11.9v12.5c0 1.3-1.5 2.7-4.9 4.4z",
    ],
    [
      "#D82C20",
      "M121.8 80.5C115.1 84 80.4 98.2 73 102.1c-7.4 3.9-11.5 3.8-17.3 1-5.8-2.8-42.7-17.7-49.4-20.9C-.3 79-.5 76.8 6 74.3c6.5-2.6 43.2-17 51-19.7 7.8-2.8 10.4-2.9 17-.5s41.1 16.1 47.6 18.5c6.7 2.4 6.9 4.4.2 7.9z",
    ],
    [
      "#A41E11",
      "M121.8 72.5C115.1 76 80.4 90.2 73 94.1c-7.4 3.8-11.5 3.8-17.3 1C49.9 92.3 13 77.4 6.3 74.2c-3.3-1.6-5-2.9-5-4.2V57.3s48-10.5 55.8-13.2c7.8-2.8 10.4-2.9 17-.5s46.1 9.5 52.6 11.9V68c0 1.3-1.5 2.7-4.9 4.5z",
    ],
    [
      "#D82C20",
      "M121.8 59.8c-6.7 3.5-41.4 17.7-48.8 21.6-7.4 3.8-11.5 3.8-17.3 1C49.9 79.6 13 64.7 6.3 61.5s-6.8-5.4-.3-7.9c6.5-2.6 43.2-17 51-19.7 7.8-2.8 10.4-2.9 17-.5s41.1 16.1 47.6 18.5c6.7 2.4 6.9 4.4.2 7.9z",
    ],
    [
      "#A41E11",
      "M121.8 51c-6.7 3.5-41.4 17.7-48.8 21.6-7.4 3.8-11.5 3.8-17.3 1C49.9 70.9 13 56 6.3 52.8c-3.3-1.6-5.1-2.9-5.1-4.2V35.9s48-10.5 55.8-13.2c7.8-2.8 10.4-2.9 17-.5s46.1 9.5 52.6 11.9v12.5c.1 1.3-1.4 2.6-4.8 4.4z",
    ],
    [
      "#D82C20",
      "M121.8 38.3C115.1 41.8 80.4 56 73 59.9c-7.4 3.8-11.5 3.8-17.3 1S13 43.3 6.3 40.1s-6.8-5.4-.3-7.9c6.5-2.6 43.2-17 51-19.7 7.8-2.8 10.4-2.9 17-.5s41.1 16.1 47.6 18.5c6.7 2.4 6.9 4.4.2 7.8z",
    ],
    [
      "#FFFFFF",
      "M80.4 26.1l-10.8 1.2-2.5 5.8-3.9-6.5-12.5-1.1 9.3-3.4-2.8-5.2 8.8 3.4 8.2-2.7L72 23zm-13.9 28.4l-20.3-8.4 29.1-4.4z",
    ],
  ],
};

const InfraBrandIcon = (props: { brand: "postgres" | "redis"; size?: number }) => {
  const px = () => `${props.size ?? 16}px`;
  return (
    <span
      class="inline-grid shrink-0 place-items-center"
      style={{ width: px(), height: px() }}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 128 128"
        aria-hidden="true"
        style={{ width: px(), height: px() }}
        fill="none"
        stroke="none"
      >
        <For each={BRAND_PATHS[props.brand]}>{([fill, d]) => <path fill={fill} d={d} />}</For>
        {props.brand === "redis" && <ellipse fill="#FFFFFF" cx="38.4" cy="35.4" rx="15.5" ry="6" />}
      </svg>
    </span>
  );
};

const LINK_BTN =
  "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";
const SECTION_LABEL =
  "font-mono text-[10.5px] font-semibold uppercase tracking-[0.05em] text-ink-faint";
const RUNTIME_CHIP =
  "inline-flex items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2 py-1 font-mono text-[11px] text-ink-muted";

const detectInfraBrand = (id: string, label: string): "postgres" | "redis" | null => {
  const hay = `${id} ${label}`.toLowerCase();
  return hay.includes("postgres")
    ? "postgres"
    : hay.includes("redis") || hay.includes("valkey")
      ? "redis"
      : null;
};
const formatMs = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
const fileList = (paths: readonly string[]) =>
  paths.length ? `\n\nRelevant files:\n${paths.map((p) => `- \`${p}\``).join("\n")}` : "";

export const findingDraft = (f: SystemTopologyFinding) => ({
  title: f.title,
  body: `${f.detail}${fileList(f.evidencePaths)}\n\nProposed implementation:\n${f.actionPrompt}`,
});
export const nodeDraft = (projectName: string, n: SystemTopologyNode) => ({
  title: `System update: ${n.label}`,
  body: `Component: **${n.label}** (${n.tech || n.kind}) in ${projectName}${n.subtitle ? `\nRole: ${n.subtitle}` : ""}${fileList(n.evidencePaths)}\n\nDescribe the intended architecture or runtime change and acceptance criteria:\n- `,
});
export const inspectNodePrompt = (projectName: string, n: SystemTopologyNode) => {
  const files = n.evidencePaths.length
    ? ` Verified files: ${n.evidencePaths.map((p) => `\`${p}\``).join(", ")}.`
    : n.repoPath
      ? ` Source: \`${n.repoPath}\`.`
      : "";
  const details = [
    n.tech || n.kind,
    n.version && `v${n.version}`,
    n.environment && `env: ${n.environment}`,
    n.metrics.openIncidents > 0 && `${n.metrics.openIncidents} open incident(s)`,
  ]
    .filter(Boolean)
    .join(", ");
  return `Inspect **${n.label}** (${details}) in ${projectName}.${files} Review its implementation, configuration, wiring, and \`.kabiro/system.json\` declaration, summarize concretely, and ask what changes I want to make.`;
};
export const nodeToStudioFocus = (node: SystemTopologyNode): StudioFocus => {
  const sub = [
    node.tech || node.version || "",
    node.metrics.openIncidents > 0
      ? `${node.metrics.openIncidents} err`
      : node.metrics.avgDurationMs !== null
        ? `${node.metrics.avgDurationMs} ms`
        : node.environment || "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    studio: "system",
    kind: node.kind === "datastore" ? "datastore" : node.kind === "release" ? "release" : "service",
    id: node.id,
    label: node.label,
    ...(sub ? { subtitle: sub } : {}),
    meta: {
      health: node.health,
      source: node.source,
      ...(node.repoPath ? { repoPath: node.repoPath } : {}),
      ...(node.version ? { version: node.version } : {}),
      ...(node.environment ? { environment: node.environment } : {}),
    },
  };
};

export type CardConnectionChip = {
  targetId: string;
  targetLabel: string;
  detail?: string | undefined;
  inferred?: boolean | undefined;
};

export function SystemComponentIcon(props: {
  id: string;
  label: string;
  kind: SystemNodeKind;
  brandSize: number;
  boxClass: string;
  unboxedBrand?: boolean | undefined;
}) {
  const brand = () => detectInfraBrand(props.id, props.label);
  return (
    <Show
      when={props.unboxedBrand && brand()}
      fallback={
        <span class={props.boxClass}>
          <Show when={brand()} fallback={<Icon name={KIND_META[props.kind].icon} />}>
            {(b) => <InfraBrandIcon brand={b()} size={props.brandSize} />}
          </Show>
        </span>
      }
    >
      {(b) => <InfraBrandIcon brand={b()} size={props.brandSize} />}
    </Show>
  );
}

const EvidencePathChips = (props: {
  paths: readonly string[];
  stack?: boolean | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) => (
  <div class={props.stack ? "grid gap-1" : "flex flex-wrap items-center gap-1.5 pt-0.5"}>
    <For each={props.paths}>
      {(path) =>
        props.onOpenIDE ? (
          <button
            type="button"
            class={
              props.stack
                ? "flex w-full cursor-pointer items-center gap-1.5 truncate rounded-xs border border-line-subtle bg-subpane px-2 py-1 text-left font-mono text-[11px] text-ink transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3 [&_svg]:flex-none"
                : "inline-flex cursor-pointer items-center gap-1 rounded-xs border border-line-subtle bg-subpane px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft transition-colors hover:border-line-accent hover:text-ink [&_svg]:size-3"
            }
            onClick={() => props.onOpenIDE?.({ path })}
          >
            <Icon name="ide" />
            <span class={props.stack ? "truncate" : undefined}>{path}</span>
          </button>
        ) : (
          <code
            class={
              props.stack
                ? "truncate rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink"
                : "rounded-xs bg-code px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft"
            }
          >
            {path}
          </code>
        )
      }
    </For>
  </div>
);

const SectionHeader = (props: { label: string; count: number }) => (
  <div class="flex items-center justify-between gap-2">
    <span class={SECTION_LABEL}>{props.label}</span>
    <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">{props.count}</span>
  </div>
);

const InspectorSection = (props: { label?: string; children: JSX.Element }) => (
  <div class="grid gap-1.5 border-b border-line-subtle pb-4">
    {props.label && <span class="text-[11px] text-ink-faint">{props.label}</span>}
    {props.children}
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
      data-selected={props.selected ? "true" : "false"}
      data-highlighted={props.connectedHighlight ? "true" : "false"}
      data-dimmed={props.dimmed ? "true" : "false"}
      data-draft={isDraft() ? "true" : "false"}
      class={`group flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-sm border bg-subpane p-0 text-left shadow-none transition-[border-color,background-color,opacity] duration-[var(--duration-fast)] ease-standard hover:border-line-strong hover:bg-row-hover data-[dimmed=true]:opacity-45 data-[highlighted=true]:border-river-deep/55 data-[selected=true]:border-river-deep data-[selected=true]:bg-accent/35 data-[selected=true]:ring-1 data-[selected=true]:ring-river-deep/25 ${isDraft() ? "border-dashed border-line-strong/80" : "border-line-subtle"}`}
      onClick={() => props.onClick()}
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}
    >
      <div class="flex min-w-0 items-start justify-between gap-2.5 px-3.5 pt-3 pb-2.5">
        <div class="flex min-w-0 items-start gap-2.5">
          <SystemComponentIcon
            id={props.node.id}
            label={props.node.label}
            kind={props.node.kind}
            brandSize={22}
            unboxedBrand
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
              {props.node.subtitle || props.node.version || t(KIND_META[props.node.kind].label)}
            </span>
          </div>
        </div>
        <div class="mt-1 flex flex-none items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-muted">
          <Show
            when={!isDraft()}
            fallback={
              <span class="rounded-pill bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
                {t("desktop.systemBadgeWorkspace")}
              </span>
            }
          >
            {props.node.metrics.openIncidents > 0 && (
              <span class="font-semibold text-danger">{props.node.metrics.openIncidents} err</span>
            )}
            {props.node.metrics.openIncidents === 0 &&
              props.node.metrics.avgDurationMs !== null && (
                <span>{formatMs(props.node.metrics.avgDurationMs)}</span>
              )}
            <span
              class={`size-2 flex-none rounded-full ${health().dot}`}
              title={t(health().label)}
            />
          </Show>
        </div>
      </div>
      <Show when={props.connections.length > 0}>
        <div class="flex flex-wrap items-center gap-1.5 border-t border-line-subtle bg-transparent px-3.5 py-1.5">
          <For
            each={props.connections.slice(0, 3)}
            keyed={(c) => `${c.targetId}:${c.detail ?? ""}`}
          >
            {(conn) => (
              <span
                class={`inline-flex max-w-full items-center gap-1 rounded-[5px] px-1.5 py-0.5 font-mono text-[10px] ${conn().inferred ? "border border-dashed border-line-subtle text-ink-faint" : "bg-code text-ink-muted"}`}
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
      </Show>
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
  const deliveryArtifacts = createMemo(() => {
    const grouped = new Map<string, string[]>();
    for (const art of props.snapshot?.deliveryArtifacts ?? [])
      grouped.set(art.tool, [...(grouped.get(art.tool) ?? []), art.path]);
    return [...grouped.entries()].map(([tool, paths]) => ({ tool, path: paths.join(", ") }));
  });
  const runtimeDetails = () => {
    const r = props.snapshot?.runtime;
    return r &&
      (r.stagingState !== "none" || r.apps.length || r.containers.length || r.environments.length)
      ? r
      : undefined;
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
            {props.snapshot?.recentIncidents[0] && (
              <span class="truncate text-ink-soft">
                — {props.snapshot.recentIncidents[0].title}
              </span>
            )}
          </div>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent text-xs font-medium text-danger hover:underline"
            onClick={() => props.actions.onOpenSignals()}
          >
            {t("desktop.systemNavSignals")} →
          </button>
        </div>
      </Show>

      <Show when={runtimeDetails()}>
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
                    <span class={`size-1.5 rounded-full ${staging().dot}`} />
                    <span>{t(staging().labelKey)}</span>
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
                    class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                    onClick={() => props.actions.onOpenEnvironments?.()}
                  >
                    {t("settingsCore.navEnvironments")} →
                  </button>
                )}
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <For each={rt().apps} keyed={(app) => app.id}>
                  {(app) => (
                    <span class="inline-flex items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2 py-1 font-mono text-[11px] text-ink">
                      <span
                        class={`size-1.5 rounded-full ${app().stagingReady ? "bg-[var(--color-success)]" : "bg-ink-faint"}`}
                      />
                      <span class="font-sans font-medium">{app().label}</span>
                      <span class="text-ink-muted">:{app().port}</span>
                      <span class="text-ink-faint">{app().healthPath}</span>
                    </span>
                  )}
                </For>
                <For each={rt().containers} keyed={(c) => c.name}>
                  {(c) => (
                    <span title={c().image || c().name} class={RUNTIME_CHIP}>
                      <span class="text-ink-faint">container</span>
                      <span class="text-ink">{c().name}</span>
                      {c().volumes.length > 0 && (
                        <span class="text-ink-faint">({c().volumes.join(", ")})</span>
                      )}
                    </span>
                  )}
                </For>
                <For each={rt().environments} keyed={(env) => env.name}>
                  {(env) => (
                    <span class={RUNTIME_CHIP}>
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
            <Show
              when={
                props.actions.onOpenIDE &&
                (props.snapshot?.architecture || (props.snapshot?.runtime.apps.length ?? 0) > 0)
              }
              fallback={
                props.snapshot?.architecture && (
                  <span class="text-ink-faint">.kabiro/system.json</span>
                )
              }
            >
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-mono text-[11px] text-ink-muted hover:text-ink [&_svg]:size-3"
                onClick={() => props.actions.onOpenIDE?.({ path: ".kabiro/system.json" })}
              >
                <Icon name="ide" />
                <span>.kabiro/system.json</span>
              </button>
            </Show>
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
                <div
                  class={
                    idx() > 0 ? "grid gap-2.5 border-t border-line-subtle pt-4" : "grid gap-2.5"
                  }
                >
                  <SectionHeader label={tier().label} count={tier().nodes.length} />
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    <For each={tier().nodes} keyed={(node) => node.id}>
                      {(node) => {
                        const isConnected = () =>
                          Boolean(
                            props.selection.focusNodeId &&
                              props.selection.connectedNodeIds.has(node().id),
                          );
                        return (
                          <ArchitectureNodeCard
                            node={node()}
                            selected={props.selection.selectedNodeId === node().id}
                            connectedHighlight={
                              isConnected() && props.selection.selectedNodeId !== node().id
                            }
                            dimmed={Boolean(props.selection.focusNodeId && !isConnected())}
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

      <Show when={(props.snapshot?.findings.length ?? 0) > 0}>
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
                      <span
                        class={`size-1.5 flex-none rounded-full ${finding().severity === "warning" ? "bg-[var(--color-warning)]" : "bg-river-deep"}`}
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
      </Show>
    </>
  );
}

export function NodeInspectorDrawer(props: {
  node: SystemTopologyNode;
  onClose: () => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenReleases?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onEditInCoding?: (() => void) | undefined;
  onDraftTicket?: (() => void) | undefined;
}) {
  const health = () => HEALTH_META[props.node.health];
  const facts = () =>
    (
      [
        props.node.version && {
          label: t("common.version"),
          value: props.node.version,
          tabular: false,
        },
        props.node.environment && {
          label: t("common.environment"),
          value: props.node.environment,
          tabular: false,
        },
        props.node.metrics.avgDurationMs !== null && {
          label: t("desktop.systemFieldLatency"),
          value: formatMs(props.node.metrics.avgDurationMs),
          tabular: true,
        },
        props.node.metrics.runs > 0 && {
          label: t("desktop.systemFieldRuns"),
          value: `${props.node.metrics.runs} (${props.node.metrics.errors} err)`,
          tabular: true,
        },
      ] as const
    ).filter((f): f is { label: string; value: string; tabular: boolean } => Boolean(f));

  return (
    <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-subpane lg:border-t-0 lg:border-l">
      <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <SystemComponentIcon
            id={props.node.id}
            label={props.node.label}
            kind={props.node.kind}
            brandSize={22}
            unboxedBrand
            boxClass="inline-grid size-7 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-4"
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

      <div class="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-5 py-4">
        {props.node.subtitle && (
          <p class="m-0 border-b border-line-subtle pb-4 text-xs leading-relaxed text-ink-soft">
            {props.node.subtitle}
          </p>
        )}
        <Show when={facts().length > 0}>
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
        {props.node.evidencePaths.length > 0 && (
          <InspectorSection label={t("desktop.systemFieldSource")}>
            <EvidencePathChips paths={props.node.evidencePaths} stack onOpenIDE={props.onOpenIDE} />
          </InspectorSection>
        )}
        <Show when={props.node.recentIncidents.length > 0}>
          <InspectorSection>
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
                    {inc().ticketId && props.onOpenTicket && (
                      <button
                        type="button"
                        class="w-fit cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                        onClick={() => props.onOpenTicket?.(inc().ticketId as string)}
                      >
                        {t("desktop.openTicket")} →
                      </button>
                    )}
                  </div>
                )}
              </For>
            </div>
          </InspectorSection>
        </Show>
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div class="flex items-center gap-1">
            {props.node.kind === "release" && props.onOpenReleases && (
              <button type="button" class={LINK_BTN} onClick={() => props.onOpenReleases?.()}>
                <Icon name="release" />
                <span>{t("desktop.systemOpenReleases")}</span>
              </button>
            )}
            {props.onDraftTicket && (
              <button type="button" class={LINK_BTN} onClick={() => props.onDraftTicket?.()}>
                <Icon name="ticket" />
                <span>{t("desktop.systemDraftTicket")}</span>
              </button>
            )}
          </div>
          {props.onEditInCoding && (
            <button
              type="button"
              class="quiet-button h-7.5 px-2.5 text-xs font-medium"
              onClick={() => props.onEditInCoding?.()}
            >
              <Icon name="ide" />
              <span>{t("desktop.systemEditInCoding")}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
