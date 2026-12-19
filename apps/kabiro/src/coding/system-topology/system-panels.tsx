import type { JSX } from "@solidjs/web";
import { createMemo, For, lazy, Show } from "solid-js";
import type {
  ObservedOtelService,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { formatTime, t } from "../../app/i18n/client";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

const MonitoringSettings = lazy(() =>
  import("../../integrations/monitoring/settings").then((m) => ({ default: m.MonitoringSettings })),
);
const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

const ROW_HOVER_CLASS = "hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]";

function groupObservedByEnvironment(snapshot: SystemTopologySnapshot | null) {
  if (!snapshot) return [];
  const byEnv = new Map<string, ObservedOtelService[]>();
  const add = (env: string, svc: ObservedOtelService) => {
    const list = byEnv.get(env) ?? [];
    if (!list.some((s) => s.name === svc.name && s.version === svc.version)) list.push(svc);
    byEnv.set(env, list);
  };
  for (const svc of snapshot.observedServices) add(svc.environment || "default", svc);
  if (byEnv.size === 0) {
    for (const node of snapshot.nodes) {
      if (
        (node.kind === "app" || node.kind === "service" || node.kind === "worker") &&
        (node.environment || node.version)
      ) {
        add(node.environment || "default", {
          name: node.label,
          version: node.version,
          environment: node.environment,
          runs: node.metrics.runs,
          errors: node.metrics.errors,
          avgDurationMs: node.metrics.avgDurationMs ?? 0,
          lastSeenAt: "",
        });
      }
    }
  }
  return [...byEnv.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([environment, services]) => ({ environment, services }));
}

export function SystemReleasesPanel(props: {
  projectID: string;
  headerNav?: JSX.Element | undefined;
  active: boolean;
  sharedTopology: SystemTopologySnapshot | null;
  onRefresh: () => Promise<void> | void;
  onOpenSignals?: (() => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
}) {
  const envGroups = createMemo(() => groupObservedByEnvironment(props.sharedTopology));
  let reloadReleases: (() => Promise<void>) | undefined;

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent text-ink">
      <WindowChromeBar
        draggable={props.windowChrome?.draggable}
        onDragStart={props.windowChrome?.onDragStart}
        onContextMenu={props.windowChrome?.onContextMenu}
        start={
          <Show
            when={props.headerNav}
            fallback={
              <h1 class="m-0 flex-none font-sans text-sm font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("common.releases")}
              </h1>
            }
          >
            {props.headerNav}
          </Show>
        }
        actions={
          <button
            type="button"
            class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3.5"
            onClick={() => {
              if (!props.projectID) return;
              void Promise.all([props.onRefresh(), reloadReleases?.()]);
            }}
          >
            <Icon name="refresh" />
            <span>{t("desktop.systemRefresh")}</span>
          </button>
        }
        windowControls={
          <WindowControlCluster
            hasActions
            onSwap={props.windowChrome?.onSwap}
            onClose={props.windowChrome?.onClose}
            closeLabel={props.windowChrome?.closeLabel}
          />
        }
      />

      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="grid w-full">
          {/* Live OTLP Observed Versions per Environment (zero cloud credentials required) */}
          <section class="grid border-b border-line-subtle">
            <div class="flex items-center justify-between bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-6 py-1.5 font-mono text-[10.5px] font-medium tracking-[0.04em] text-ink-faint uppercase">
              <span>{t("desktop.systemObservedVersionsTitle")}</span>
              <span>{t("desktop.systemEnvMatrixTitle")}</span>
            </div>
            <Show
              when={envGroups().length > 0}
              fallback={
                <div class="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle px-6 py-3 text-xs text-ink-muted">
                  <span>{t("desktop.systemObservedVersionsEmpty")}</span>
                  <Show when={props.onOpenSignals}>
                    {(openSignals) => (
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                        onClick={() => openSignals()()}
                      >
                        {t("desktop.systemConnectOtel")} →
                      </button>
                    )}
                  </Show>
                </div>
              }
            >
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={envGroups()} keyed={(g) => g.environment}>
                  {(group) => (
                    <div
                      class={[
                        "flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs",
                        ROW_HOVER_CLASS,
                      ]}
                    >
                      <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                        <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                          {group().environment}
                        </span>
                        <For
                          each={group().services}
                          keyed={(svc) => `${svc.name}:${svc.version ?? ""}`}
                        >
                          {(svc) => (
                            <span class="inline-flex items-center gap-1.5 rounded-md border border-line-subtle bg-card px-2 py-0.5 font-mono text-[11px] text-ink">
                              <span
                                class={[
                                  "size-1.5 rounded-full",
                                  svc().errors > 0
                                    ? "bg-[var(--color-warning)]"
                                    : "bg-[var(--color-success)]",
                                ]}
                              />
                              <span>{svc().name}</span>
                              <Show when={svc().version}>
                                {(ver) => <span class="text-ink-muted">{ver()}</span>}
                              </Show>
                            </span>
                          )}
                        </For>
                      </div>
                      <Show when={group().services[0]?.lastSeenAt}>
                        {(at) => (
                          <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                            {formatTime(at())}
                          </span>
                        )}
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </section>

          {/* Immutable Release Ledger & Access */}
          <div class="px-6 py-4">
            <PaneBoundary>
              <ReleaseSettings
                projectID={props.projectID}
                active={props.active}
                reloadRef={(fn) => {
                  reloadReleases = fn;
                }}
              />
            </PaneBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}

export function SystemSignalsPanel(props: {
  projectID: string;
  projectName: string;
  headerNav?: JSX.Element | undefined;
  active: boolean;
  onOpenStudioOrchestrator?: ((handoff: StudioOrchestratorHandoff) => void) | undefined;
  onOpenMCP: () => void;
  onOpenTicket?: ((ticketID: string, projectID: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
}) {
  return (
    <PaneBoundary>
      <MonitoringSettings
        active={props.active}
        embedded
        headerNav={props.headerNav}
        windowChrome={props.windowChrome}
        project={{ id: props.projectID, name: props.projectName }}
        onOpenMCP={props.onOpenMCP}
        onOpenTicket={props.onOpenTicket}
        onFixIncident={
          props.onOpenStudioOrchestrator
            ? (item, hookName) =>
                props.onOpenStudioOrchestrator?.({
                  focus: {
                    studio: "system",
                    kind: "incident",
                    id: item.id,
                    label: hookName,
                    subtitle: item.state,
                    meta: {
                      incidentId: item.id,
                      title: item.title.slice(0, 200),
                    },
                  },
                  message: `Investigate and help fix "${item.title}" from ${hookName}.`,
                  autoSend: true,
                })
            : undefined
        }
      />
    </PaneBoundary>
  );
}
