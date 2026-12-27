import type { JSX } from "@solidjs/web";
import { Resizable, ResizableHandle, ResizablePanel } from "@ui-sdk/solid/resizable";
import { createMemo, createSignal, Show } from "solid-js";
import { t } from "../i18n/client";
import { IconBox, type IconName } from "../ui/icon";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { MIN_SPLIT_PANE_PX, type SplitPaneSlot } from "./desktop-space-state";
import { writeDockDragPayload } from "./top-dock";

export const WindowHeader = (p: {
  slot: SplitPaneSlot;
  icon?: IconName | undefined;
  title: string;
  context?: JSX.Element;
  center?: JSX.Element;
  actions?: JSX.Element;
  hasActions?: boolean | undefined;
  split?: boolean | undefined;
  draggable?: boolean | undefined;
  onSwap?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  onContextMenu?: ((event: MouseEvent) => void) | undefined;
}) => (
  <WindowChromeBar
    draggable={Boolean(p.split) && p.draggable !== false}
    onDragStart={(e) => writeDockDragPayload(e, { kind: "pane", slot: p.slot })}
    onContextMenu={p.onContextMenu}
    start={
      <>
        {p.icon && (
          <IconBox
            name={p.icon}
            class="desktop-pane-icon size-4 text-ink-muted [&_svg]:size-[15px]"
          />
        )}
        <div class="desktop-pane-title-group flex min-w-0 items-baseline gap-2">
          <strong
            class="desktop-pane-title min-w-0 truncate text-sm font-semibold text-ink"
            title={p.title}
          >
            {p.title}
          </strong>
        </div>
        {p.context && (
          <>
            <span class="flex-none text-xs text-ink-faint/60 select-none" aria-hidden="true">
              /
            </span>
            {p.context}
          </>
        )}
      </>
    }
    center={p.center}
    actions={p.actions}
    windowControls={
      <WindowControlCluster
        hasActions={p.hasActions ?? Boolean(p.actions)}
        onSwap={p.split && p.onSwap ? p.onSwap : undefined}
        onClose={p.onClose}
        closeLabel={p.closeLabel ?? t("desktop.closeTarget", { title: p.title })}
      />
    }
  />
);

const NARROW_TAB_CLASS =
  "tiled-split-narrow-tab min-h-9 cursor-pointer truncate rounded-sm border-0 bg-transparent px-3 py-1 text-center text-sm font-medium text-ink-muted shadow-none aria-pressed:bg-accent-strong aria-pressed:font-semibold aria-pressed:text-river-deep aria-pressed:shadow-control-active pointer-coarse:min-h-[var(--touch-target)]";

