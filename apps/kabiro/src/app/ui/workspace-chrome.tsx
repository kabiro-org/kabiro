import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Button } from "./button";
import { Icon } from "./icon";

export interface StudioWindowChrome {
  readonly draggable?: boolean | undefined;
  readonly onDragStart?: ((event: DragEvent) => void) | undefined;
  readonly onContextMenu?: ((event: MouseEvent) => void) | undefined;
  readonly onSwap?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly closeLabel?: string | undefined;
}

export const WINDOW_HEADER_TAB_CLASS =
  "relative -mb-px inline-flex h-[42px] flex-none cursor-pointer items-center gap-1.5 rounded-none border-0 bg-transparent px-0 text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-[current=page]:text-ink [&_svg]:size-3.5";
export const WINDOW_HEADER_TAB_INDICATOR_CLASS =
  "pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink";

export const WindowControlCluster = (props: {
  hasActions?: boolean | undefined;
  onSwap?: (() => void) | undefined;
  extra?: JSX.Element | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  closeTipKbd?: string | undefined;
}) => (
  <Show when={props.onSwap || props.extra || props.onClose}>
    <Show when={props.hasActions}>
      <span class="mx-0.5 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />
    </Show>
    <div class="window-control-cluster flex flex-none items-center gap-1">
      {props.extra}
      <Show when={props.onSwap}>
        {(onSwap) => (
          <Button
            variant="icon"
            size="sm"
            class="window-swap-button rounded-pill"
            aria-label={t("desktop.swapLeftRight")}
            data-tip={t("desktop.swapLeftRight")}
            data-tip-speed="quick"
            onClick={() => onSwap()()}
          >
            <span aria-hidden="true" class="text-[13px] leading-none font-medium">
              ⇄
            </span>
          </Button>
        )}
      </Show>
      <Show when={props.onClose}>
        {(onClose) => (
          <Button
            variant="icon"
            size="sm"
            class="window-close-button rounded-pill pointer-coarse:size-9 pointer-coarse:min-h-[36px] pointer-coarse:min-w-[36px]"
            aria-label={props.closeLabel ?? t("desktop.closeWindow")}
            data-tip={props.closeLabel ?? t("common.close")}
            data-tip-kbd={props.closeTipKbd}
            data-tip-speed="quick"
            onClick={() => onClose()()}
          >
            <Icon name="close" />
          </Button>
        )}
      </Show>
    </div>
  </Show>
);

export function WindowChromeBar(props: {
  class?: string | undefined;
  draggable?: boolean | undefined;
  onDragStart?: ((event: DragEvent) => void) | undefined;
  onContextMenu?: ((event: MouseEvent) => void) | undefined;
  start: JSX.Element;
  center?: JSX.Element | undefined;
  actions?: JSX.Element | undefined;
  windowControls?: JSX.Element | undefined;
}) {
  const canDrag = () => Boolean(props.draggable && props.onDragStart);
  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: Window titlebar acts as a drag handle and context menu target; Swap and Close buttons provide keyboard parity. */
    <header
      class={[
        "desktop-pane-header h-[42px] min-h-[42px] flex-none items-center gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 data-[draggable-header=true]:cursor-grab data-[draggable-header=true]:active:cursor-grabbing pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5",
        props.center ? "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]" : "flex justify-between",
        props.class,
      ]}
      data-draggable-header={canDrag() ? "true" : "false"}
      draggable={canDrag() ? "true" : "false"}
      onDragStart={(e) => {
        if (!canDrag()) return;
        if (
          e.target instanceof HTMLElement &&
          e.target.closest("button, a, select, input, textarea")
        )
          return e.preventDefault();
        props.onDragStart?.(e);
      }}
      onContextMenu={(e) => props.onContextMenu?.(e)}
    >
      <div class="desktop-pane-header-start flex min-w-0 items-center gap-1.5">{props.start}</div>
      <Show when={props.center}>
        <div class="desktop-pane-header-center flex min-w-0 items-center justify-center">
          {props.center}
        </div>
      </Show>
      <div class="desktop-pane-header-actions flex min-w-0 flex-none items-center justify-end gap-1.5">
        {props.actions}
        {props.windowControls}
      </div>
    </header>
  );
}

export const StudioChrome = (props: {
  windowChrome?: StudioWindowChrome | undefined;
  start: JSX.Element;
  center?: JSX.Element | undefined;
  actions?: JSX.Element | undefined;
  hasActions?: boolean | undefined;
}) => (
  <WindowChromeBar
    draggable={props.windowChrome?.draggable}
    onDragStart={props.windowChrome?.onDragStart}
    onContextMenu={props.windowChrome?.onContextMenu}
    start={props.start}
    center={props.center}
    actions={props.actions}
    windowControls={
      props.windowChrome ? (
        <WindowControlCluster
          hasActions={props.hasActions ?? Boolean(props.actions)}
          onSwap={props.windowChrome.onSwap}
          onClose={props.windowChrome.onClose}
          closeLabel={props.windowChrome.closeLabel}
        />
      ) : undefined
    }
  />
);

export const DesktopEmpty = (props: {
  hasProjects?: boolean | undefined;
  onChoose(): void;
  onCreate?: (() => void) | undefined;
}) => (
  <div class="desktop-empty grid h-full place-items-center content-center p-6 text-center text-ink-muted">
    <div class="glass-window grid max-w-[26rem] justify-items-center gap-3 rounded-xl px-6 py-5">
      <p class="m-0 text-sm leading-[var(--leading-body)] text-ink">
        {props.hasProjects === false
          ? props.onCreate
            ? t("common.desktopEmptyNoProjectsAdmin")
            : t("common.desktopEmptyNoProjectsMember")
          : t("common.desktopEmptyMessage")}
      </p>
      <Show
        when={props.hasProjects === false && props.onCreate}
        fallback={
          <Show when={props.hasProjects !== false}>
            <button type="button" class="quiet-button" onClick={() => props.onChoose()}>
              {t("common.desktopEmptyChooseProject")}
            </button>
          </Show>
        }
      >
        {(create) => (
          <button type="button" class="primary-button" onClick={() => create()()}>
            {t("common.createProject")}
          </button>
        )}
      </Show>
    </div>
  </div>
);

export const WindowHeading = (props: {
  eyebrow: string;
  title: string;
  titleID?: string;
  onClose?: () => void;
}) => (
  <header class="window-heading flex items-start justify-between gap-4 border-0 border-b border-line-subtle px-5 pt-4 pb-3 max-[760px]:px-4 max-[760px]:py-3">
    <div>
      <p class="eyebrow m-0 mb-1.5">{props.eyebrow}</p>
      <h2
        id={props.titleID}
        class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.05] font-normal tracking-[-0.02em] italic"
      >
        {props.title}
      </h2>
    </div>
    <Show when={props.onClose}>
      {(onClose) => (
        <button
          type="button"
          class="bare-icon"
          aria-label={t("common.closeWorkspace")}
          title={t("common.closeWorkspace")}
          onClick={() => onClose()()}
        >
          <Icon name="close" />
        </button>
      )}
    </Show>
  </header>
);
