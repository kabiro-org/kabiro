import { createSignal, For, Show } from "solid-js";
import { Icon, type IconName } from "../icon";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuSeparator } from "./menu";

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
  return (
    <Show when={props.state()} keyed>
      {(current) => (
        <Menu
          open={true}
          onOpenChange={(next) => {
            if (!next) props.onClose();
          }}
        >
          <MenuContent
            class="kabiro-context-menu min-w-[196px] max-w-[min(260px,calc(100vw-16px))] border-glass-border-strong"
            anchor={{ x: current.x, y: current.y }}
            side="bottom"
            align="start"
            sideOffset={0}
            aria-label={current.label}
          >
            <For each={current.items} keyed={(item) => item.id}>
              {(item) => {
                const currentItem = () => item();
                return (
                  <Show
                    when={currentItem().kind === "action"}
                    fallback={<MenuSeparator class="kabiro-context-separator" />}
                  >
                    {(() => {
                      const action = currentItem() as Extract<ContextMenuItem, { kind: "action" }>;
                      return (
                        <MenuItem
                          value={action.id}
                          class="kabiro-context-item px-2 pointer-coarse:min-h-9"
                          data-danger={action.danger ? "true" : undefined}
                          destructive={Boolean(action.danger)}
                          disabled={Boolean(action.disabled)}
                          onSelect={() => {
                            props.onClose();
                            action.onSelect();
                          }}
                        >
                          <Show when={action.icon}>
                            {(icon) => (
                              <MenuItemIcon class="kabiro-context-icon inline-grid size-3.5 flex-none place-items-center text-ink-muted group-data-[highlighted]:text-inherit group-focus-visible:text-inherit [&_svg]:size-3.5">
                                <Icon name={icon()} />
                              </MenuItemIcon>
                            )}
                          </Show>
                          <span class="kabiro-context-label min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                            {action.label}
                          </span>
                          <Show when={action.shortcut}>
                            {(shortcut) => (
                              <kbd class="kabiro-context-shortcut flex-none font-mono text-[11px] font-medium leading-none text-ink-faint">
                                {shortcut()}
                              </kbd>
                            )}
                          </Show>
                        </MenuItem>
                      );
                    })()}
                  </Show>
                );
              }}
            </For>
          </MenuContent>
        </Menu>
      )}
    </Show>
  );
}
