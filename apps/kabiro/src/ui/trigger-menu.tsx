import { textFieldAdapter } from "@ui-sdk/core/trigger-menu";
import {
  TriggerMenu as PrimitiveTriggerMenu,
  TriggerMenuContent as PrimitiveTriggerMenuContent,
  TriggerMenuEmpty as PrimitiveTriggerMenuEmpty,
  TriggerMenuGroup as PrimitiveTriggerMenuGroup,
  TriggerMenuGroupLabel as PrimitiveTriggerMenuGroupLabel,
  TriggerMenuInput as PrimitiveTriggerMenuInput,
  TriggerMenuItem as PrimitiveTriggerMenuItem,
  TriggerMenuList as PrimitiveTriggerMenuList,
  TriggerMenuStatus as PrimitiveTriggerMenuStatus,
} from "@ui-sdk/solid/trigger-menu";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export { textFieldAdapter };
export const TriggerMenu = PrimitiveTriggerMenu;
export const TriggerMenuInput = PrimitiveTriggerMenuInput;
export const TriggerMenuList = PrimitiveTriggerMenuList;
export const TriggerMenuGroup = PrimitiveTriggerMenuGroup;
export const TriggerMenuGroupLabel = PrimitiveTriggerMenuGroupLabel;
export const TriggerMenuEmpty = PrimitiveTriggerMenuEmpty;
export const TriggerMenuStatus = PrimitiveTriggerMenuStatus;

export function TriggerMenuContent(props: ComponentProps<typeof PrimitiveTriggerMenuContent>) {
  return (
    <PrimitiveTriggerMenuContent
      sideOffset={props.sideOffset ?? 4}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(
        "glass-menu m-0 grid max-h-[var(--available-height,16rem)] min-w-[16rem] max-w-[min(24rem,calc(100vw-16px))] gap-0.5 overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none",
        props.class,
      )}
    />
  );
}

export function TriggerMenuItem<T = string>(
  props: ComponentProps<typeof PrimitiveTriggerMenuItem<T>>,
) {
  return (
    <PrimitiveTriggerMenuItem
      {...omit(props, "class")}
      class={mergePartClass(
        "flex w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm text-ink outline-none transition-colors duration-150 data-[highlighted]:bg-accent data-[highlighted]:text-river-deep pointer-coarse:min-h-11",
        props.class,
      )}
    />
  );
}
