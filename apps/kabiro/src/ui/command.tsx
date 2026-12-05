import {
  Command as PrimitiveCommand,
  CommandEmpty as PrimitiveCommandEmpty,
  CommandGroup as PrimitiveCommandGroup,
  CommandGroupLabel as PrimitiveCommandGroupLabel,
  CommandInput as PrimitiveCommandInput,
  CommandItem as PrimitiveCommandItem,
  CommandItemIcon as PrimitiveCommandItemIcon,
  CommandList as PrimitiveCommandList,
  CommandSeparator as PrimitiveCommandSeparator,
  CommandShortcut as PrimitiveCommandShortcut,
  createCommandController,
} from "@ui-sdk/solid/command";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export const Command = PrimitiveCommand;
export const CommandInput = PrimitiveCommandInput;
export const CommandList = PrimitiveCommandList;
export const CommandEmpty = PrimitiveCommandEmpty;
export const CommandGroup = PrimitiveCommandGroup;
export const CommandItemIcon = PrimitiveCommandItemIcon;
export const CommandSeparator = PrimitiveCommandSeparator;
export const CommandShortcut = PrimitiveCommandShortcut;
export { createCommandController };

export function CommandGroupLabel(props: ComponentProps<typeof PrimitiveCommandGroupLabel>) {
  return (
    <PrimitiveCommandGroupLabel
      {...omit(props, "class")}
      class={mergePartClass(
        "px-2.5 pt-2 pb-1 first:pt-1 font-mono text-[10px] font-semibold leading-[1.2] tracking-[0.08em] text-ink-faint uppercase",
        props.class,
      )}
    />
  );
}

export function CommandItem(props: ComponentProps<typeof PrimitiveCommandItem>) {
  return (
    <PrimitiveCommandItem
      {...omit(props, "class")}
      class={mergePartClass(
        "group flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left font-sans text-sm font-medium leading-[1.3] text-ink shadow-none outline-none data-[highlighted]:bg-accent data-[highlighted]:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45",
        props.class,
      )}
    />
  );
}
