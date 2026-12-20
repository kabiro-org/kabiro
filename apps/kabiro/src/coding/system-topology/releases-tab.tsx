import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, lazy, Show } from "solid-js";
import type { SystemTopologySnapshot } from "#domain/system-topology";
import { formatTime, t } from "../../app/i18n/client";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { groupObservedServices } from "./system-view";

const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

export const StudioChrome = (p: {
  windowChrome?: StudioWindowChrome | undefined;
  start: JSX.Element;
  actions: JSX.Element;
}) => (
  <WindowChromeBar
    draggable={p.windowChrome?.draggable}
    onDragStart={p.windowChrome?.onDragStart}
    onContextMenu={p.windowChrome?.onContextMenu}
    start={p.start}
    actions={p.actions}
    windowControls={
      <WindowControlCluster
        hasActions
        onSwap={p.windowChrome?.onSwap}
        onClose={p.windowChrome?.onClose}
        closeLabel={p.windowChrome?.closeLabel}
      />
    }
  />
);

export function SystemReleasesTab(props: {
  projectID: string;
  headerNav: JSX.Element;
  active: boolean;
  topology: SystemTopologySnapshot | null;
  onRefresh: () => Promise<void> | void;
  onOpenSignals: () => void;
  windowChrome?: StudioWindowChrome | undefined;
}) {
  const [refreshTick, setRefreshTick] = createSignal(0);
  const envGroups = createMemo(() => groupObservedServices(props.topology?.observedServices ?? []));

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent text-ink">
      <StudioChrome
        windowChrome={props.windowChrome}
        start={props.headerNav}
        actions={
          <button
            type="button"
            class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3.5"
            onClick={() => {
              if (!props.projectID) return;
              setRefreshTick((n) => n + 1);
              void props.onRefresh();
            }}
          >
            <Icon name="refresh" />
            <span>{t("desktop.systemRefresh")}</span>
          </button>
        }
      />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="grid w-full">
          <section class="grid border-b border-line-subtle">
            <div class="flex items-center justify-between bg-subpane px-6 py-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-ink-faint">
              <span>{t("desktop.systemObservedVersionsTitle")}</span>
              <span>{t("desktop.systemEnvMatrixTitle")}</span>
            </div>
            <Show
              when={envGroups().length > 0}
              fallback={
                <div class="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle px-6 py-3 text-xs text-ink-muted">
                  <span>{t("desktop.systemObservedVersionsEmpty")}</span>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                    onClick={() => props.onOpenSignals()}
                  >
                    {t("desktop.systemConnectOtel")} →
                  </button>
                </div>
              }
            >
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={envGroups()} keyed={(g) => g.environment}>
                  {(group) => (
                    <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs transition-colors hover:bg-row-hover">
                      <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                        <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                          {group().environment}
                        </span>
                        <For
                          each={group().services}
                          keyed={(svc) => `${svc.name}:${svc.version ?? ""}`}
                        >
                          {(svc) => (
                            <span class="inline-flex items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2 py-0.5 font-mono text-[11px] text-ink">
                              <span
                                class={[
                                  "size-1.5 rounded-full",
                                  svc().errors > 0
                                    ? "bg-[var(--color-warning)]"
                                    : "bg-[var(--color-success)]",
                                ]}
                              />
                              <span>{svc().name}</span>
                              {svc().version && <span class="text-ink-muted">{svc().version}</span>}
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
          <div class="px-6 py-4">
            <PaneBoundary>
              <ReleaseSettings
                projectID={props.projectID}
                active={props.active}
                refreshTick={refreshTick()}
              />
            </PaneBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}
