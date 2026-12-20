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

const tipTarget = (node: EventTarget | null): HTMLElement | null => {
  const match = node instanceof Element ? node.closest<HTMLElement>("[data-tip]") : null;
  return match?.getAttribute("data-tip")?.trim() ? match : null;
};
const isPointerAnchored = (el: HTMLElement) => el.getAttribute("data-tip-anchor") === "pointer";
const makePointerAnchor = (el: HTMLElement, y?: number): VirtualAnchor => ({
  getBoundingClientRect() {
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: Math.max(r.top + 8, Math.min(y ?? r.top + r.height / 2, r.bottom - 8)),
      width: 0,
      height: 0,
    };
  },
});

function setDescribed(el: HTMLElement | null, id: string, add: boolean) {
  if (!el) return;
  const tokens = (el.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((token) => token && token !== id);
  if (add) tokens.push(id);
  if (tokens.length) el.setAttribute("aria-describedby", tokens.join(" "));
  else el.removeAttribute("aria-describedby");
}

export function SmartTooltipHost() {
  const tooltipId = `kabiro-smart-tooltip-${createUniqueId()}`;
  const [active, setActive] = createSignal<ActiveTooltip | null>(null);
  let describedEl: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { target: HTMLElement; y?: number | undefined } | null = null;
  let shownAt = { top: 0, left: 0 };
  let [warm, lastHiddenAt] = [false, 0];

  const describe = (el: HTMLElement | null) => {
    if (describedEl === el) return;
    setDescribed(describedEl, tooltipId, false);
    describedEl = el;
    setDescribed(el, tooltipId, true);
  };
  const cancelTimer = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = null;
  };
  const hide = (recordWarm = true) => {
    cancelTimer();
    describe(null);
    lastHiddenAt = warm && recordWarm ? Date.now() : 0;
    warm = false;
    if (active()) setActive(null);
  };
  const showFor = (element: HTMLElement, instant: boolean, pointerY?: number) => {
    cancelTimer();
    const text = element.isConnected ? element.getAttribute("data-tip")?.trim() : "";
    const rect = text ? element.getBoundingClientRect() : undefined;
    if (!text || !rect || (!rect.width && !rect.height)) return hide(false);
    const pointer = isPointerAnchored(element);
    shownAt = { top: rect.top, left: rect.left };
    warm = true;
    lastHiddenAt = 0;
    describe(element);
    setActive({
      element,
      anchor: pointer ? makePointerAnchor(element, pointerY) : element,
      pointer,
      text,
      shortcuts: (element.getAttribute("data-tip-kbd") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      instant,
    });
  };
  const scheduleShow = (element: HTMLElement, pointerY?: number) => {
    if (active()?.element === element) return void cancelTimer();
    if (pending?.target === element) {
      if (pointerY !== undefined) pending.y = pointerY;
      return;
    }
    cancelTimer();
    if (warm || (lastHiddenAt > 0 && Date.now() - lastHiddenAt <= 450))
      return showFor(element, true, pointerY);
    pending = { target: element, y: pointerY };
    timer = setTimeout(
      () => {
        const next = pending;
        cancelTimer();
        if (next) showFor(next.target, false, next.y);
      },
      element.getAttribute("data-tip-speed") === "quick" ? 160 : 520,
    );
  };
  const scheduleHide = () => {
    cancelTimer();
    if (active()) timer = setTimeout(() => hide(true), 85);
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
      else if (active() || pending) scheduleHide();
    });
    on("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      if (pending && isPointerAnchored(pending.target)) {
        pending.y = e.clientY;
        return;
      }
      const cur = active();
      if (cur?.pointer)
        setActive((prev) =>
          prev?.element === cur.element
            ? { ...prev, anchor: makePointerAnchor(cur.element, e.clientY) }
            : prev,
        );
    });
    on("pointerout", (e) => {
      if (e.pointerType === "touch") return;
      const cur = active()?.element ?? pending?.target;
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
    on("focusout", () => (active() || pending) && hide(false));
    on("keydown", (e) => e.key === "Escape" && hide(false));
    window.addEventListener(
      "scroll",
      (e) => {
        const cur = active();
        if (!cur) return void (pending && hide(false));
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
      cancelTimer();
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
            <span class="overflow-hidden text-ellipsis">{tip().text}</span>
            <Show when={tip().shortcuts.length > 0}>
              <span class="inline-flex items-center gap-0.5" aria-hidden="true">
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
