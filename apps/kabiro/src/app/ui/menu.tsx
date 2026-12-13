import {
  Menu as PrimitiveMenu,
  MenuContent as PrimitiveMenuContent,
  MenuGroup as PrimitiveMenuGroup,
  MenuGroupLabel as PrimitiveMenuGroupLabel,
  MenuItem as PrimitiveMenuItem,
  MenuItemIcon as PrimitiveMenuItemIcon,
  MenuSeparator as PrimitiveMenuSeparator,
  MenuTrigger as PrimitiveMenuTrigger,
} from "@ui-sdk/solid/menu";
import type { ComponentProps } from "solid-js";
import { createSignal, For, omit, Show } from "solid-js";
import { mergePartClass } from "./client";
import { Icon, type IconName } from "./icon";

export const Menu = PrimitiveMenu;
export const MenuTrigger = PrimitiveMenuTrigger;
export const MenuGroup = PrimitiveMenuGroup;
export const MenuItemIcon = PrimitiveMenuItemIcon;

/**
 * Canonical quiet ghost trigger for window-header switchers & filter menus
 * (Chat, IDE, Preview, Agents Studio, System Studio).
 */
export const HEADER_SWITCHER_TRIGGER_CLASS =
  "group inline-flex h-7 min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-xs border border-transparent bg-transparent px-2 text-left font-sans text-sm font-medium leading-none text-ink transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus pointer-coarse:min-h-9";

export const HEADER_TRIGGER_CHEVRON_CLASS =
  "inline-grid size-3 flex-none place-items-center text-ink-faint transition-transform duration-150 ease-spring group-data-[open]:rotate-180 group-aria-expanded:rotate-180 group-data-[single=true]:opacity-45 [&_svg]:size-3";

export const MENU_ACTIVE_ITEM_CLASS =
  "data-[selected=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[selected=true]:text-river-deep data-[selected=true]:data-[highlighted]:bg-accent-strong";

const MENU_CONTENT_CLASS =
  "glass-menu m-0 grid max-h-[var(--available-height,calc(100dvh-16px))] min-w-[11rem] max-w-[calc(100vw-16px)] gap-0.5 overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none";

const MENU_ITEM_CLASS =
  "group flex min-h-[30px] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[1.25] text-ink shadow-none outline-none transition-[background-color,color] duration-150 ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep focus-visible:bg-accent focus-visible:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45 data-[danger=true]:text-danger data-[danger=true]:data-[highlighted]:bg-danger-surface data-[danger=true]:data-[highlighted]:text-danger data-[danger=true]:focus-visible:bg-danger-surface data-[danger=true]:focus-visible:text-danger pointer-coarse:min-h-11 [&_svg]:size-3.5 [&_svg]:flex-none";

export function MenuContent(props: ComponentProps<typeof PrimitiveMenuContent>) {
  return (
    <PrimitiveMenuContent
      sideOffset={props.sideOffset ?? 6}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(MENU_CONTENT_CLASS, props.class)}
    />
  );
}

export function MenuGroupLabel(props: ComponentProps<typeof PrimitiveMenuGroupLabel>) {
  return (
    <PrimitiveMenuGroupLabel
      {...omit(props, "class")}
      class={mergePartClass(
        "block w-full px-2 pt-1.5 pb-0.5 font-sans text-[11px] font-medium leading-[1.2] text-ink-faint",
        props.class,
      )}
    />
  );
}

export function MenuItem(props: ComponentProps<typeof PrimitiveMenuItem>) {
  return (
    <PrimitiveMenuItem
      {...omit(props, "class")}
      class={mergePartClass(MENU_ITEM_CLASS, props.class)}
    />
  );
}

export function MenuSeparator(props: ComponentProps<typeof PrimitiveMenuSeparator>) {
  return (
    <PrimitiveMenuSeparator
      {...omit(props, "class")}
      class={mergePartClass("mx-1 my-1 h-px border-0 bg-line-subtle", props.class)}
    />
  );
}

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
