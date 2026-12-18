import type { VirtualAnchor } from "@ui-sdk/core";
import { Tooltip, TooltipContent } from "@ui-sdk/solid/tooltip";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";

interface ActiveTooltip {
  readonly element: HTMLElement;
  readonly anchor: HTMLElement | VirtualAnchor;
  readonly pointer: boolean;
  readonly text: string;
  readonly shortcuts: readonly string[];
  readonly instant: boolean;
}

const NORMAL_DELAY_MS = 520;
const QUICK_DELAY_MS = 160;
const WARMUP_MS = 450;
const EXIT_GRACE_MS = 85;

const tipTarget = (node: EventTarget | null): HTMLElement | null => {
  const match = node instanceof Element ? node.closest<HTMLElement>("[data-tip]") : null;
  return match?.getAttribute("data-tip")?.trim() ? match : null;
};
const isPointerAnchored = (el: HTMLElement) => el.getAttribute("data-tip-anchor") === "pointer";
const makePointerAnchor = (el: HTMLElement, y?: number): VirtualAnchor => ({
  getBoundingClientRect() {
    const r = el.getBoundingClientRect();
    const clampedY = Math.max(r.top + 8, Math.min(y ?? r.top + r.height / 2, r.bottom - 8));
    return { x: r.left + r.width / 2, y: clampedY, width: 0, height: 0 };
  },
});

