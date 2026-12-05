import {
  Tabs as PrimitiveTabs,
  TabsList as PrimitiveTabsList,
  TabsPanel as PrimitiveTabsPanel,
  TabsTab as PrimitiveTabsTab,
} from "@ui-sdk/solid/tabs";
import {
  Toggle as PrimitiveToggle,
  ToggleGroup as PrimitiveToggleGroup,
} from "@ui-sdk/solid/toggle";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export const Tabs = PrimitiveTabs;
export const TabsPanel = PrimitiveTabsPanel;
export const Toggle = PrimitiveToggle;
export const ToggleGroup = PrimitiveToggleGroup;

export function TabsList(props: ComponentProps<typeof PrimitiveTabsList>) {
  return (
    <PrimitiveTabsList
      {...omit(props, "class")}
      class={mergePartClass("inline-flex items-center gap-0.5", props.class)}
    />
  );
}

export function TabsTab(props: ComponentProps<typeof PrimitiveTabsTab>) {
  return (
    <PrimitiveTabsTab
      {...omit(props, "class")}
      class={mergePartClass("cursor-pointer outline-none", props.class)}
    />
  );
}
