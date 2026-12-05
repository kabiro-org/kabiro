import { Show } from "solid-js";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { PlanningSyncStatus } from "../zero/sync-status";

type SyncQueries = Parameters<typeof PlanningSyncStatus>[0]["queries"];

export function DesktopMenuBackdrop(props: { open: () => boolean; onClose: () => void }) {
  return (
    <Show when={props.open()}>
      <button
        type="button"
        class="popover-backdrop"
        aria-label={t("desktop.closeMenu")}
        tabindex={-1}
        onClick={() => props.onClose()}
      />
    </Show>
  );
}

export function DesktopNotices(props: {
  onNoticesRef: (element: HTMLDivElement) => void;
  pendingNavigation: () => boolean;
  navigationFailure: () => string | undefined;
  onRetryNavigation: () => void;
  error: () => string;
  onDismissError?: (() => void) | undefined;
  syncQueries: () => SyncQueries;
  syncError: () => string;
  onRetrySync: () => Promise<void>;
}) {
  return (
    <div
      class="desktop-notices pointer-events-none absolute top-[var(--notices-top)] left-1/2 z-[var(--layer-toast)] flex w-[min(var(--notice-max-width),calc(100%-var(--space-8)))] -translate-x-1/2 flex-col gap-2 [--notices-top:calc(var(--desktop-gutter,10px)+env(safe-area-inset-top,0px))] in-[.kabiro-desktop[data-space]]:[--notices-top:calc(var(--desktop-gutter,10px)+var(--top-dock-height,44px)+var(--desktop-gutter,10px)+env(safe-area-inset-top,0px))] [&_.sync-notice_button]:pointer-events-auto"
      ref={(element) => props.onNoticesRef(element)}
    >
      <Show when={props.pendingNavigation()}>
        <div
          class="sync-notice glass-menu flex flex-wrap items-center gap-3 rounded-sm px-3 py-2 text-sm text-ink [&>span]:min-w-0 [&>span]:flex-[1_1_var(--notice-text-min-width)]"
          role="status"
          data-transient
        >
          <span>{t("desktop.openingLinkedView")}</span>
        </div>
      </Show>
      <Show when={props.navigationFailure()}>
        <div
          class="sync-notice glass-menu flex flex-wrap items-center gap-3 rounded-sm px-3 py-2 text-sm text-ink [&>span]:min-w-0 [&>span]:flex-[1_1_var(--notice-text-min-width)] [&>button]:ml-auto [&>button]:shrink-0"
          role="alert"
        >
          <span>{props.navigationFailure() || unavailableLink}</span>
          <button type="button" class="quiet-button" onClick={() => props.onRetryNavigation()}>
            {t("desktop.retryLink")}
          </button>
        </div>
      </Show>
      <Show when={props.error()}>
        <div
          class="error-toast pointer-events-auto flex items-start justify-between gap-2 m-0 rounded-sm border border-line-danger bg-danger-surface px-3 py-2 text-sm leading-[1.6] text-danger shadow-float"
          role="alert"
        >
          <p class="m-0 min-w-0 flex-1 [overflow-wrap:anywhere]">
            {plainErrorMessage(props.error())}
          </p>
          <Show when={props.onDismissError}>
            {(dismiss) => (
              <button
                type="button"
                class="bare-icon -my-0.5 -mr-1 inline-grid size-6 flex-none place-items-center rounded-xs border-0 bg-transparent p-0 text-danger/80 shadow-none hover:bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] hover:text-danger"
                aria-label={t("common.dismiss")}
                onClick={() => dismiss()()}
              >
                <span aria-hidden="true">×</span>
              </button>
            )}
          </Show>
        </div>
      </Show>
      <PlanningSyncStatus
        queries={props.syncQueries()}
        readError={props.syncError()}
        onRetry={props.onRetrySync}
      />
    </div>
  );
}
