import { Portal } from "@solidjs/web";
import { createSignal, For, onSettled, Show } from "solid-js";
import {
  computeTooltipPlacement,
  defaultTooltipTiming,
  resolveTooltipDelay,
  type TooltipSpeed,
  type TooltipWarmupState,
} from "./tooltip-timing";

interface ActiveTooltip {
  readonly element: HTMLElement;
  readonly text: string;
  readonly shortcuts: readonly string[];
  readonly left: number;
  readonly top: number;
  readonly side: "bottom" | "top";
  readonly instant: boolean;
}

function parseShortcuts(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function tooltipTargetFrom(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  const match = node.closest<HTMLElement>("[data-tip]");
  if (!match) return null;
  const text = match.getAttribute("data-tip")?.trim();
  return text ? match : null;
}

/**
 * Global OS-grade Smart Tooltip host (Linear craft):
 * - Attach `data-tip="Label"`, optional `data-tip-kbd="⌘J"` (comma-separated chords like `G,H`),
 *   and optional `data-tip-speed="quick"` to any interactive element.
 * - First hover waits calmly; hovering adjacent controls transfers instantaneously (0ms).
 */
export function SmartTooltipHost() {
  const [active, setActive] = createSignal<ActiveTooltip | null>(null);
  let tooltipEl: HTMLDivElement | undefined;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTarget: HTMLElement | null = null;
  let shownAnchorTop = 0;
  let shownAnchorLeft = 0;
  let warmup: TooltipWarmupState = { active: false, lastHiddenAt: 0 };

  function clearTimer() {
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
    pendingTarget = null;
  }

  function clearExitTimer() {
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  }

  function hide(recordWarmup = true) {
    clearTimer();
    clearExitTimer();
    if (warmup.active && recordWarmup) {
      warmup = { active: false, lastHiddenAt: Date.now() };
    } else if (!recordWarmup) {
      warmup = { active: false, lastHiddenAt: 0 };
    }
    if (active()) setActive(null);
  }

  function scheduleHide(recordWarmup = true) {
    clearTimer();
    if (!active()) return;
    if (exitTimer !== undefined) return;
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      hide(recordWarmup);
    }, defaultTooltipTiming.exitGraceMs);
  }

  function showFor(element: HTMLElement, instant: boolean) {
    clearExitTimer();
    if (!element.isConnected) {
      hide(false);
      return;
    }
    const text = element.getAttribute("data-tip")?.trim();
    if (!text) {
      hide(false);
      return;
    }
    const shortcuts = parseShortcuts(element.getAttribute("data-tip-kbd"));
    const anchor = element.getBoundingClientRect();
    if (anchor.width === 0 && anchor.height === 0) {
      hide(false);
      return;
    }
    shownAnchorTop = anchor.top;
    shownAnchorLeft = anchor.left;
    warmup = { active: true, lastHiddenAt: 0 };
    const initial = computeTooltipPlacement(
      anchor,
      { width: Math.min(260, text.length * 7 + shortcuts.length * 24 + 24), height: 28 },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setActive({
      element,
      text,
      shortcuts,
      left: initial.left,
      top: initial.top,
      side: initial.side,
      instant,
    });
    queueMicrotask(() => {
      if (!tooltipEl || !element.isConnected || active()?.element !== element) return;
      const measuredRect = element.getBoundingClientRect();
      shownAnchorTop = measuredRect.top;
      shownAnchorLeft = measuredRect.left;
      const measured = computeTooltipPlacement(
        measuredRect,
        { width: tooltipEl.offsetWidth, height: tooltipEl.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
      );
      setActive((current) =>
        current && current.element === element
          ? { ...current, left: measured.left, top: measured.top, side: measured.side }
          : current,
      );
    });
  }

  function scheduleShow(element: HTMLElement) {
    clearExitTimer();
    if (active()?.element === element) return;
    if (pendingTarget === element) return;
    clearTimer();
    const speedAttr = element.getAttribute("data-tip-speed");
    const speed: TooltipSpeed = speedAttr === "quick" ? "quick" : "normal";
    const delay = resolveTooltipDelay(warmup, speed, Date.now());
    if (delay === 0) {
      showFor(element, true);
      return;
    }
    pendingTarget = element;
    pendingTimer = setTimeout(() => {
      const target = pendingTarget;
      pendingTimer = undefined;
      pendingTarget = null;
      if (target) showFor(target, false);
    }, delay);
  }

  onSettled(() => {
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = tooltipTargetFrom(event.target);
      if (!target) {
        if (active() || pendingTarget) scheduleHide(true);
        return;
      }
      scheduleShow(target);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const current = active()?.element ?? pendingTarget;
      if (!current) return;
      const related = event.relatedTarget;
      if (related instanceof Node && current.contains(related)) return;
      const next = tooltipTargetFrom(related);
      if (next) {
        scheduleShow(next);
        return;
      }
      scheduleHide(true);
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = tooltipTargetFrom(event.target);
      if (!target) return;
      // Show on keyboard focus-visible, not after a pointer click.
      try {
        if (!target.matches(":focus-visible")) return;
      } catch {
        return;
      }
      scheduleShow(target);
    };

    const onFocusOut = () => {
      if (active() || pendingTarget) hide(false);
    };

    const onImmediateDismiss = () => hide(false);
    const onScroll = (event: Event) => {
      const current = active();
      if (!current) {
        if (pendingTarget) hide(false);
        return;
      }
      const scrollTarget = event.target;
      if (
        scrollTarget instanceof Node &&
        scrollTarget !== document &&
        !scrollTarget.contains(current.element)
      ) {
        return;
      }
      const rect = current.element.getBoundingClientRect();
      if (Math.abs(rect.top - shownAnchorTop) < 4 && Math.abs(rect.left - shownAnchorLeft) < 4) {
        return;
      }
      hide(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide(false);
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onImmediateDismiss, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onImmediateDismiss);
    window.addEventListener("blur", onImmediateDismiss);

    return () => {
      clearTimer();
      clearExitTimer();
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onImmediateDismiss, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onImmediateDismiss);
      window.removeEventListener("blur", onImmediateDismiss);
    };
  });

  return (
    <Show when={active()}>
      {(tip) => (
        <Portal>
          <div
            ref={tooltipEl}
            class="kabiro-smart-tooltip pointer-events-none fixed z-[calc(var(--layer-modal)+40)] inline-flex max-w-[min(280px,calc(100vw-var(--space-4)))] select-none items-center gap-1.5 whitespace-nowrap rounded-sm border border-glass-border-strong bg-[var(--material-tooltip)] [background-image:var(--glass-sheen)] px-2 py-1 font-sans text-xs font-medium leading-[1.3] text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] data-[instant=false]:animate-[glass-materialize_130ms_var(--ease-enter)] data-[side=bottom]:origin-top data-[side=top]:origin-bottom motion-reduce:animate-none"
            role="tooltip"
            data-side={tip().side}
            data-instant={tip().instant ? "true" : "false"}
            style={{
              left: `${tip().left}px`,
              top: `${tip().top}px`,
            }}
          >
            <span class="kabiro-smart-tooltip-label overflow-hidden text-ellipsis">
              {tip().text}
            </span>
            <Show when={tip().shortcuts.length > 0}>
              <span
                class="kabiro-smart-tooltip-keys inline-flex items-center gap-0.5"
                aria-hidden="true"
              >
                <For each={tip().shortcuts}>
                  {(key) => (
                    <kbd class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-xs border border-line-subtle bg-chrome px-1 font-mono text-[10px] font-semibold leading-none text-ink-muted">
                      {key}
                    </kbd>
                  )}
                </For>
              </span>
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  );
}
