import { Portal } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { Icon, type IconName } from "../icon";

export type ContextMenuItem =
  | {
      kind: "action";
      id: string;
      label: string;
      icon?: IconName;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | {
      kind: "separator";
      id: string;
    };

export interface ContextMenuState {
  x: number;
  y: number;
  label: string;
  items: readonly ContextMenuItem[];
}

export function createContextMenu() {
  const [state, setState] = createSignal<ContextMenuState | null>(null);

  function open(event: MouseEvent, label: string, items: readonly ContextMenuItem[]) {
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setState({
      x: event.clientX,
      y: event.clientY,
      label,
      items,
    });
  }

  function close() {
    setState(null);
  }

  return { state, open, close };
}

export function ContextMenuPopover(props: {
  state: () => ContextMenuState | null;
  onClose: () => void;
}) {
  let menuRef: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal({ left: 0, top: 0, origin: "top left" });

  createEffect(props.state, (current) => {
    if (!current) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPos({ left: current.x, top: current.y, origin: "top left" });
    queueMicrotask(() => {
      if (!menuRef) return;
      // Measure unscaled layout size so CSS entrance scale animations cannot skew edge clamping.
      const width = menuRef.offsetWidth;
      const height = menuRef.offsetHeight;
      const pad = 8;
      const maxLeft = Math.max(pad, window.innerWidth - width - pad);
      const maxTop = Math.max(pad, window.innerHeight - height - pad);
      const left = Math.max(pad, Math.min(current.x, maxLeft));
      const top = Math.max(pad, Math.min(current.y, maxTop));
      const originX = current.x > maxLeft ? "right" : "left";
      const originY = current.y > maxTop ? "bottom" : "top";
      setPos({ left, top, origin: `${originY} ${originX}` });
      const first = menuRef.querySelector<HTMLButtonElement>("button:not(:disabled)");
      first?.focus({ preventScroll: true });
    });

    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef?.contains(event.target as Node)) props.onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
        if (opener?.isConnected) opener.focus({ preventScroll: true });
        return;
      }
      if (!menuRef) return;
      const buttons = [...menuRef.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      if (buttons.length === 0) return;
      const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        buttons[(currentIdx + 1) % buttons.length]?.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const prevIdx = currentIdx <= 0 ? buttons.length - 1 : currentIdx - 1;
        buttons[prevIdx]?.focus({ preventScroll: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        buttons[0]?.focus({ preventScroll: true });
      } else if (event.key === "End") {
        event.preventDefault();
        buttons.at(-1)?.focus({ preventScroll: true });
      }
    };
    const onScrollOrResize = () => props.onClose();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  });

  return (
    <Show when={props.state()}>
      {(current) => (
        <Portal>
          <div
            ref={menuRef}
            class="factory-context-menu glass-menu fixed z-[calc(var(--layer-modal)+20)] grid max-h-[calc(100dvh-16px)] min-w-[196px] max-w-[min(260px,calc(100vw-16px))] gap-0.5 overflow-y-auto border-glass-border-strong"
            role="menu"
            aria-label={current().label}
            style={{
              left: `${pos().left}px`,
              top: `${pos().top}px`,
              "transform-origin": pos().origin,
            }}
          >
            <For each={current().items} keyed={(item) => item.id}>
              {(item) => {
                const currentItem = () => item();
                return (
                  <Show
                    when={currentItem().kind === "action"}
                    fallback={
                      <hr class="factory-context-separator mx-1 my-1 h-px border-0 bg-line-subtle" />
                    }
                  >
                    {(() => {
                      const action = currentItem() as Extract<ContextMenuItem, { kind: "action" }>;
                      return (
                        <button
                          type="button"
                          role="menuitem"
                          class="factory-context-item group flex min-h-[30px] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 text-left font-sans text-sm font-medium leading-[1.2] text-ink shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-accent hover:not-disabled:text-river-deep focus-visible:not-disabled:bg-accent focus-visible:not-disabled:text-river-deep focus-visible:outline-none disabled:cursor-default disabled:opacity-45 data-[danger=true]:text-danger data-[danger=true]:hover:not-disabled:bg-danger-surface data-[danger=true]:hover:not-disabled:text-danger data-[danger=true]:focus-visible:not-disabled:bg-danger-surface data-[danger=true]:focus-visible:not-disabled:text-danger pointer-coarse:min-h-9"
                          data-danger={action.danger ? "true" : undefined}
                          disabled={action.disabled}
                          onClick={() => {
                            props.onClose();
                            action.onSelect();
                          }}
                        >
                          <Show when={action.icon}>
                            {(icon) => (
                              <span
                                class="factory-context-icon inline-grid size-3.5 flex-none place-items-center text-ink-muted group-hover:text-inherit group-focus-visible:text-inherit [&_svg]:size-3.5"
                                aria-hidden="true"
                              >
                                <Icon name={icon()} />
                              </span>
                            )}
                          </Show>
                          <span class="factory-context-label min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                            {action.label}
                          </span>
                          <Show when={action.shortcut}>
                            {(shortcut) => (
                              <kbd class="factory-context-shortcut flex-none font-mono text-[11px] font-medium leading-none text-ink-faint">
                                {shortcut()}
                              </kbd>
                            )}
                          </Show>
                        </button>
                      );
                    })()}
                  </Show>
                );
              }}
            </For>
          </div>
        </Portal>
      )}
    </Show>
  );
}
