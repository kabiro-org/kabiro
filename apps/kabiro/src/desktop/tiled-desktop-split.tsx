import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../i18n/client";
import { clampSplitRatio, MIN_SPLIT_PANE_PX, SPLIT_DIVIDER_PX } from "./desktop-space-state";

export interface TiledDesktopSplitProps {
  split: boolean;
  narrow: boolean;
  defaultRatio: number;
  primaryLabel: string;
  secondaryLabel: string;
  activeNarrowPane: "primary" | "secondary";
  onNarrowPaneChange: (pane: "primary" | "secondary") => void;
  ratioKey?: string | undefined;
  hidden?: boolean | undefined;
  children: JSX.Element;
}

export function TiledDesktopSplit(props: TiledDesktopSplitProps) {
  let container: HTMLDivElement | undefined;
  const [ratios, setRatios] = createSignal<Record<string, number>>({});
  const [dragging, setDragging] = createSignal(false);

  const key = () => props.ratioKey ?? "default";
  const currentRatio = () => ratios()[key()] ?? props.defaultRatio;

  function setRatio(next: number) {
    const width = container?.clientWidth ?? 1200;
    const clamped = clampSplitRatio(next, width, MIN_SPLIT_PANE_PX, SPLIT_DIVIDER_PX);
    setRatios((previous) => ({ ...previous, [key()]: clamped }));
  }

  const RESIZE_DRAG_THRESHOLD_PX = 4;
  let pendingResize: { pointerId: number; downX: number } | undefined;

  createEffect(
    () => [props.split, props.narrow] as const,
    ([split, narrow]) => {
      if (!split || narrow) {
        pendingResize = undefined;
        setDragging(false);
      }
    },
  );

  function updateFromClientX(clientX: number) {
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    const usable = Math.max(1, bounds.width - SPLIT_DIVIDER_PX);
    const offset = clientX - bounds.left - SPLIT_DIVIDER_PX / 2;
    setRatio((offset / usable) * 100);
  }

  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !props.split || props.narrow) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    pendingResize = { pointerId: event.pointerId, downX: event.clientX };
  }

  function onPointerMove(event: PointerEvent) {
    if (!dragging()) {
      if (
        !pendingResize ||
        pendingResize.pointerId !== event.pointerId ||
        Math.abs(event.clientX - pendingResize.downX) < RESIZE_DRAG_THRESHOLD_PX
      ) {
        return;
      }
      setDragging(true);
    }
    updateFromClientX(event.clientX);
  }

  function onPointerUp(event: PointerEvent) {
    if (pendingResize?.pointerId === event.pointerId) pendingResize = undefined;
    if (dragging()) setDragging(false);
    const element = event.currentTarget as HTMLElement;
    if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
  }

  function onKeyDown(event: KeyboardEvent) {
    const step = event.shiftKey ? 10 : 5;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setRatio(currentRatio() - step);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setRatio(currentRatio() + step);
    } else if (event.key === "Home") {
      event.preventDefault();
      setRatio(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setRatio(100);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setRatio(props.defaultRatio);
    }
  }

  const desktopSplit = () => props.split && !props.narrow;

  return (
    <div
      ref={container}
      class="tiled-desktop-split group/split flex size-full min-h-0 min-w-0 flex-col gap-2 [&[hidden]]:hidden data-[dragging=true]:cursor-col-resize data-[dragging=true]:select-none"
      hidden={props.hidden}
      data-split={desktopSplit() ? "true" : "false"}
      data-narrow={props.narrow ? "true" : "false"}
      data-narrow-pane={props.activeNarrowPane}
      data-dragging={dragging() ? "true" : "false"}
      style={{
        "--split-primary": `${currentRatio()}%`,
      }}
    >
      <Show when={props.split && props.narrow}>
        <nav
          class="tiled-split-narrow-tabs glass-chrome grid flex-none grid-cols-2 gap-1 rounded-md p-1"
          aria-label={t("desktop.splitPanesAria")}
        >
          <button
            type="button"
            class="tiled-split-narrow-tab min-h-9 overflow-hidden text-ellipsis whitespace-nowrap rounded-sm px-3 py-1 text-center text-sm font-medium text-ink-muted aria-pressed:bg-accent-strong aria-pressed:font-semibold aria-pressed:text-river-deep aria-pressed:shadow-control-active pointer-coarse:min-h-[var(--touch-target)]"
            aria-pressed={props.activeNarrowPane === "primary" ? "true" : "false"}
            onClick={() => props.onNarrowPaneChange("primary")}
          >
            {props.primaryLabel}
          </button>
          <button
            type="button"
            class="tiled-split-narrow-tab min-h-9 overflow-hidden text-ellipsis whitespace-nowrap rounded-sm px-3 py-1 text-center text-sm font-medium text-ink-muted aria-pressed:bg-accent-strong aria-pressed:font-semibold aria-pressed:text-river-deep aria-pressed:shadow-control-active pointer-coarse:min-h-[var(--touch-target)]"
            aria-pressed={props.activeNarrowPane === "secondary" ? "true" : "false"}
            onClick={() => props.onNarrowPaneChange("secondary")}
          >
            {props.secondaryLabel}
          </button>
        </nav>
      </Show>
      <div class="tiled-split-panes relative grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-0 group-data-[split=true]/split:grid-cols-[minmax(320px,var(--split-primary,55%))_10px_minmax(320px,1fr)] [&>.tiled-split-pane]:relative [&>.tiled-split-pane]:inset-auto [&>.tiled-split-pane]:m-0 [&>.tiled-split-pane]:flex [&>.tiled-split-pane]:size-full [&>.tiled-split-pane]:min-h-0 [&>.tiled-split-pane]:min-w-0 [&>.tiled-split-pane]:flex-col [&>.tiled-split-pane]:text-ink [&>.tiled-split-pane]:animate-[window-in_var(--duration-normal)_var(--ease-enter)] [&>.tiled-split-pane[hidden]]:hidden [&>.tiled-split-pane:not(.is-solo-board)]:overflow-hidden [&>.tiled-split-pane:not(.is-solo-board)]:glass-window [&>.tiled-split-pane.is-solo-board]:overflow-visible [&>.tiled-split-pane.is-solo-board]:rounded-none [&>.tiled-split-pane.is-solo-board]:border-0 [&>.tiled-split-pane.is-solo-board]:bg-transparent [&>.tiled-split-pane.is-solo-board]:shadow-none [&>.tiled-split-pane[data-slot=primary]]:col-start-1 [&>.tiled-split-pane[data-slot=primary]]:row-start-1 [&>.tiled-split-pane[data-slot=secondary]]:col-start-3 [&>.tiled-split-pane[data-slot=secondary]]:row-start-1 group-data-[split=false]/split:[&>.tiled-split-pane[data-slot=secondary]]:col-start-1">
        {props.children}
        <Show when={desktopSplit()}>
          <hr
            class="tiled-split-divider relative col-start-2 row-start-1 m-0 grid h-full w-full cursor-col-resize touch-none place-items-center border-0 bg-transparent p-0 outline-none after:h-11 after:w-1 after:rounded-pill after:bg-[color-mix(in_srgb,var(--color-ink)_16%,transparent)] after:transition-[background-color,height,box-shadow] after:duration-150 after:ease-standard hover:after:h-[72px] hover:after:bg-river-deep focus-visible:after:h-[72px] focus-visible:after:bg-river-deep focus-visible:after:shadow-focus group-data-[dragging=true]/split:after:h-[72px] group-data-[dragging=true]/split:after:bg-river-deep"
            aria-orientation="vertical"
            aria-label={t("desktop.resizePanesAria", {
              primary: props.primaryLabel,
              secondary: props.secondaryLabel,
            })}
            data-tip={t("desktop.resizeDividerTip")}
            data-tip-speed="quick"
            aria-valuenow={Math.round(currentRatio())}
            aria-valuemin={20}
            aria-valuemax={80}
            tabindex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDblClick={() => setRatio(props.defaultRatio)}
            onKeyDown={onKeyDown}
          />
        </Show>
      </div>
    </div>
  );
}
