import type { VirtualAnchor } from "@ui-sdk/core";
import { Tooltip, TooltipContent } from "@ui-sdk/solid/tooltip";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";

type Side = "top" | "bottom" | "right" | "left";
type ActiveTooltip = {
  readonly element: HTMLElement;
  readonly anchor: HTMLElement | VirtualAnchor;
  readonly pointer: boolean;
  readonly side: Side;
  readonly text: string;
  readonly shortcuts: readonly string[];
  readonly instant: boolean;
};

const SIDES = new Set<Side>(["top", "bottom", "left", "right"]);
const tipTarget = (node: EventTarget | null) => {
  const el = node instanceof Element ? node.closest<HTMLElement>("[data-tip]") : null;
  return el?.getAttribute("data-tip")?.trim() ? el : null;
};
const pointerAnchor = (el: HTMLElement, y?: number): VirtualAnchor => ({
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
const setDescribed = (el: HTMLElement | null, id: string, add: boolean) => {
  if (!el) return;
  const ids = (el.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((v) => v && v !== id);
  if (add) ids.push(id);
  if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
  else el.removeAttribute("aria-describedby");
};

export function SmartTooltipHost() {
  const tooltipId = `kabiro-smart-tooltip-${createUniqueId()}`;
  const [active, setActive] = createSignal<ActiveTooltip | null>(null);
  let [describedEl, timer, pending, shownAt, warmUntil] = [
    null as HTMLElement | null,
    undefined as ReturnType<typeof setTimeout> | undefined,
    null as { target: HTMLElement; y?: number | undefined } | null,
    { top: 0, left: 0 },
    0,
  ];
  const describe = (el: HTMLElement | null) => {
    if (describedEl === el) return;
    setDescribed(describedEl, tooltipId, false);
    describedEl = el;
    setDescribed(el, tooltipId, true);
  };
  const clear = () => {
    clearTimeout(timer);
    [timer, pending] = [undefined, null];
  };
  const hide = (keepWarm = false) => {
    clear();
    describe(null);
    warmUntil = keepWarm && active() ? Date.now() + 450 : 0;
    if (active()) setActive(null);
  };
  const showFor = (element: HTMLElement, instant: boolean, y?: number) => {
    clear();
    const text = element.isConnected ? element.getAttribute("data-tip")?.trim() : "";
    const rect = text ? element.getBoundingClientRect() : undefined;
    if (!text || !rect || (!rect.width && !rect.height)) return hide();
    const pointer = element.getAttribute("data-tip-anchor") === "pointer";
    const explicit = element.getAttribute("data-tip-side") as Side | null;
    const onLeftRail = Boolean(element.closest(".top-dock-bar")) && window.innerWidth > 640;
    const side: Side =
      explicit && SIDES.has(explicit)
        ? explicit
        : onLeftRail
          ? "right"
          : pointer
            ? "top"
            : "bottom";
    shownAt = { top: rect.top, left: rect.left };
    describe(element);
    setActive({
      element,
      anchor: pointer ? pointerAnchor(element, y) : element,
      pointer,
      side,
      text,
      shortcuts: (element.getAttribute("data-tip-kbd") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      instant,
    });
  };
  const scheduleShow = (el: HTMLElement, y?: number) => {
    if (active()?.element === el) return clear();
    if (pending?.target === el) {
      if (y !== undefined) pending.y = y;
      return;
    }
    clear();
    if (active() || Date.now() <= warmUntil) return showFor(el, true, y);
    pending = { target: el, y };
    timer = setTimeout(
      () => {
        const next = pending;
        clear();
        if (next) showFor(next.target, false, next.y);
      },
      el.getAttribute("data-tip-speed") === "quick" ? 160 : 520,
    );
  };
  const scheduleHide = () => {
    clear();
    if (active()) timer = setTimeout(() => hide(true), 85);
  };

  onSettled(() => {
    let moveFrame: number | undefined;
    let scrollFrame: number | undefined;
    let pointerY = 0;
    const ac = new AbortController();
    const cap = { capture: true, signal: ac.signal };
    const dismiss = () => hide();
    const on = <K extends keyof DocumentEventMap>(type: K, fn: (e: DocumentEventMap[K]) => void) =>
      document.addEventListener(type, fn, cap);
    on("pointerover", (e) => {
      if (e.pointerType === "touch") return;
      const target = tipTarget(e.target);
      if (target) scheduleShow(target, e.clientY);
      else if (active() || pending) scheduleHide();
    });
    on("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      pointerY = e.clientY;
      moveFrame ??= requestAnimationFrame(() => {
        moveFrame = undefined;
        if (pending?.target.getAttribute("data-tip-anchor") === "pointer") {
          pending.y = pointerY;
          return;
        }
        const cur = active();
        if (cur?.pointer)
          setActive((p) =>
            p?.element === cur.element ? { ...p, anchor: pointerAnchor(cur.element, pointerY) } : p,
          );
      });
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
      if (target?.matches(":focus-visible")) scheduleShow(target);
    });
    on("focusout", (e) => {
      const cur = active()?.element ?? pending?.target;
      if (cur && e.target instanceof Node && (cur === e.target || cur.contains(e.target))) hide();
    });
    on("keydown", (e) => e.key === "Escape" && dismiss());
    window.addEventListener(
      "scroll",
      (e) => {
        const cur = active();
        const el = cur?.element ?? pending?.target;
        if (!el) return;
        if (e.target instanceof Node && e.target !== document && !e.target.contains(el)) return;
        scrollFrame ??= requestAnimationFrame(() => {
          scrollFrame = undefined;
          const cur = active();
          if (!cur) return hide();
          const r = cur.element.getBoundingClientRect();
          if (Math.abs(r.top - shownAt.top) >= 4 || Math.abs(r.left - shownAt.left) >= 4) hide();
        });
      },
      cap,
    );
    for (const ev of ["resize", "blur"] as const)
      window.addEventListener(ev, dismiss, { signal: ac.signal });
    return () => {
      if (moveFrame !== undefined) cancelAnimationFrame(moveFrame);
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
      ac.abort();
      clear();
      describe(null);
    };
  });

  return (
    <Tooltip open={Boolean(active())} onOpenChange={(open) => !open && hide()}>
      <Show when={active()}>
        {(tip) => (
          <TooltipContent
            id={tooltipId}
            anchor={tip().anchor}
            side={tip().side}
            sideOffset={tip().side === "right" ? 10 : tip().pointer ? 14 : 8}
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
