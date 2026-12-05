import {
  Collapsible as PrimitiveCollapsible,
  CollapsiblePanel as PrimitiveCollapsiblePanel,
  CollapsibleTrigger as PrimitiveCollapsibleTrigger,
} from "@ui-sdk/solid/collapsible";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export const Collapsible = PrimitiveCollapsible;

export function CollapsibleTrigger(props: ComponentProps<typeof PrimitiveCollapsibleTrigger>) {
  return (
    <PrimitiveCollapsibleTrigger
      {...omit(props, "class")}
      class={mergePartClass(
        "min-h-0 cursor-pointer border-0 bg-transparent p-0 text-left shadow-none hover:bg-transparent",
        props.class,
      )}
    />
  );
}

export function CollapsiblePanel(props: ComponentProps<typeof PrimitiveCollapsiblePanel>) {
  return (
    <PrimitiveCollapsiblePanel
      {...omit(props, "class")}
      class={mergePartClass("overflow-hidden", props.class)}
    />
  );
}