function setDescribed(el: HTMLElement | null, id: string, add: boolean) {
  if (!el) return;
  const tokens = (el.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((t) => t && t !== id);
  if (add) tokens.push(id);
  if (tokens.length) el.setAttribute("aria-describedby", tokens.join(" "));
  else el.removeAttribute("aria-describedby");
}

export function SmartTooltipHost() {
  const tooltipId = `kabiro-smart-tooltip-${createUniqueId()}`;
  const [active, setActive] = createSignal<ActiveTooltip | null>(null);
  let describedEl: HTMLElement | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTarget: HTMLElement | null = null;
  let pendingY: number | undefined;
  let shownAt: { top: number; left: number } = { top: 0, left: 0 };
  let warm = false;
  let lastHiddenAt = 0;

  const describe = (el: HTMLElement | null) => {
    if (describedEl === el) return;
    setDescribed(describedEl, tooltipId, false);
    describedEl = el;
    setDescribed(el, tooltipId, true);
  };
  const clearTimers = () => {
    clearTimeout(pendingTimer);
    clearTimeout(exitTimer);
    pendingTimer = exitTimer = pendingY = undefined;
    pendingTarget = null;
  };
  const hide = (recordWarm = true) => {
    clearTimers();
    describe(null);
    lastHiddenAt = warm && recordWarm ? Date.now() : 0;
    warm = false;
    if (active()) setActive(null);
  };
  const scheduleHide = () => {
    clearTimeout(pendingTimer);
    pendingTimer = pendingY = undefined;
    pendingTarget = null;
    if (!active() || exitTimer !== undefined) return;
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      hide(true);
    }, EXIT_GRACE_MS);
  };
  const showFor = (element: HTMLElement, instant: boolean, pointerY?: number) => {
    clearTimeout(exitTimer);
    exitTimer = undefined;
    const text = element.isConnected ? element.getAttribute("data-tip")?.trim() : "";
    const rect = text ? element.getBoundingClientRect() : undefined;
    if (!text || !rect || (rect.width === 0 && rect.height === 0)) return hide(false);
    const pointer = isPointerAnchored(element);
    const shortcuts = (element.getAttribute("data-tip-kbd") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    shownAt = { top: rect.top, left: rect.left };
    warm = true;
    lastHiddenAt = 0;
    describe(element);
    setActive({
      element,
      anchor: pointer ? makePointerAnchor(element, pointerY) : element,
      pointer,
      text,
      shortcuts,
      instant,
    });
  };
  const scheduleShow = (element: HTMLElement, pointerY?: number) => {
    clearTimeout(exitTimer);
    exitTimer = undefined;
    if (active()?.element === element) return;
    if (pendingTarget === element) {
      if (pointerY !== undefined) pendingY = pointerY;
      return;
    }
    clearTimeout(pendingTimer);
    const isWarm = warm || (lastHiddenAt > 0 && Date.now() - lastHiddenAt <= WARMUP_MS);
    if (isWarm) return showFor(element, true, pointerY);
    const delay =
      element.getAttribute("data-tip-speed") === "quick" ? QUICK_DELAY_MS : NORMAL_DELAY_MS;
    pendingTarget = element;
    pendingY = pointerY;
    pendingTimer = setTimeout(() => {
      const [target, y] = [pendingTarget, pendingY];
      pendingTimer = pendingY = undefined;
      pendingTarget = null;
      if (target) showFor(target, false, y);
    }, delay);
  };

  onSettled(() => {
    const ac = new AbortController();
    const capture = { capture: true, signal: ac.signal };
    const dismiss = () => hide(false);
    const on = <K extends keyof DocumentEventMap>(type: K, fn: (e: DocumentEventMap[K]) => void) =>
      document.addEventListener(type, fn, capture);

    on("pointerover", (e) => {
      if (e.pointerType === "touch") return;
      const target = tipTarget(e.target);
      if (target) scheduleShow(target, e.clientY);
      else if (active() || pendingTarget) scheduleHide();
    });
    on("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      if (pendingTarget && isPointerAnchored(pendingTarget)) {
        pendingY = e.clientY;
        return;
      }
      const cur = active();
      if (!cur?.pointer) return;
      setActive((prev) =>
        prev?.element === cur.element
          ? { ...prev, anchor: makePointerAnchor(cur.element, e.clientY) }
          : prev,
      );
    });
    on("pointerout", (e) => {
      if (e.pointerType === "touch") return;
      const cur = active()?.element ?? pendingTarget;
      if (!cur || (e.relatedTarget instanceof Node && cur.contains(e.relatedTarget))) return;
      const next = tipTarget(e.relatedTarget);
      if (next) scheduleShow(next, e.clientY);
      else scheduleHide();
    });
    on("pointerdown", dismiss);
    on("focusin", (e) => {
      const target = tipTarget(e.target);
      try {
        if (target?.matches(":focus-visible")) scheduleShow(target);
      } catch {
        /* ignore */
      }
    });
    on("focusout", () => (active() || pendingTarget) && hide(false));
    on("keydown", (e) => e.key === "Escape" && hide(false));
    window.addEventListener(
      "scroll",
      (e) => {
        const cur = active();
        if (!cur) return void (pendingTarget && hide(false));
        if (e.target instanceof Node && e.target !== document && !e.target.contains(cur.element))
          return;
        const rect = cur.element.getBoundingClientRect();
        if (Math.abs(rect.top - shownAt.top) >= 4 || Math.abs(rect.left - shownAt.left) >= 4)
          hide(false);
      },
      capture,
    );
    window.addEventListener("resize", dismiss, { signal: ac.signal });
    window.addEventListener("blur", dismiss, { signal: ac.signal });
    return () => {
      ac.abort();
      clearTimers();
      describe(null);
    };
  });

  return (
    <Tooltip open={Boolean(active())} onOpenChange={(open) => !open && hide(false)}>
      <Show when={active()}>
        {(tip) => (
          <TooltipContent
            id={tooltipId}
            anchor={tip().anchor}
            side={tip().pointer ? "top" : "bottom"}
            sideOffset={tip().pointer ? 14 : 8}
            collisionPadding={8}
            data-instant={tip().instant ? "true" : "false"}
            class="kabiro-smart-tooltip pointer-events-none z-[calc(var(--layer-modal)+40)] inline-flex max-w-[min(280px,calc(100vw-var(--space-4)))] select-none items-center gap-1.5 whitespace-nowrap rounded-sm border border-glass-border-strong bg-[var(--material-tooltip)] [background-image:var(--glass-sheen)] px-2 py-1 font-sans text-xs font-medium leading-[1.3] text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] data-[instant=false]:animate-[glass-materialize_130ms_var(--ease-enter)] data-[side=bottom]:origin-top data-[side=top]:origin-bottom motion-reduce:animate-none"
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
          </TooltipContent>
        )}
      </Show>
    </Tooltip>
  );
}
