import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import type { SplitPaneSlot } from "./desktop-space-state";
import { writeDockDragPayload } from "./top-dock";

export interface WindowHeaderProps {
  slot: SplitPaneSlot;
  icon?: IconName | undefined;
  title: string;
  subtitle?: string | undefined;
  leading?: JSX.Element;
  actions?: JSX.Element;
  split?: boolean | undefined;
  draggable?: boolean | undefined;
  onSwap?: (() => void) | undefined;
  onExpand?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  onContextMenu?: ((event: MouseEvent) => void) | undefined;
}

/**
 * Universal draggable frosted-glass window titlebar shared across every OS window
 * (Orchestrator, Ticket, Ticket Chat, Wiki, IDE, Preview, Settings, Trash).
 */
export function WindowHeader(props: WindowHeaderProps) {
  const canDrag = () => Boolean(props.split) && props.draggable !== false;
  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: Window titlebar acts as a drag handle and context menu target; Swap and Close buttons provide keyboard parity. */
    <header
      class="desktop-pane-header flex h-[42px] min-h-[42px] flex-none items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 data-[draggable-header=true]:cursor-grab data-[draggable-header=true]:active:cursor-grabbing pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5"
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
        writeDockDragPayload(event, { kind: "pane", slot: props.slot });
      }}
      onContextMenu={(event) => props.onContextMenu?.(event)}
    >
      <div class="desktop-pane-header-start flex min-w-0 items-center gap-1.5">
        <Show when={props.icon}>
          {(icon) => (
            <span
              class="desktop-pane-icon order-0 inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
              aria-hidden="true"
            >
              <Icon name={icon()} />
            </span>
          )}
        </Show>
        <Show when={props.leading}>{props.leading}</Show>
        <div class="desktop-pane-title-group order-1 flex min-w-0 items-baseline gap-2">
          <strong
            class="desktop-pane-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-semibold text-ink"
            title={props.title}
          >
            {props.title}
          </strong>
          <Show when={props.subtitle}>
            {(subtitle) => (
              <span
                class="desktop-pane-subtitle min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs text-ink-muted"
                title={subtitle()}
              >
                {subtitle()}
              </span>
            )}
          </Show>
        </div>
      </div>

      <div class="desktop-pane-header-actions flex flex-none items-center gap-1.5">
        {props.actions}
        <Show when={Boolean(props.onClose)}>
          <button
            type="button"
            class="bare-icon window-close-button inline-grid size-7 flex-none place-items-center rounded-pill border border-transparent bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-150 ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink [&_svg]:size-3.5"
            aria-label={props.closeLabel ?? t("desktop.closeTarget", { title: props.title })}
            data-tip={props.closeLabel ?? t("common.close")}
            onClick={() => props.onClose?.()}
          >
            <Icon name="close" />
          </button>
        </Show>
      </div>
    </header>
  );
}
