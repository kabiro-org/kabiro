import {
  Command as PrimitiveCommand,
  CommandEmpty as PrimitiveCommandEmpty,
  CommandGroup as PrimitiveCommandGroup,
  CommandGroupLabel as PrimitiveCommandGroupLabel,
  CommandInput as PrimitiveCommandInput,
  CommandItem as PrimitiveCommandItem,
  CommandItemIcon as PrimitiveCommandItemIcon,
  CommandList as PrimitiveCommandList,
} from "@ui-sdk/solid/command";
import {
  Dialog as PrimitiveDialog,
  DialogBackdrop as PrimitiveDialogBackdrop,
  DialogClose as PrimitiveDialogClose,
  DialogContent as PrimitiveDialogContent,
  DialogDescription as PrimitiveDialogDescription,
  DialogTitle as PrimitiveDialogTitle,
} from "@ui-sdk/solid/dialog";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./client";

export const Dialog = PrimitiveDialog;
export const DialogClose = PrimitiveDialogClose;
export const DialogTitle = PrimitiveDialogTitle;
export const DialogDescription = PrimitiveDialogDescription;

export function DialogBackdrop(props: ComponentProps<typeof PrimitiveDialogBackdrop>) {
  return (
    <PrimitiveDialogBackdrop
      {...omit(props, "class")}
      class={mergePartClass(
        "fixed inset-0 z-[var(--layer-modal)] m-0 h-auto w-auto border-0 p-0 bg-[var(--material-backdrop)] [backdrop-filter:var(--backdrop-backdrop)] transition-opacity duration-[var(--duration-fast)] ease-enter data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 motion-reduce:transition-none",
        props.class,
      )}
    />
  );
}

export function DialogContent(props: ComponentProps<typeof PrimitiveDialogContent>) {
  return (
    <PrimitiveDialogContent
      {...omit(props, "class")}
      class={mergePartClass(
        "glass-dialog fixed inset-0 z-[var(--layer-modal)] m-auto h-fit outline-none transition-[opacity,scale,translate] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none",
        props.class,
      )}
    />
  );
}

export const Command = PrimitiveCommand;
export const CommandInput = PrimitiveCommandInput;
export const CommandList = PrimitiveCommandList;
export const CommandEmpty = PrimitiveCommandEmpty;
export const CommandGroup = PrimitiveCommandGroup;
export const CommandItemIcon = PrimitiveCommandItemIcon;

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
