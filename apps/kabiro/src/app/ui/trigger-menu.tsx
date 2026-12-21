import {
  TriggerMenuContent as PrimitiveTriggerMenuContent,
  TriggerMenuItem as PrimitiveTriggerMenuItem,
} from "@ui-sdk/solid/trigger-menu";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { FLOATING_MENU_ITEM_CLASS, FLOATING_SURFACE_CLASS, mergePartClass } from "./client";

export { textFieldAdapter } from "@ui-sdk/core/trigger-menu";
export { TriggerMenu, TriggerMenuEmpty, TriggerMenuList } from "@ui-sdk/solid/trigger-menu";

export const TriggerMenuContent = (props: ComponentProps<typeof PrimitiveTriggerMenuContent>) => (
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

export const TriggerMenuItem = <T = string>(
  props: ComponentProps<typeof PrimitiveTriggerMenuItem<T>>,
) => (
  <PrimitiveTriggerMenuItem
    {...omit(props, "class")}
    class={mergePartClass(
      `${FLOATING_MENU_ITEM_CLASS} px-2 font-normal pointer-coarse:min-h-11`,
      props.class,
    )}
  />
);
