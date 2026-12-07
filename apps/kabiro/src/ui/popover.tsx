import { bindLayer } from "@ui-sdk/core";
import {
  Popover as PrimitivePopover,
  PopoverClose as PrimitivePopoverClose,
  PopoverContent as PrimitivePopoverContent,
  PopoverTrigger as PrimitivePopoverTrigger,
} from "@ui-sdk/solid/popover";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { mergePartClass } from "./class-name";

export const Popover = PrimitivePopover;
export const PopoverTrigger = PrimitivePopoverTrigger;
export const PopoverClose = PrimitivePopoverClose;

export function PopoverContent(props: ComponentProps<typeof PrimitivePopoverContent>) {
  return (
    <PrimitivePopoverContent
      sideOffset={props.sideOffset ?? 4}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(
        "glass-popover m-0 max-h-[var(--available-height,calc(100dvh-16px))] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none",
        props.class,
      )}
    />
  );
}

function nextFocusableButton(
  available: readonly HTMLElement[],
  index: number,
  key: string,
): HTMLElement | undefined {
  if (key === "ArrowDown") return available[(index + 1) % available.length];
  if (key === "ArrowUp") return available[(index - 1 + available.length) % available.length];
  if (key === "Home") return available[0];
  if (key === "End") return available.at(-1);
  return undefined;
}

function handlePopoverInputArrowDown(
  element: HTMLElement,
  event: KeyboardEvent,
  available: readonly HTMLElement[],
) {
  if (event.key !== "ArrowDown" || !(event.target instanceof HTMLInputElement)) return;
  event.preventDefault();
  const preferred = element.querySelector<HTMLElement>(
    '[aria-current="true"], [aria-current="page"], [data-popover-option]:not(:disabled)',
  );
  const fallback = event.target.hasAttribute("data-popover-search") ? undefined : available[0];
  (preferred ?? fallback)?.focus({ preventScroll: true });
}

/**
 * Coordinates keyboard navigation, initial focus, focus-out dismissal, and UI SDK's
 * shared layer stack (Escape + outside-press) for in-place persistent panels that stay
 * mounted in layout (such as responsive sidebars or desktop shell panels).
 */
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
  const focusableButtons = () =>
    Array.from(element.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]")).filter(
      (button) => button.getClientRects().length > 0,
    );

  const unbindLayer = bindLayer(element, {
    contains: (target) =>
      Boolean(options.opener?.contains(target)) || Boolean(options.contains?.(target)),
    onDismiss: (reason) => {
      options.onDismiss();
      if (reason === "escape-key") options.opener?.focus({ preventScroll: true });
    },
  });

  const onKeyDown = (event: KeyboardEvent) => {
    const available = focusableButtons();
    const index = event.target instanceof HTMLElement ? available.indexOf(event.target) : -1;
    if (index < 0) {
      handlePopoverInputArrowDown(element, event, available);
      return;
    }
    const next = nextFocusableButton(available, index, event.key);
    if (next) {
      event.preventDefault();
      next.focus({ preventScroll: true });
    }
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
      ) {
        options.onDismiss();
      }
    });
  };

  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("focusout", onFocusOut);

  if (options.autoFocus !== false) {
    queueMicrotask(() => {
      if (disposed || !element.isConnected || element.contains(document.activeElement)) return;
      (
        element.querySelector<HTMLElement>("input:not(:disabled)") ??
        element.querySelector<HTMLElement>(
          '[aria-current="true"], [aria-current="page"], [aria-pressed="true"]:not(.background-option)',
        ) ??
        focusableButtons()[0]
      )?.focus({ preventScroll: true });
    });
  }

  return () => {
    disposed = true;
    unbindLayer();
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("focusout", onFocusOut);
  };
}
