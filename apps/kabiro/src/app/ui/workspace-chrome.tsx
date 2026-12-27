import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Button } from "./button";
import { Icon } from "./icon";

type Opt<T> = T | undefined;
export interface StudioWindowChrome {
  readonly onClose?: Opt<() => void>;
  readonly closeLabel?: Opt<string>;
}

export const WINDOW_HEADER_TAB_CLASS =
  "relative -mb-px inline-flex h-[42px] flex-none cursor-pointer items-center gap-1.5 rounded-none border-0 bg-transparent px-0 text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-[current=page]:text-ink [&_svg]:size-3.5";
export const WINDOW_HEADER_TAB_INDICATOR_CLASS =
  "pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink";

export const WindowControlCluster = (p: {
  hasActions?: Opt<boolean>;
  extra?: Opt<JSX.Element>;
  onClose?: Opt<() => void>;
  closeLabel?: Opt<string>;
}) => (
  <Show when={p.extra || p.onClose}>
    {p.hasActions && <span class="mx-0.5 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />}
    <div class="window-control-cluster flex flex-none items-center gap-1">
      {p.extra}
      {p.onClose && (
        <Button
          variant="icon"
          size="sm"
          class="window-close-button rounded-pill pointer-coarse:size-9 pointer-coarse:min-h-[36px] pointer-coarse:min-w-[36px]"
          aria-label={p.closeLabel ?? t("desktop.closeWindow")}
          data-tip={p.closeLabel ?? t("common.close")}
          data-tip-speed="quick"
          onClick={() => p.onClose?.()}
        >
          <Icon name="close" />
        </Button>
      )}
    </div>
  </Show>
);

export function WindowChromeBar(p: {
  class?: Opt<string>;
  start: JSX.Element;
  center?: Opt<JSX.Element>;
  actions?: Opt<JSX.Element>;
  windowControls?: Opt<JSX.Element>;
}) {
  return (
    <header
      class={[
        "desktop-pane-header h-[42px] min-h-[42px] flex-none items-center gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5",
        p.center ? "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]" : "flex justify-between",
        p.class,
      ]}
    >
      <div class="desktop-pane-header-start flex min-w-0 items-center gap-1.5">{p.start}</div>
      {p.center && (
        <div class="desktop-pane-header-center flex min-w-0 items-center justify-center">
          {p.center}
        </div>
      )}
      <div class="desktop-pane-header-actions flex min-w-0 flex-none items-center justify-end gap-1.5">
        {p.actions}
        {p.windowControls}
      </div>
    </header>
  );
}

export const StudioChrome = (p: {
  windowChrome?: Opt<StudioWindowChrome>;
  start: JSX.Element;
  center?: Opt<JSX.Element>;
  actions?: Opt<JSX.Element>;
  hasActions?: Opt<boolean>;
}) => (
  <WindowChromeBar
    start={p.start}
    center={p.center}
    actions={p.actions}
    windowControls={
      p.windowChrome && (
        <WindowControlCluster
          hasActions={p.hasActions ?? Boolean(p.actions)}
          onClose={p.windowChrome.onClose}
          closeLabel={p.windowChrome.closeLabel}
        />
      )
    }
  />
);

export const DesktopEmpty = (p: {
  hasProjects?: Opt<boolean>;
  onChoose(): void;
  onCreate?: Opt<() => void>;
}) => (
  <div class="desktop-empty grid h-full place-items-center content-center p-6 text-center text-ink-muted">
    <div class="glass-window grid max-w-[26rem] justify-items-center gap-3 rounded-xl px-6 py-5">
      <p class="m-0 text-sm leading-[var(--leading-body)] text-ink">
        {p.hasProjects === false
          ? t(
              p.onCreate
                ? "common.desktopEmptyNoProjectsAdmin"
                : "common.desktopEmptyNoProjectsMember",
            )
          : t("common.desktopEmptyMessage")}
      </p>
      {p.hasProjects === false && p.onCreate ? (
        <Button variant="primary" size="md" onClick={() => p.onCreate?.()}>
          {t("common.createProject")}
        </Button>
      ) : p.hasProjects !== false ? (
        <Button variant="quiet" size="md" onClick={() => p.onChoose()}>
          {t("common.desktopEmptyChooseProject")}
        </Button>
      ) : null}
    </div>
  </div>
);

export const WindowHeading = (p: {
  eyebrow: string;
  title: string;
  titleID?: string;
  onClose?: () => void;
}) => (
  <header class="window-heading flex items-start justify-between gap-4 border-0 border-b border-line-subtle px-5 pt-4 pb-3 max-[760px]:px-4 max-[760px]:py-3">
    <div>
      <p class="eyebrow m-0 mb-1.5">{p.eyebrow}</p>
      <h2
        id={p.titleID}
        class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.05] font-normal tracking-[-0.02em] italic"
      >
        {p.title}
      </h2>
    </div>
    {p.onClose && (
      <button
        type="button"
        class="bare-icon"
        aria-label={t("common.closeWorkspace")}
        title={t("common.closeWorkspace")}
        onClick={() => p.onClose?.()}
      >
        <Icon name="close" />
      </button>
    )}
  </header>
);
