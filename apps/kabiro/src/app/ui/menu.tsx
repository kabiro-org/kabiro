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
import { omit } from "solid-js";
import { FLOATING_MENU_ITEM_CLASS, FLOATING_SURFACE_CLASS, mergePartClass } from "./client";

export const Menu = PrimitiveMenu;
export const MenuTrigger = PrimitiveMenuTrigger;
export const MenuGroup = PrimitiveMenuGroup;
export const MenuItemIcon = PrimitiveMenuItemIcon;

export const HEADER_SWITCHER_TRIGGER_CLASS =
  "group inline-flex h-7 min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-xs border border-transparent bg-transparent px-2 text-left font-sans text-sm font-medium leading-none text-ink transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus pointer-coarse:min-h-9";
export const HEADER_TRIGGER_CHEVRON_CLASS =
  "inline-grid size-3 flex-none place-items-center text-ink-faint transition-transform duration-150 ease-spring group-data-[open]:rotate-180 group-aria-expanded:rotate-180 group-data-[single=true]:opacity-45 [&_svg]:size-3";
export const MENU_ACTIVE_ITEM_CLASS =
  "data-[selected=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[selected=true]:text-river-deep data-[selected=true]:data-[highlighted]:bg-accent-strong";

export const MenuContent = (props: ComponentProps<typeof PrimitiveMenuContent>) => (
  <PrimitiveMenuContent
    sideOffset={props.sideOffset ?? 6}
    collisionPadding={props.collisionPadding ?? 8}
    {...omit(props, "class", "sideOffset", "collisionPadding")}
    class={mergePartClass(
      `glass-menu grid max-h-[var(--available-height,calc(100dvh-16px))] min-w-[11rem] max-w-[calc(100vw-16px)] gap-0.5 ${FLOATING_SURFACE_CLASS}`,
      props.class,
    )}
  />
);

export const MenuGroupLabel = (props: ComponentProps<typeof PrimitiveMenuGroupLabel>) => (
  <PrimitiveMenuGroupLabel
    {...omit(props, "class")}
    class={mergePartClass(
      "block w-full px-2 pt-1.5 pb-0.5 font-sans text-[11px] font-medium leading-[1.2] text-ink-faint",
      props.class,
    )}
  />
);

export const MenuItem = (props: ComponentProps<typeof PrimitiveMenuItem>) => (
  <PrimitiveMenuItem
    {...omit(props, "class")}
    class={mergePartClass(
      `${FLOATING_MENU_ITEM_CLASS} px-2 font-medium focus-visible:bg-accent focus-visible:text-river-deep data-[danger=true]:text-danger data-[danger=true]:data-[highlighted]:bg-danger-surface data-[danger=true]:data-[highlighted]:text-danger data-[danger=true]:focus-visible:bg-danger-surface data-[danger=true]:focus-visible:text-danger pointer-coarse:min-h-11 [&_svg]:size-3.5 [&_svg]:flex-none`,
      props.class,
    )}
  />
);

export const MenuSeparator = (props: ComponentProps<typeof PrimitiveMenuSeparator>) => (
  <PrimitiveMenuSeparator
    {...omit(props, "class")}
    class={mergePartClass("mx-1 my-1 h-px border-0 bg-line-subtle", props.class)}
  />
);
