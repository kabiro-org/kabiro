import { Button as PrimitiveButton } from "@ui-sdk/solid/button";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./client";

type ButtonVariant = "primary" | "quiet" | "ghost" | "danger" | "icon" | "pill" | "link";

type ButtonSize = "xs" | "sm" | "md";

const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
  primary:
    "primary-button inline-flex items-center justify-center gap-1.5 rounded-pill font-sans font-medium leading-[var(--leading-label)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45",
  quiet:
    "quiet-button inline-flex items-center justify-center gap-1.5 rounded-pill font-sans font-medium leading-[var(--leading-label)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45",
  ghost:
    "inline-flex items-center justify-center gap-1.5 rounded-sm border border-transparent bg-transparent font-sans font-medium leading-[var(--leading-label)] text-ink-muted shadow-none transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-disabled:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45",
  danger:
    "inline-flex items-center justify-center gap-1.5 rounded-pill border border-danger/35 bg-danger-surface font-sans font-medium leading-[var(--leading-label)] text-danger shadow-none transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-danger/60 hover:not-disabled:bg-danger/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45",
  icon: "inline-grid flex-none place-items-center rounded-sm border border-transparent bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-disabled:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-35",
  pill: "inline-flex items-center justify-center gap-1.5 rounded-pill border border-line-subtle bg-glass-subtle font-sans font-medium leading-[var(--leading-label)] text-ink shadow-none transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-accent hover:not-disabled:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45",
  link: "inline-flex min-h-0 items-center gap-1 border-0 bg-transparent p-0 font-sans font-medium text-river-deep shadow-none underline-offset-4 hover:not-disabled:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45",
};

const SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
  xs: "min-h-6 px-2 py-0.5 text-xs [&_svg]:size-3.5",
  sm: "min-h-7 px-2.5 py-1 text-xs [&_svg]:size-3.5",
  md: "min-h-[var(--control-height)] px-3 py-1.5 text-sm [&_svg]:size-4 pointer-coarse:min-h-[var(--touch-target)]",
};

const ICON_SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
  xs: "size-6 min-h-6 [&_svg]:size-3.5 pointer-coarse:size-9",
  sm: "size-7 min-h-7 [&_svg]:size-3.5 pointer-coarse:size-10",
  md: "size-8 min-h-8 [&_svg]:size-4 pointer-coarse:size-[var(--touch-target)]",
};

export type ButtonProps = ComponentProps<typeof PrimitiveButton> & {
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
