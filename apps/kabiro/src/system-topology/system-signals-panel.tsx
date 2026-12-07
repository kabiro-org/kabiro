import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { SystemTopologyIncidentRef } from "#domain/project/system-topology";
import { DeliverySettings } from "../delivery/settings";
import { formatTime, t } from "../i18n/client";
import { MonitoringSettings } from "../monitoring/settings";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

export function SystemSignalsPanel(props: {
  projectID: string;
  projectName: string;
  headerNav?: JSX.Element | undefined;
  active: boolean;
  sharedIncidents?: readonly SystemTopologyIncidentRef[] | undefined;
  onOpenStudioOrchestrator?: ((handoff: StudioOrchestratorHandoff) => void) | undefined;
  onOpenMCP: () => void;
  onOpenTicket?: ((ticketID: string, projectID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
}) {
  const [localIncidents, setLocalIncidents] = createSignal<SystemTopologyIncidentRef[]>([]);
  const incidents = createMemo(() => props.sharedIncidents ?? localIncidents());

  async function loadIncidents() {
    if (!props.projectID || props.sharedIncidents !== undefined) return;
    try {
      const snap = await serverCall(getProjectSystemTopology({ data: [props.projectID] }));
      setLocalIncidents(snap.recentIncidents ?? []);
    } catch {
      /* MonitoringSettings remains usable even if topology read fails */
    }
  }

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      if (!id || !active || props.sharedIncidents !== undefined) return;
      void loadIncidents();
    },
  );

  return (
    <MonitoringSettings
      active={props.active}
      embedded
      headerNav={props.headerNav}
      project={{ id: props.projectID, name: props.projectName }}
      onOpenMCP={props.onOpenMCP}
      onOpenTicket={props.onOpenTicket}
      footer={(projectID) => <DeliverySettings projectID={projectID} active={props.active} />}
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
                  const isOpen = () =>
                    ["queued", "diagnosing", "implementing"].includes(inc.status);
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
                          <span class="font-mono text-[10.5px] text-ink-muted">{inc.version}</span>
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
  );
}