export function TiledDesktopSplit(p: {
  split: boolean;
  narrow: boolean;
  defaultRatio: number;
  primaryLabel: string;
  secondaryLabel: string;
  activeNarrowPane: "primary" | "secondary";
  onNarrowPaneChange: (pane: "primary" | "secondary") => void;
  ratioKey?: string | undefined;
  children: JSX.Element;
}) {
  const [ratios, setRatios] = createSignal<Record<string, number>>({});
  const key = () => p.ratioKey ?? "default";
  const desktopSplit = createMemo(() => Boolean(p.split && !p.narrow));
  const currentRatio = () => ratios()[key()] ?? p.defaultRatio;
  const setRatio = (next: number) => setRatios((prev) => ({ ...prev, [key()]: next }));
  const reset = (e: Event) => {
    e.preventDefault();
    setRatio(p.defaultRatio);
  };

  return (
    <div
      class="tiled-desktop-split group/split flex size-full min-h-0 min-w-0 flex-col gap-2 has-[[data-dragging]]:cursor-col-resize has-[[data-dragging]]:select-none"
      data-split={desktopSplit() ? "true" : "false"}
      data-narrow={p.narrow ? "true" : "false"}
      data-narrow-pane={p.activeNarrowPane}
      style={{ "--split-primary": `${currentRatio() / 100}` }}
    >
      <Show when={p.split && p.narrow}>
        <ToggleGroup
          class="tiled-split-narrow-tabs glass-chrome grid flex-none grid-cols-2 gap-1 rounded-md p-1"
          aria-label={t("desktop.splitPanesAria")}
          deselectable={false}
          value={[p.activeNarrowPane]}
          onValueChange={([next]) =>
            next &&
            next !== p.activeNarrowPane &&
            p.onNarrowPaneChange(next as "primary" | "secondary")
          }
        >
          <Toggle value="primary" class={NARROW_TAB_CLASS}>
            {p.primaryLabel}
          </Toggle>
          <Toggle value="secondary" class={NARROW_TAB_CLASS}>
            {p.secondaryLabel}
          </Toggle>
        </ToggleGroup>
      </Show>
      <div class="tiled-split-panes relative grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-0 group-data-[split=true]/split:grid-cols-[minmax(320px,calc((100%-10px)*var(--split-primary,0.55)))_10px_minmax(320px,1fr)] [&>.tiled-split-pane]:relative [&>.tiled-split-pane]:inset-auto [&>.tiled-split-pane]:m-0 [&>.tiled-split-pane]:flex [&>.tiled-split-pane]:size-full [&>.tiled-split-pane]:min-h-0 [&>.tiled-split-pane]:min-w-0 [&>.tiled-split-pane]:flex-col [&>.tiled-split-pane]:text-ink [&>.tiled-split-pane]:animate-[window-in_var(--duration-normal)_var(--ease-enter)] [&>.tiled-split-pane[hidden]]:hidden [&>.tiled-split-pane:not(.is-solo-board)]:overflow-hidden [&>.tiled-split-pane:not(.is-solo-board)]:glass-window [&>.tiled-split-pane.is-solo-board]:overflow-visible [&>.tiled-split-pane.is-solo-board]:rounded-none [&>.tiled-split-pane.is-solo-board]:border-0 [&>.tiled-split-pane.is-solo-board]:bg-transparent [&>.tiled-split-pane.is-solo-board]:shadow-none [&>.tiled-split-pane[data-slot=primary]]:col-start-1 [&>.tiled-split-pane[data-slot=primary]]:row-start-1 [&>.tiled-split-pane[data-slot=secondary]]:col-start-3 [&>.tiled-split-pane[data-slot=secondary]]:row-start-1 group-data-[split=false]/split:[&>.tiled-split-pane[data-slot=secondary]]:col-start-1">
        {p.children}
        <Show when={desktopSplit()}>
          <Resizable
            class="pointer-events-none absolute inset-0 z-10 flex size-full"
            orientation="horizontal"
            step={5}
            largeStep={10}
            layout={[currentRatio(), 100 - currentRatio()]}
            onLayoutChange={([primary]) => primary !== undefined && setRatio(primary)}
          >
            <ResizablePanel
              id="primary"
              minSize={`${MIN_SPLIT_PANE_PX}px`}
              class="pointer-events-none"
              style={{ "--resizable-panel-size": `${currentRatio()}%` }}
            />
            <ResizableHandle
              class="tiled-split-divider pointer-events-auto relative grid h-full w-[10px] flex-none cursor-col-resize touch-none place-items-center bg-transparent outline-none after:h-11 after:w-1 after:rounded-pill after:bg-[color-mix(in_srgb,var(--color-ink)_16%,transparent)] after:transition-[background-color,height,box-shadow] after:duration-150 after:ease-standard hover:after:h-[72px] hover:after:bg-river-deep focus-visible:after:h-[72px] focus-visible:after:bg-river-deep focus-visible:after:shadow-focus data-[dragging]:after:h-[72px] data-[dragging]:after:bg-river-deep"
              aria-label={t("desktop.resizePanesAria", {
                primary: p.primaryLabel,
                secondary: p.secondaryLabel,
              })}
              data-tip={t("desktop.resizeDividerTip")}
              data-tip-anchor="pointer"
              data-tip-speed="quick"
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && reset(e)}
              onDblClick={reset}
            />
            <ResizablePanel
              id="secondary"
              minSize={`${MIN_SPLIT_PANE_PX}px`}
              class="pointer-events-none"
              style={{ "--resizable-panel-size": `${100 - currentRatio()}%` }}
            />
          </Resizable>
        </Show>
      </div>
    </div>
  );
}
