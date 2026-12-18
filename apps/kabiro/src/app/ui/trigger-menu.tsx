import { textFieldAdapter } from "@ui-sdk/core/trigger-menu";
import {
  TriggerMenu as PrimitiveTriggerMenu,
  TriggerMenuContent as PrimitiveTriggerMenuContent,
  TriggerMenuEmpty as PrimitiveTriggerMenuEmpty,
  TriggerMenuItem as PrimitiveTriggerMenuItem,
  TriggerMenuList as PrimitiveTriggerMenuList,
} from "@ui-sdk/solid/trigger-menu";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { FLOATING_MENU_ITEM_CLASS, FLOATING_SURFACE_CLASS, mergePartClass } from "./client";

export { textFieldAdapter };
export const TriggerMenu = PrimitiveTriggerMenu;
export const TriggerMenuList = PrimitiveTriggerMenuList;
export const TriggerMenuEmpty = PrimitiveTriggerMenuEmpty;

export function TriggerMenuContent(props: ComponentProps<typeof PrimitiveTriggerMenuContent>) {
  return (
    <PrimitiveTriggerMenuContent
      sideOffset={props.sideOffset ?? 4}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(
        `glass-menu grid max-h-[var(--available-height,16rem)] min-w-[16rem] max-w-[min(24rem,calc(100vw-16px))] gap-0.5 ${FLOATING_SURFACE_CLASS}`,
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
        `${FLOATING_MENU_ITEM_CLASS} px-2 font-normal pointer-coarse:min-h-11`,
        props.class,
      )}
    />
  );
}
