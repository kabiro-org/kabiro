import { Portal } from "@solidjs/web";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import {
  computeTooltipPlacement,
  defaultTooltipTiming,
  resolveTooltipDelay,
  type TooltipAnchorMode,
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

const tooltipTargetFrom = (node: EventTarget | null): HTMLElement | null => {
  const match = node instanceof Element ? node.closest<HTMLElement>("[data-tip]") : null;
  return match?.getAttribute("data-tip")?.trim() ? match : null;
};

const anchorModeOf = (el: HTMLElement): TooltipAnchorMode =>
  el.getAttribute("data-tip-anchor") === "pointer" ? "pointer" : "edge";

function updateDescribedBy(el: HTMLElement | null, id: string, add: boolean) {
  if (!el) return;
  const tokens = (el.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((token) => token && token !== id);
  if (add) tokens.push(id);
  if (tokens.length) el.setAttribute("aria-describedby", tokens.join(" "));
  else el.removeAttribute("aria-describedby");
}

/** Global OS-grade Smart Tooltip host (`data-tip`, `data-tip-kbd`, `data-tip-speed`). */
export function SmartTooltipHost() {
  const tooltipId = `kabiro-smart-tooltip-${createUniqueId()}`;
  const [active, setActive] = createSignal<ActiveTooltip | null>(null);
  let tooltipEl: HTMLDivElement | undefined;
  let describedEl: HTMLElement | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTarget: HTMLElement | null = null;
  let pendingPointerY: number | undefined;
  let activePointerY: number | undefined;
  let shownTop = 0;
  let shownLeft = 0;
  let warmup: TooltipWarmupState = { active: false, lastHiddenAt: 0 };

  const setDescribedBy = (el: HTMLElement | null) => {
    if (describedEl === el) return;
    updateDescribedBy(describedEl, tooltipId, false);
    describedEl = el;
    updateDescribedBy(el, tooltipId, true);
  };

  const placeFor = (
    el: HTMLElement,
    size: { width: number; height: number },
    anchor = el.getBoundingClientRect(),
  ) =>
    computeTooltipPlacement(
      anchor,
      size,
      { width: window.innerWidth, height: window.innerHeight },
      8,
      8,
      { anchorMode: anchorModeOf(el), pointerY: activePointerY },
    );

  const clearPending = () => {
    clearTimeout(pendingTimer);
    pendingTimer = pendingPointerY = undefined;
    pendingTarget = null;
  };
  const clearExit = () => {
    clearTimeout(exitTimer);
    exitTimer = undefined;
  };

  const hide = (recordWarmup = true) => {
    clearPending();
    clearExit();
    activePointerY = undefined;
    setDescribedBy(null);
    warmup = {
      active: false,
      lastHiddenAt: warmup.active && recordWarmup ? Date.now() : 0,
    };
    if (active()) setActive(null);
  };

  const scheduleHide = (recordWarmup = true) => {
    clearPending();
    if (!active() || exitTimer !== undefined) return;
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      hide(recordWarmup);
    }, defaultTooltipTiming.exitGraceMs);
  };

  const showFor = (element: HTMLElement, instant: boolean, pointerY?: number) => {
    clearExit();
    const text = element.isConnected ? element.getAttribute("data-tip")?.trim() : "";
    const anchor = text ? element.getBoundingClientRect() : undefined;
    if (!text || !anchor || (anchor.width === 0 && anchor.height === 0)) {
      hide(false);
      return;
    }
    const shortcuts = (element.getAttribute("data-tip-kbd") ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    activePointerY = anchorModeOf(element) === "pointer" ? pointerY : undefined;
    shownTop = anchor.top;
    shownLeft = anchor.left;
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
      const rect = element.getBoundingClientRect();
      shownTop = rect.top;
      shownLeft = rect.left;
      const measured = placeFor(
        element,
        { width: tooltipEl.offsetWidth, height: tooltipEl.offsetHeight },
        rect,
      );
      setActive((cur) => (cur?.element === element ? { ...cur, ...measured } : cur));
    });
  };

  const scheduleShow = (element: HTMLElement, pointerY?: number) => {
    clearExit();
    if (active()?.element === element) return;
    if (pendingTarget === element) {
      if (pointerY !== undefined) pendingPointerY = pointerY;
      return;
    }
    clearPending();
    const speed = element.getAttribute("data-tip-speed") === "quick" ? "quick" : "normal";
    const delay = resolveTooltipDelay(warmup, speed, Date.now());
    if (delay === 0) {
      showFor(element, true, pointerY);
      return;
    }
    pendingTarget = element;
    pendingPointerY = pointerY;
    pendingTimer = setTimeout(() => {
      const target = pendingTarget;
      const savedY = pendingPointerY;
      clearPending();
      if (target) showFor(target, false, savedY);
    }, delay);
  };

  onSettled(() => {
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    const dismiss = () => hide(false);

    const on = <K extends keyof DocumentEventMap>(
      type: K,
      handler: (event: DocumentEventMap[K]) => void,
    ) => document.addEventListener(type, handler, capture);

    on("pointerover", (event) => {
      if (event.pointerType === "touch") return;
      const target = tooltipTargetFrom(event.target);
      if (target) scheduleShow(target, event.clientY);
      else if (active() || pendingTarget) scheduleHide(true);
    });
    on("pointermove", (event) => {
      if (event.pointerType === "touch") return;
      if (pendingTarget && anchorModeOf(pendingTarget) === "pointer") {
        pendingPointerY = event.clientY;
        return;
      }
      const cur = active();
      if (!cur || !tooltipEl || anchorModeOf(cur.element) !== "pointer") return;
      activePointerY = event.clientY;
      const measured = placeFor(cur.element, {
        width: tooltipEl.offsetWidth,
        height: tooltipEl.offsetHeight,
      });
      if (measured.left !== cur.left || measured.top !== cur.top || measured.side !== cur.side) {
        setActive((prev) => (prev?.element === cur.element ? { ...prev, ...measured } : prev));
      }
    });
    on("pointerout", (event) => {
      if (event.pointerType === "touch") return;
      const cur = active()?.element ?? pendingTarget;
      if (!cur) return;
      const related = event.relatedTarget;
      if (related instanceof Node && cur.contains(related)) return;
      const next = tooltipTargetFrom(related);
      if (next) scheduleShow(next, event.clientY);
      else scheduleHide(true);
    });
    on("pointerdown", dismiss);
    on("focusin", (event) => {
      const target = tooltipTargetFrom(event.target);
      if (!target) return;
      try {
        if (target.matches(":focus-visible")) scheduleShow(target, undefined);
      } catch {
        // Ignore unsupported pseudo-class checks.
      }
    });
    on("focusout", () => {
      if (active() || pendingTarget) hide(false);
    });
    on("keydown", (event) => {
      if (event.key === "Escape") hide(false);
    });
    window.addEventListener(
      "scroll",
      (event) => {
        const cur = active();
        if (!cur) {
          if (pendingTarget) hide(false);
          return;
        }
        const scrollTarget = event.target;
        if (
          scrollTarget instanceof Node &&
          scrollTarget !== document &&
          !scrollTarget.contains(cur.element)
        ) {
          return;
        }
        const rect = cur.element.getBoundingClientRect();
        if (Math.abs(rect.top - shownTop) >= 4 || Math.abs(rect.left - shownLeft) >= 4) hide(false);
      },
      capture,
    );
    window.addEventListener("resize", dismiss, { signal: controller.signal });
    window.addEventListener("blur", dismiss, { signal: controller.signal });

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
            style={{ left: `${tip().left}px`, top: `${tip().top}px` }}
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
