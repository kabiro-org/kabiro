import {
  createDialogController,
  Dialog as PrimitiveDialog,
  DialogBackdrop as PrimitiveDialogBackdrop,
  DialogClose as PrimitiveDialogClose,
  DialogContent as PrimitiveDialogContent,
  DialogDescription as PrimitiveDialogDescription,
  DialogTitle as PrimitiveDialogTitle,
  DialogTrigger as PrimitiveDialogTrigger,
} from "@ui-sdk/solid/dialog";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export const Dialog = PrimitiveDialog;
export const DialogTrigger = PrimitiveDialogTrigger;
export const DialogClose = PrimitiveDialogClose;
export const DialogTitle = PrimitiveDialogTitle;
export const DialogDescription = PrimitiveDialogDescription;
export { createDialogController };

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
