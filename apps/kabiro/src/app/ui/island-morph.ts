const REDUCED_MOTION = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function animateGlassBlob(from: DOMRect, toSelector: string, fromRadius: string, toRadius: string) {
  if (typeof document === "undefined" || REDUCED_MOTION()) return;
  const ghost = document.createElement("div");
  ghost.setAttribute("aria-hidden", "true");
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
    borderRadius: fromRadius,
    pointerEvents: "none",
    zIndex: "65",
    border: "1px solid var(--glass-border-strong)",
    background: "var(--material-chrome)",
    backgroundImage: "var(--glass-sheen)",
    backdropFilter: "var(--backdrop-popover)",
    boxShadow: "var(--shadow-float)",
    willChange: "left, top, width, height, border-radius, opacity",
  });
  document.body.appendChild(ghost);

  requestAnimationFrame(() => {
    const target = document.querySelector<HTMLElement>(toSelector);
    if (!target) {
      ghost.remove();
      return;
    }
    const to = target.getBoundingClientRect();
    if (to.width < 10 || to.height < 10) {
      ghost.remove();
      return;
    }
    const anim = ghost.animate(
      [
        {
          left: `${from.left}px`,
          top: `${from.top}px`,
          width: `${from.width}px`,
          height: `${from.height}px`,
          borderRadius: fromRadius,
          opacity: 0.96,
        },
        {
          left: `${to.left}px`,
          top: `${to.top}px`,
          width: `${to.width}px`,
          height: `${to.height}px`,
          borderRadius: toRadius,
          opacity: 0.14,
        },
      ],
      {
        duration: 330,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards",
      },
    );
    const cleanup = () => ghost.remove();
    anim.addEventListener("finish", cleanup, { once: true });
    anim.addEventListener("cancel", cleanup, { once: true });
  });
}

export function morphIslandToDock(sourceEl?: HTMLElement | null): void {
  const el = sourceEl ?? document.querySelector<HTMLElement>(".kabiro-island-shell");
  if (!el) return;
  const from = el.getBoundingClientRect();
  if (from.width < 10 || from.height < 10) return;
  animateGlassBlob(from, ".stage-pane-chat:not([hidden])", "26px", "18px");
}

export function morphDockToIsland(sourceEl?: HTMLElement | null): void {
  const el = sourceEl ?? document.querySelector<HTMLElement>(".stage-pane-chat:not([hidden])");
  if (!el) return;
  const from = el.getBoundingClientRect();
  if (from.width < 10 || from.height < 10) return;
  animateGlassBlob(from, ".kabiro-island-shell", "18px", "26px");
}
