import { bindLayer } from "@ui-sdk/core";
import {
  Popover as PrimitivePopover,
  PopoverClose as PrimitivePopoverClose,
  PopoverContent as PrimitivePopoverContent,
  PopoverTrigger as PrimitivePopoverTrigger,
} from "@ui-sdk/solid/popover";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./client";

export const Popover = PrimitivePopover;
export const PopoverTrigger = PrimitivePopoverTrigger;
export const PopoverClose = PrimitivePopoverClose;

const POPOVER_CONTENT_CLASS =
  "glass-popover m-0 max-h-[var(--available-height,calc(100dvh-16px))] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none";

export function PopoverContent(props: ComponentProps<typeof PrimitivePopoverContent>) {
  return (
    <PrimitivePopoverContent
      sideOffset={props.sideOffset ?? 4}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(POPOVER_CONTENT_CLASS, props.class)}
    />
  );
}

const SURFACE_FOCUSABLE_SELECTOR = "button:not(:disabled), a[href]";
const focusNoScroll = (el: HTMLElement | null | undefined) => el?.focus({ preventScroll: true });

export const focusableMenuElements = (container: HTMLElement, selector: string): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      el.getAttribute("aria-disabled") !== "true" &&
      el.getClientRects().length > 0,
  );

function nextListIndex(index: number, length: number, key: string): number | undefined {
  if (length <= 0) return undefined;
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  if (key === "ArrowDown") return index < 0 ? 0 : (index + 1) % length;
  if (key === "ArrowUp") return index < 0 ? length - 1 : (index - 1 + length) % length;
  return undefined;
}

export function navigatePopoverList(
  container: HTMLElement | undefined,
  selector: string,
  event: KeyboardEvent,
  options?: {
    allowFromInput?: boolean;
    searchInput?: HTMLInputElement | undefined;
    selectFirstOnEnter?: boolean;
  },
): boolean {
  if (!container) return false;
  const fromInput = event.target instanceof HTMLInputElement;
  if (fromInput && options?.selectFirstOnEnter && event.key === "Enter") {
    const first = focusableMenuElements(container, selector)[0];
    if (!first) return false;
    event.preventDefault();
    first.click();
    return true;
  }
  if (fromInput && event.target === options?.searchInput && event.key === "ArrowUp") return false;
  const items = focusableMenuElements(container, selector);
  if (!items.length) return false;
  if (
    !fromInput &&
    event.key === "ArrowUp" &&
    options?.searchInput?.isConnected &&
    event.target === items[0]
  ) {
    event.preventDefault();
    focusNoScroll(options.searchInput);
    return true;
  }
  if (
    fromInput &&
    (!options?.allowFromInput || (event.key !== "ArrowDown" && event.key !== "ArrowUp"))
  )
    return false;
  const index =
    !fromInput && event.target instanceof HTMLElement ? items.indexOf(event.target) : -1;
  if (!fromInput && options?.allowFromInput && index < 0) return false;
  const next = nextListIndex(index, items.length, event.key);
  if (next === undefined) return false;
  event.preventDefault();
  focusNoScroll(items[next]);
  return true;
}

export function bindSurfaceLayer(
  element: HTMLElement,
  options: {
    opener?: HTMLElement | undefined;
    contains?: ((target: Node) => boolean) | undefined;
    onDismiss: () => void;
    closeOnFocusOut?: boolean | undefined;
    autoFocus?: boolean | undefined;
  },
) {
  let disposed = false;
  const unbindLayer = bindLayer(element, {
    contains: (t) => Boolean(options.opener?.contains(t)) || Boolean(options.contains?.(t)),
    onDismiss: (reason) => {
      options.onDismiss();
      if (reason === "escape-key") focusNoScroll(options.opener);
    },
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement) {
      if (event.key !== "ArrowDown") return;
      event.preventDefault();
      focusNoScroll(
        element.querySelector<HTMLElement>(
          '[aria-current="true"], [aria-current="page"], [data-popover-option]:not(:disabled)',
        ) ??
          (event.target.hasAttribute("data-popover-search")
            ? undefined
            : focusableMenuElements(element, SURFACE_FOCUSABLE_SELECTOR)[0]),
      );
      return;
    }
    navigatePopoverList(element, SURFACE_FOCUSABLE_SELECTOR, event, { allowFromInput: true });
  };

  const onFocusOut = () => {
    if (options.closeOnFocusOut === false) return;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (
        !disposed &&
        !element.contains(active) &&
        active !== options.opener &&
        !(active instanceof Node && options.contains?.(active))
      )
        options.onDismiss();
    });
  };

  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("focusout", onFocusOut);
  if (options.autoFocus !== false) {
    queueMicrotask(() => {
      if (disposed || !element.isConnected || element.contains(document.activeElement)) return;
      focusNoScroll(
        element.querySelector<HTMLElement>("input:not(:disabled)") ??
          element.querySelector<HTMLElement>(
            '[aria-current="true"], [aria-current="page"], [aria-pressed="true"]:not(.background-option)',
          ) ??
          focusableMenuElements(element, SURFACE_FOCUSABLE_SELECTOR)[0],
      );
    });
  }

  return () => {
    disposed = true;
    unbindLayer();
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("focusout", onFocusOut);
  };
}
