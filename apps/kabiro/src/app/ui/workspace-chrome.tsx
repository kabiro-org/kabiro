import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, Show } from "solid-js";
import { t } from "../i18n/client";
import { Button } from "./button";
import { Icon } from "./icon";

/**
 * Window chrome callbacks forwarded from the desktop stage into Studio workspaces
 * so Studios own a single unified 42px WindowChromeBar in both solo and split mode.
 */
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

/**
 * Canonical right-side window control cluster (Swap / extra / Close), separated
 * from view-specific actions by a crisp 1px vertical hairline when actions exist.
 */
export function WindowControlCluster(props: {
  hasActions?: boolean | undefined;
  onSwap?: (() => void) | undefined;
  extra?: JSX.Element | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  closeTipKbd?: string | undefined;
}) {
  const hasControls = () => Boolean(props.onSwap || props.extra || props.onClose);
  return (
    <Show when={hasControls()}>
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
}

/**
 * Single canonical 42px frosted-glass window titlebar surface shared across every
 * desktop pane (Board, Ticket, Wiki, IDE, Preview, Chat, Agents Studio, System Studio, Settings, Trash).
 */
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
      class={`desktop-pane-header flex h-[42px] min-h-[42px] flex-none items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 data-[draggable-header=true]:cursor-grab data-[draggable-header=true]:active:cursor-grabbing pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5${props.class ? ` ${props.class}` : ""}`}
      data-draggable-header={canDrag() ? "true" : "false"}
      draggable={canDrag() ? "true" : "false"}
      onDragStart={(event) => {
        if (!canDrag()) return;
        if (
          event.target instanceof HTMLElement &&
          event.target.closest("button, a, select, input, textarea")
        ) {
          event.preventDefault();
          return;
        }
        props.onDragStart?.(event);
      }}
      onContextMenu={(event) => props.onContextMenu?.(event)}
    >
      <div class="desktop-pane-header-start flex min-w-0 items-center gap-1.5">{props.start}</div>
      <Show when={props.center}>{props.center}</Show>
      <div class="desktop-pane-header-actions flex flex-none items-center justify-end gap-1.5">
        {props.actions}
        {props.windowControls}
      </div>
    </header>
  );
}

/**
 * Lazily mounts children on first `active === true`, then preserves their DOM & Solid state
 * hidden/inert when inactive for instant 0-ms tab returns. Automatically resets when `resetKey`
 * changes (e.g., switching projects).
 */
export function KeepMounted(props: {
  active: boolean;
  resetKey?: string | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) {
  const [mountedKey, setMountedKey] = createSignal<string | undefined>(
    props.active ? (props.resetKey ?? "__default__") : undefined,
  );
  const state = createMemo(() => ({ active: props.active, key: props.resetKey ?? "__default__" }), {
    equals: (a, b) => a.active === b.active && a.key === b.key,
  });

  createEffect(state, ({ active, key }) => {
    if (active) {
      setMountedKey(key);
    } else if (mountedKey() && mountedKey() !== key) {
      setMountedKey(undefined);
    }
  });

  return (
    <Show when={mountedKey()} keyed>
      {(_key) => (
        <div
          class={props.class ? `${props.class} [&[hidden]]:hidden` : "[&[hidden]]:hidden"}
          hidden={!props.active}
          inert={!props.active}
        >
          {props.children}
        </div>
      )}
    </Show>
  );
}

export function DesktopEmpty(props: { onChoose(): void }) {
  return (
    <div class="desktop-empty grid h-full place-items-center content-center gap-3 text-center text-ink-muted">
      <p class="m-0 rounded-control bg-chrome px-4 py-2 text-ink [backdrop-filter:var(--backdrop-chrome)]">
        {t("common.desktopEmptyMessage")}
      </p>
      <button type="button" class="quiet-button" onClick={props.onChoose}>
        {t("common.desktopEmptyChooseProject")}
      </button>
    </div>
  );
}

export function WindowHeading(props: {
  eyebrow: string;
  title: string;
  titleID?: string;
  description?: string;
  onClose?: () => void;
}) {
  return (
    <header class="window-heading flex items-start justify-between gap-4 border-0 border-b border-line-subtle px-5 pt-4 pb-3 max-[760px]:px-4 max-[760px]:py-3">
      <div>
        <p class="m-0 mb-1.5 font-mono text-xs font-medium tracking-[0.08em] text-river-deep uppercase">
          {props.eyebrow}
        </p>
        <h2
          id={props.titleID}
          class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.05] font-normal tracking-[-0.02em] italic"
        >
          {props.title}
        </h2>
        <Show when={props.description}>
          <span class="mt-2 block max-w-[44rem] text-sm leading-[1.6] text-ink-muted">
            {props.description}
          </span>
        </Show>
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
}
