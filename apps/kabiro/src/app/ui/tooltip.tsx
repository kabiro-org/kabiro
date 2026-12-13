import { Portal } from "@solidjs/web";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import {
  computeTooltipPlacement,
  defaultTooltipTiming,
  resolveTooltipDelay,
  type TooltipAnchorMode,
  type TooltipSpeed,
  type TooltipWarmupState,
} from "./client";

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

function updateDescribedBy(el: HTMLElement | null, id: string, add: boolean) {
  if (!el) return;
  const tokens = (el.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((token) => token && token !== id);
  if (add) tokens.push(id);
  if (tokens.length > 0) el.setAttribute("aria-describedby", tokens.join(" "));
  else el.removeAttribute("aria-describedby");
}

/**
 * Global OS-grade Smart Tooltip host (Linear craft):
 * - Attach `data-tip="Label"`, optional `data-tip-kbd="⌘J"` (comma-separated chords like `G,H`),
 *   and optional `data-tip-speed="quick"` to any interactive element.
 * - First hover waits calmly; hovering adjacent controls transfers instantaneously (0ms).
 */
export function SmartTooltipHost() {
  const tooltipId = `kabiro-smart-tooltip-${createUniqueId()}`;
  const [active, setActive] = createSignal<ActiveTooltip | null>(null);
  let tooltipEl: HTMLDivElement | undefined;
  let describedElement: HTMLElement | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTarget: HTMLElement | null = null;
  let pendingPointerY: number | undefined;
  let activePointerY: number | undefined;
  let shownAnchorTop = 0;
  let shownAnchorLeft = 0;
  let warmup: TooltipWarmupState = { active: false, lastHiddenAt: 0 };

  function setDescribedBy(el: HTMLElement | null) {
    if (describedElement === el) return;
    updateDescribedBy(describedElement, tooltipId, false);
    describedElement = el;
    updateDescribedBy(el, tooltipId, true);
  }

  function anchorModeOf(element: HTMLElement): TooltipAnchorMode {
    return element.getAttribute("data-tip-anchor") === "pointer" ? "pointer" : "edge";
  }

  function placeFor(
    element: HTMLElement,
    size: { width: number; height: number },
    anchor = element.getBoundingClientRect(),
  ) {
    return computeTooltipPlacement(
      anchor,
      size,
      { width: window.innerWidth, height: window.innerHeight },
      8,
      8,
      { anchorMode: anchorModeOf(element), pointerY: activePointerY },
    );
  }

  function clearPending() {
    clearTimeout(pendingTimer);
    pendingTimer = undefined;
    pendingTarget = null;
    pendingPointerY = undefined;
  }

  function clearExit() {
    clearTimeout(exitTimer);
    exitTimer = undefined;
  }

  function hide(recordWarmup = true) {
    clearPending();
    clearExit();
    activePointerY = undefined;
    setDescribedBy(null);
    if (warmup.active && recordWarmup) {
      warmup = { active: false, lastHiddenAt: Date.now() };
    } else if (!recordWarmup) {
      warmup = { active: false, lastHiddenAt: 0 };
    }
    if (active()) setActive(null);
  }

  function scheduleHide(recordWarmup = true) {
    clearPending();
    if (!active() || exitTimer !== undefined) return;
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      hide(recordWarmup);
    }, defaultTooltipTiming.exitGraceMs);
  }

  function showFor(element: HTMLElement, instant: boolean, pointerY?: number) {
    clearExit();
    const text = element.isConnected ? element.getAttribute("data-tip")?.trim() : "";
    const anchor = text ? element.getBoundingClientRect() : undefined;
    if (!text || !anchor || (anchor.width === 0 && anchor.height === 0)) {
      hide(false);
      return;
    }
    const shortcuts = parseShortcuts(element.getAttribute("data-tip-kbd"));
    activePointerY = anchorModeOf(element) === "pointer" ? pointerY : undefined;
    shownAnchorTop = anchor.top;
    shownAnchorLeft = anchor.left;
    warmup = { active: true, lastHiddenAt: 0 };
    const initial = placeFor(
      element,
      { width: Math.min(260, text.length * 7 + shortcuts.length * 24 + 24), height: 28 },
      anchor,
    );
    setDescribedBy(element);
    setActive({ element, text, shortcuts, ...initial, instant });
    queueMicrotask(() => {
      if (!tooltipEl || !element.isConnected || active()?.element !== element) return;
      const measuredRect = element.getBoundingClientRect();
      shownAnchorTop = measuredRect.top;
      shownAnchorLeft = measuredRect.left;
      const measured = placeFor(
        element,
        { width: tooltipEl.offsetWidth, height: tooltipEl.offsetHeight },
        measuredRect,
      );
      setActive((current) =>
        current?.element === element ? { ...current, ...measured } : current,
      );
    });
  }

  function scheduleShow(element: HTMLElement, pointerY?: number) {
    clearExit();
    if (active()?.element === element) return;
    if (pendingTarget === element) {
      if (pointerY !== undefined) pendingPointerY = pointerY;
      return;
    }
    clearPending();
    const speed: TooltipSpeed =
      element.getAttribute("data-tip-speed") === "quick" ? "quick" : "normal";
    const delay = resolveTooltipDelay(warmup, speed, Date.now());
    if (delay === 0) {
      showFor(element, true, pointerY);
      return;
    }
    pendingTarget = element;
    pendingPointerY = pointerY;
    pendingTimer = setTimeout(() => {
      const target = pendingTarget;
      const savedPointerY = pendingPointerY;
      clearPending();
      if (target) showFor(target, false, savedPointerY);
    }, delay);
  }

  onSettled(() => {
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    const onImmediateDismiss = () => hide(false);

    document.addEventListener(
      "pointerover",
      (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        const target = tooltipTargetFrom(event.target);
        if (!target) {
          if (active() || pendingTarget) scheduleHide(true);
          return;
        }
        scheduleShow(target, event.clientY);
      },
      capture,
    );

    document.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        if (pendingTarget && anchorModeOf(pendingTarget) === "pointer") {
          pendingPointerY = event.clientY;
          return;
        }
        const current = active();
        if (!current || !tooltipEl || anchorModeOf(current.element) !== "pointer") return;
        activePointerY = event.clientY;
        const measured = placeFor(current.element, {
          width: tooltipEl.offsetWidth,
          height: tooltipEl.offsetHeight,
        });
        if (
          measured.left !== current.left ||
          measured.top !== current.top ||
          measured.side !== current.side
        ) {
          setActive((prev) =>
            prev?.element === current.element ? { ...prev, ...measured } : prev,
          );
        }
      },
      capture,
    );

    document.addEventListener(
      "pointerout",
      (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        const current = active()?.element ?? pendingTarget;
        if (!current) return;
        const related = event.relatedTarget;
        if (related instanceof Node && current.contains(related)) return;
        const next = tooltipTargetFrom(related);
        if (next) scheduleShow(next, event.clientY);
        else scheduleHide(true);
      },
      capture,
    );

    document.addEventListener("pointerdown", onImmediateDismiss, capture);

    document.addEventListener(
      "focusin",
      (event: FocusEvent) => {
        const target = tooltipTargetFrom(event.target);
        if (!target) return;
        // Show on keyboard focus-visible, not after a pointer click.
        try {
          if (!target.matches(":focus-visible")) return;
        } catch {
          return;
        }
        scheduleShow(target, undefined);
      },
      capture,
    );

    document.addEventListener(
      "focusout",
      () => {
        if (active() || pendingTarget) hide(false);
      },
      capture,
    );

    document.addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        if (event.key === "Escape") hide(false);
      },
      capture,
    );

    window.addEventListener(
      "scroll",
      (event: Event) => {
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
      },
      capture,
    );

    window.addEventListener("resize", onImmediateDismiss, { signal: controller.signal });
    window.addEventListener("blur", onImmediateDismiss, { signal: controller.signal });

    return () => {
      controller.abort();
      clearPending();
      clearExit();
      setDescribedBy(null);
    };
  });

  return (
    <Show when={active()}>
      {(tip) => (
        <Portal>
          <div
            id={tooltipId}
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
