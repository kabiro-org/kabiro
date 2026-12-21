import {
  CollapsiblePanel as PrimitiveCollapsiblePanel,
  CollapsibleTrigger as PrimitiveCollapsibleTrigger,
} from "@ui-sdk/solid/collapsible";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./client";

export { Collapsible } from "@ui-sdk/solid/collapsible";

export const CollapsibleTrigger = (props: ComponentProps<typeof PrimitiveCollapsibleTrigger>) => (
  <PrimitiveCollapsibleTrigger
    {...omit(props, "class")}
    class={mergePartClass(
      "min-h-0 cursor-pointer border-0 bg-transparent p-0 text-left shadow-none hover:bg-transparent",
      props.class,
    )}
  />
);

export const CollapsiblePanel = (props: ComponentProps<typeof PrimitiveCollapsiblePanel>) => (
  <PrimitiveCollapsiblePanel
    {...omit(props, "class")}
    class={mergePartClass("overflow-hidden", props.class)}
  />
);
