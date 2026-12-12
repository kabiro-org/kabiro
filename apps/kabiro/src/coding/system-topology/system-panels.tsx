import type { JSX } from "@solidjs/web";
import { createMemo, For, lazy, Show } from "solid-js";
import type {
  ObservedOtelService,
  SystemTopologyIncidentRef,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { formatTime, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { serverCall } from "../../platform/server-functions/result";
import { getProjectSystemTopology } from "../../platform/server-functions/system-topology";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

const MonitoringSettings = lazy(() =>
  import("../../integrations/monitoring/settings").then((m) => ({ default: m.MonitoringSettings })),
);
const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

const OPEN_INCIDENT_STATUSES = new Set([
  "queued",
  "diagnosing",
  "prepared",
  "blocked",
  "uncertain",
]);

type ObservedEnvironmentGroup = {
  environment: string;
  services: ObservedOtelService[];
};

function groupObservedByEnvironment(
  snapshot: SystemTopologySnapshot | null,
): ObservedEnvironmentGroup[] {
  if (!snapshot) return [];
  const byEnv = new Map<string, ObservedOtelService[]>();
  const add = (env: string, svc: ObservedOtelService) => {
    const list = byEnv.get(env) ?? [];
    if (!list.some((s) => s.name === svc.name && s.version === svc.version)) {
      list.push(svc);
    }
    byEnv.set(env, list);
  };
  for (const svc of snapshot.observedServices) {
    add(svc.environment || "default", svc);
  }
  if (byEnv.size === 0) {
    for (const node of snapshot.nodes) {
      if (
        (node.kind === "service" || node.kind === "agent") &&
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
  sharedTopology?: SystemTopologySnapshot | null | undefined;
  onRefresh?: (() => Promise<void> | void) | undefined;
  onOpenSignals?: (() => void) | undefined;
  onCloseWindow?: (() => void) | undefined;
}) {
  const isControlled = () => props.onRefresh !== undefined;
  const localQuery = createLiveQuery<SystemTopologySnapshot | null>({
    scope: () => (!isControlled() && props.projectID && props.active ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
    staleCacheKey: (projectId) => `system-releases:${projectId}`,
    fetch: (projectID, signal) =>
      serverCall(
        getProjectSystemTopology({ data: [projectID], ...(signal ? { signal } : {}) }),
      ).catch(() => null),
    fallbackError: "",
  });

  const snapshot = createMemo(() =>
    isControlled() ? (props.sharedTopology ?? null) : (localQuery.data() ?? null),
  );
  const envGroups = createMemo(() => groupObservedByEnvironment(snapshot()));

  async function refresh() {
    if (!props.projectID) return;
    if (props.onRefresh) {
      await props.onRefresh();
      return;
    }
    await localQuery.reload();
  }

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
        <div class="flex flex-none items-center gap-1.5">
          <button
            type="button"
            class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            onClick={() => void refresh()}
          >
            <Icon name="refresh" />
            <span>{t("desktop.systemRefresh")}</span>
          </button>
          <Show when={props.onCloseWindow}>
            {(close) => (
              <button
                type="button"
                class="inline-grid size-7 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                aria-label={t("desktop.closeWindow")}
                title={t("desktop.closeWindow")}
                onClick={() => close()()}
              >
                <Icon name="close" />
              </button>
            )}
          </Show>
        </div>
      </header>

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
                <For each={envGroups()}>
                  {(group) => (
                    <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                      <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                        <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                          {group.environment}
                        </span>
                        <For each={group.services}>
                          {(svc) => (
                            <span class="inline-flex items-center gap-1.5 rounded-md border border-line-subtle bg-card px-2 py-0.5 font-mono text-[11px] text-ink">
                              <span
                                class={`size-1.5 rounded-full ${
                                  svc.errors > 0
                                    ? "bg-[var(--color-warning)]"
                                    : "bg-[var(--color-success)]"
                                }`}
                              />
                              <span>{svc.name}</span>
                              <Show when={svc.version}>
                                {(ver) => <span class="text-ink-muted">{ver()}</span>}
                              </Show>
                            </span>
                          )}
                        </For>
                      </div>
                      <Show when={group.services[0]?.lastSeenAt}>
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
              <ReleaseSettings projectID={props.projectID} active={props.active} embedded />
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
  sharedIncidents?: readonly SystemTopologyIncidentRef[] | null | undefined;
  onOpenStudioOrchestrator?: ((handoff: StudioOrchestratorHandoff) => void) | undefined;
  onOpenMCP: () => void;
  onOpenTicket?: ((ticketID: string, projectID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
  onCloseWindow?: (() => void) | undefined;
}) {
  const isControlled = () => props.sharedIncidents !== undefined;
  const localQuery = createLiveQuery<SystemTopologyIncidentRef[]>({
    scope: () => (!isControlled() && props.projectID && props.active ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
    staleCacheKey: (projectId) => `system-signals:${projectId}`,
    fetch: async (projectID, signal) => {
      try {
        const snap = await serverCall(
          getProjectSystemTopology({ data: [projectID], ...(signal ? { signal } : {}) }),
        );
        return snap.recentIncidents ?? [];
      } catch {
        return [];
      }
    },
    fallbackError: "",
  });

  const incidents = createMemo(() =>
    isControlled() ? (props.sharedIncidents ?? []) : (localQuery.data() ?? []),
  );

  return (
    <PaneBoundary>
      <MonitoringSettings
        active={props.active}
        embedded
        headerNav={props.headerNav}
        onCloseWindow={props.onCloseWindow}
        project={{ id: props.projectID, name: props.projectName }}
        onOpenMCP={props.onOpenMCP}
        onOpenTicket={props.onOpenTicket}
        topContent={
          <Show when={incidents().length > 0}>
            <section class="grid border-b border-line-subtle">
              <div class="px-6 pt-4 pb-2">
                <h2 class="m-0 font-sans text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
                  {t("desktop.systemRecentSignalsTitle")}
                </h2>
              </div>
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={incidents().slice(0, 10)}>
                  {(inc) => {
                    const isOpen = () => OPEN_INCIDENT_STATUSES.has(inc.status);
                    return (
                      <div class="flex flex-wrap items-center justify-between gap-3 px-6 py-2.5 text-xs hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                        <div class="flex min-w-0 flex-wrap items-center gap-2">
                          <span
                            class={`size-1.5 flex-none rounded-full ${
                              isOpen() ? "bg-[var(--color-danger)]" : "bg-ink-faint"
                            }`}
                          />
                          <strong class="truncate text-ink">{inc.title}</strong>
                          <span class="font-mono text-[10.5px] text-ink-faint">{inc.service}</span>
                          <Show when={inc.version}>
                            <span class="font-mono text-[10.5px] text-ink-muted">
                              {inc.version}
                            </span>
                          </Show>
                          <Show when={inc.route}>
                            <span class="font-mono text-[10.5px] text-ink-faint">{inc.route}</span>
                          </Show>
                        </div>
                        <div class="flex flex-none items-center gap-2.5">
                          <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                            {formatTime(inc.createdAt)}
                          </span>
                          <Show when={inc.ticketId && props.onOpenTicket}>
                            <button
                              type="button"
                              class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-river-deep hover:bg-code"
                              onClick={() =>
                                props.onOpenTicket?.(inc.ticketId ?? "", props.projectID)
                              }
                            >
                              {t("desktop.systemOpenTicket")}
                            </button>
                          </Show>
                          <button
                            type="button"
                            class="cursor-pointer rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-[11px] font-medium text-ink-soft hover:border-line-accent hover:text-ink"
                            onClick={() => {
                              if (props.onOpenStudioOrchestrator) {
                                props.onOpenStudioOrchestrator({
                                  focus: {
                                    studio: "system",
                                    kind: "incident",
                                    id: inc.id,
                                    label: inc.service,
                                    subtitle: inc.version || inc.route || inc.status,
                                    meta: {
                                      incidentId: inc.id,
                                      title: inc.title.slice(0, 200),
                                      ...(inc.route ? { route: inc.route } : {}),
                                      ...(inc.version ? { version: inc.version } : {}),
                                    },
                                  },
                                  message: `Investigate and help fix "${inc.title}" on ${inc.service}.`,
                                  autoSend: true,
                                });
                                return;
                              }
                              props.onBuildWithOrchestrator({
                                title: `Fix: ${inc.title}`,
                                prompt: `Investigate and fix "${inc.title}" on ${inc.service}.`,
                              });
                            }}
                          >
                            {t("desktop.systemFixInThread")}
                          </button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </section>
          </Show>
        }
      />
    </PaneBoundary>
  );
}
