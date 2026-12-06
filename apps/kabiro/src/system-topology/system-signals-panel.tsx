import { createEffect, createSignal, For, Show } from "solid-js";
import type { SystemTopologyIncidentRef } from "#domain/project/system-topology";
import { formatTime, t } from "../i18n/client";
import { MonitoringSettings } from "../monitoring/settings";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";

export function SystemSignalsPanel(props: {
  projectID: string;
  projectName: string;
  active: boolean;
  onOpenMCP: () => void;
  onOpenTicket?: ((ticketID: string, projectID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
}) {
  const [incidents, setIncidents] = createSignal<SystemTopologyIncidentRef[]>([]);

  async function loadIncidents() {
    if (!props.projectID) return;
    try {
      const snap = await serverCall(getProjectSystemTopology({ data: [props.projectID] }));
      setIncidents(snap.recentIncidents ?? []);
    } catch {
      /* MonitoringSettings below remains usable even if topology read fails */
    }
  }

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      if (!id || !active) return;
      void loadIncidents();
    },
  );

  return (
    <div class="flex h-full min-h-0 flex-col bg-window text-ink">
      <header class="flex h-12 flex-none items-center justify-between gap-3 border-b border-line-subtle px-5">
        <div class="flex min-w-0 items-center gap-2.5">
          <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
            {t("desktop.systemNavSignals")}
          </h1>
          <Show when={incidents().length > 0}>
            <span class="font-mono text-[11px] text-ink-faint">{incidents().length}</span>
          </Show>
        </div>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto grid w-full max-w-[54rem] gap-8 px-6 py-6">
          {/* Live Production Incidents Strip with 1-Click Fix in Thread */}
          <Show when={incidents().length > 0}>
            <section class="grid gap-3">
              <h2 class="m-0 font-sans text-sm font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.systemRecentSignalsTitle")}
              </h2>
              <div class="divide-y divide-line-subtle border-y border-line-subtle">
                <For each={incidents().slice(0, 10)}>
                  {(inc) => {
                    const isOpen = () =>
                      ["queued", "diagnosing", "implementing"].includes(inc.status);
                    return (
                      <div class="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                        <div class="grid min-w-0 gap-0.5">
                          <div class="flex flex-wrap items-center gap-2">
                            <span
                              class={`size-1.5 flex-none rounded-full ${
                                isOpen() ? "bg-[var(--color-danger)]" : "bg-ink-faint"
                              }`}
                            />
                            <strong class="truncate text-ink">{inc.title}</strong>
                            <span class="font-mono text-[10.5px] text-ink-faint">
                              {inc.service}
                            </span>
                            <Show when={inc.version}>
                              <span class="font-mono text-[10.5px] text-ink-muted">
                                {inc.version}
                              </span>
                            </Show>
                          </div>
                          <div class="flex flex-wrap items-center gap-2 pl-3.5 font-mono text-[10.5px] text-ink-faint">
                            <Show when={inc.environment}>
                              <span>{inc.environment}</span>
                              <span>·</span>
                            </Show>
                            <Show when={inc.route}>
                              <span>{inc.route}</span>
                              <span>·</span>
                            </Show>
                            <span>{formatTime(inc.createdAt)}</span>
                          </div>
                        </div>
                        <div class="flex items-center gap-2">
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
                            onClick={() =>
                              props.onBuildWithOrchestrator({
                                title: `Fix: ${inc.title}`,
                                prompt: `Investigate and fix production incident **${inc.title}** on service \`${inc.service}\`${inc.version ? ` (version \`${inc.version}\`)` : ""}${inc.route ? ` at route \`${inc.route}\`` : ""}${inc.error ? `: ${inc.error}` : ""}. Add a regression test verifying the fix.`,
                              })
                            }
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

          {/* OpenTelemetry Endpoints & Delivery Rules */}
          <MonitoringSettings
            active={props.active}
            embedded
            project={{ id: props.projectID, name: props.projectName }}
            onOpenMCP={props.onOpenMCP}
            onOpenTicket={props.onOpenTicket}
          />
        </div>
      </div>
    </div>
  );
}
