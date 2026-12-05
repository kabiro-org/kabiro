import {
  createMenuController,
  Menu as PrimitiveMenu,
  MenuContent as PrimitiveMenuContent,
  MenuContextTrigger as PrimitiveMenuContextTrigger,
  MenuGroup as PrimitiveMenuGroup,
  MenuGroupLabel as PrimitiveMenuGroupLabel,
  MenuItem as PrimitiveMenuItem,
  MenuItemIcon as PrimitiveMenuItemIcon,
  MenuSeparator as PrimitiveMenuSeparator,
  MenuShortcut as PrimitiveMenuShortcut,
  MenuTrigger as PrimitiveMenuTrigger,
} from "@ui-sdk/solid/menu";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export const Menu = PrimitiveMenu;
export const MenuTrigger = PrimitiveMenuTrigger;
export const MenuContextTrigger = PrimitiveMenuContextTrigger;
export const MenuGroup = PrimitiveMenuGroup;
export const MenuGroupLabel = PrimitiveMenuGroupLabel;
export const MenuItemIcon = PrimitiveMenuItemIcon;
export const MenuShortcut = PrimitiveMenuShortcut;
export { createMenuController };

export function MenuContent(props: ComponentProps<typeof PrimitiveMenuContent>) {
  return (
    <PrimitiveMenuContent
      sideOffset={props.sideOffset ?? 4}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(
        "glass-menu m-0 grid max-h-[var(--available-height,calc(100dvh-16px))] min-w-[11rem] max-w-[calc(100vw-16px)] gap-0.5 overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none",
        props.class,
      )}
    />
  );
}

export function MenuItem(props: ComponentProps<typeof PrimitiveMenuItem>) {
  return (
    <PrimitiveMenuItem
      {...omit(props, "class")}
      class={mergePartClass(
        "group flex min-h-[30px] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2.5 py-1.5 text-left font-sans text-sm font-medium leading-[1.25] text-ink shadow-none outline-none transition-[background-color,color] duration-150 ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep focus-visible:bg-accent focus-visible:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45 data-[danger=true]:text-danger data-[danger=true]:data-[highlighted]:bg-danger-surface data-[danger=true]:data-[highlighted]:text-danger data-[danger=true]:focus-visible:bg-danger-surface data-[danger=true]:focus-visible:text-danger pointer-coarse:min-h-11 [&_svg]:size-4 [&_svg]:flex-none",
        props.class,
      )}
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
