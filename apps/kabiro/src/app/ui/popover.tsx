import { bindLayer } from "@ui-sdk/core";
import {
  Popover as PrimitivePopover,
  PopoverClose as PrimitivePopoverClose,
  PopoverContent as PrimitivePopoverContent,
  PopoverTrigger as PrimitivePopoverTrigger,
} from "@ui-sdk/solid/popover";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { FLOATING_SURFACE_CLASS, mergePartClass } from "./client";

export const Popover = PrimitivePopover;
export const PopoverTrigger = PrimitivePopoverTrigger;
export const PopoverClose = PrimitivePopoverClose;

const FOCUSABLE = "button:not(:disabled), a[href]";
const focusNoScroll = (el: HTMLElement | null | undefined) => el?.focus({ preventScroll: true });

export const PopoverContent = (props: ComponentProps<typeof PrimitivePopoverContent>) => (
  <PrimitivePopoverContent
    sideOffset={props.sideOffset ?? 4}
    collisionPadding={props.collisionPadding ?? 8}
    {...omit(props, "class", "sideOffset", "collisionPadding")}
    class={mergePartClass(
      `glass-popover max-h-[var(--available-height,calc(100dvh-16px))] max-w-[calc(100vw-16px)] ${FLOATING_SURFACE_CLASS}`,
      props.class,
    )}
  />
);

const visibleItems = (container: HTMLElement, selector: string) =>
  Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      el.getAttribute("aria-disabled") !== "true" &&
      el.getClientRects().length > 0,
  );

function nextItemIndex(idx: number, len: number, key: string): number | undefined {
  if (key === "Home") return 0;
  if (key === "End") return len - 1;
  if (key === "ArrowDown") return idx < 0 ? 0 : (idx + 1) % len;
  if (key === "ArrowUp") return idx < 0 ? len - 1 : (idx - 1 + len) % len;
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
  const items = visibleItems(container, selector);
  if (!items.length) return false;
  const fromInput = event.target instanceof HTMLInputElement;
  if (fromInput && options?.selectFirstOnEnter && event.key === "Enter") {
    event.preventDefault();
    items[0]?.click();
    return true;
  }
  if (fromInput && event.target === options?.searchInput && event.key === "ArrowUp") return false;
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
  const idx = !fromInput && event.target instanceof HTMLElement ? items.indexOf(event.target) : -1;
  if (!fromInput && options?.allowFromInput && idx < 0) return false;
  const next = nextItemIndex(idx, items.length, event.key);
  if (next === undefined) return false;
  event.preventDefault();
  focusNoScroll(items[next]);
  return true;
}

export function bindSurfaceLayer(
  element: HTMLElement,
  options: {
    opener?: HTMLElement | undefined;
    onDismiss: () => void;
    closeOnFocusOut?: boolean | undefined;
    autoFocus?: boolean | undefined;
  },
) {
  let disposed = false;
  const unbindLayer = bindLayer(element, {
    contains: (target) => Boolean(options.opener?.contains(target)),
    onDismiss: (reason) => {
      options.onDismiss();
      if (reason === "escape-key") focusNoScroll(options.opener);
    },
  });
  const ac = new AbortController();
  element.addEventListener(
    "keydown",
    (e) => navigatePopoverList(element, FOCUSABLE, e, { allowFromInput: true }),
    { signal: ac.signal },
  );
  if (options.closeOnFocusOut !== false)
    element.addEventListener(
      "focusout",
      () =>
        requestAnimationFrame(() => {
          if (
            !disposed &&
            !element.contains(document.activeElement) &&
            document.activeElement !== options.opener
          )
            options.onDismiss();
        }),
      { signal: ac.signal },
    );
  if (options.autoFocus !== false)
    queueMicrotask(() => {
      if (!disposed && element.isConnected && !element.contains(document.activeElement))
        focusNoScroll(
          element.querySelector<HTMLElement>(
            'input:not(:disabled), [aria-current="true"], [aria-current="page"], [aria-pressed="true"]',
          ) ?? visibleItems(element, FOCUSABLE)[0],
        );
    });
  return () => {
    disposed = true;
    ac.abort();
    unbindLayer();
  };
}
