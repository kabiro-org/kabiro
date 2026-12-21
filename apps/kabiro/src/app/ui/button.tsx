import { Button as PrimitiveButton } from "@ui-sdk/solid/button";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./client";

type ButtonVariant = "primary" | "quiet" | "ghost" | "danger" | "icon" | "pill";

type ButtonSize = "xs" | "sm" | "md";

const BASE_BUTTON =
  "inline-flex items-center justify-center gap-1.5 font-sans font-medium leading-[var(--leading-label)]";

const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
  primary: "primary-button rounded-pill",
  quiet: "quiet-button rounded-pill",
  ghost: `${BASE_BUTTON} rounded-sm border border-transparent bg-transparent text-ink-muted shadow-none transition-[background-color,color,scale] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-row-hover hover:not-disabled:text-ink active:not-disabled:scale-[0.97]`,
  danger: "danger-button rounded-pill",
  icon: "inline-grid flex-none place-items-center rounded-sm border border-transparent bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color,scale] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-row-hover hover:not-disabled:text-ink active:not-disabled:scale-[0.97] disabled:opacity-35",
  pill: `${BASE_BUTTON} rounded-pill border border-line-subtle bg-glass-subtle text-ink shadow-none transition-[background-color,border-color,color,scale] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-accent hover:not-disabled:text-river-deep active:not-disabled:scale-[0.97]`,
};

const SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
  xs: "min-h-6 px-2 py-0.5 text-xs [&_svg]:size-3.5 pointer-coarse:min-h-[var(--touch-target)]",
  sm: "min-h-7 px-2.5 py-1 text-xs [&_svg]:size-3.5 pointer-coarse:min-h-[var(--touch-target)]",
  md: "min-h-[var(--control-height)] px-3 py-1.5 text-sm [&_svg]:size-4 pointer-coarse:min-h-[var(--touch-target)]",
};

const ICON_SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
  xs: "size-6 min-h-6 [&_svg]:size-3.5 pointer-coarse:size-9",
  sm: "size-7 min-h-7 [&_svg]:size-3.5 pointer-coarse:size-10",
  md: "size-8 min-h-8 [&_svg]:size-4 pointer-coarse:size-[var(--touch-target)]",
};

type ButtonProps = ComponentProps<typeof PrimitiveButton> & {
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
};

export function Button(props: ButtonProps) {
  const variantClass = () => {
    if (!props.variant) return "";
    const size = props.size ?? "sm";
    const sizeClass = props.variant === "icon" ? ICON_SIZE_CLASSES[size] : SIZE_CLASSES[size];
    return `${VARIANT_CLASSES[props.variant]} ${sizeClass}`;
  };
  return (
    <PrimitiveButton
      type={props.type ?? "button"}
      {...omit(props, "variant", "size", "class", "type")}
      class={props.variant ? mergePartClass(variantClass(), props.class) : props.class}
    />
  );
}
