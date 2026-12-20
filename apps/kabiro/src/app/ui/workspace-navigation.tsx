import { createSignal, createUniqueId, onCleanup, onSettled } from "solid-js";
import { resolvedLocale, t } from "../i18n/client";
import { Icon } from "./icon";
import { bindSurfaceLayer } from "./popover";

const isVisibleElement = (el: HTMLElement | undefined | null): el is HTMLElement =>
  Boolean(el && el.getClientRects().length > 0);

/** The same sidebar stays mounted when it becomes a compact navigation popover. */
export function createWorkspaceNavigation(options: {
  root(): HTMLElement | undefined;
  panel(): HTMLElement | undefined;
  breakpoint: number;
  active?: (() => boolean) | undefined;
}) {
  const id = `workspace-navigation-${createUniqueId()}`;
  const [compact, setCompact] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  let opener: HTMLButtonElement | undefined;
  let restoreFrame = 0;
  let detachLayer: (() => void) | undefined;

  const close = (restoreFocus = false) => {
    detachLayer?.();
    detachLayer = undefined;
    setOpen(false);
    cancelAnimationFrame(restoreFrame);
    restoreFrame = 0;
    if (!restoreFocus) return;
    restoreFrame = requestAnimationFrame(() => {
      restoreFrame = 0;
      (
        (isVisibleElement(opener) ? opener : undefined) ??
        Array.from(
          options.root()?.querySelectorAll<HTMLButtonElement>(`[aria-controls="${id}"]`) ?? [],
        ).find(isVisibleElement)
      )?.focus({ preventScroll: true });
    });
  };
  onCleanup(() => {
    cancelAnimationFrame(restoreFrame);
    detachLayer?.();
  });

  onSettled(() => {
    const root = options.root();
    const query = matchMedia(`(max-width: ${options.breakpoint}px)`);
    let revealFrame = 0;
    const applyCompact = (isCompact: boolean) => {
      setCompact(isCompact);
      if (isCompact) return;
      close();
      cancelAnimationFrame(revealFrame);
      revealFrame = requestAnimationFrame(() =>
        options
          .panel()
          ?.querySelector<HTMLElement>('[aria-current="page"]')
          ?.scrollIntoView({ block: "nearest" }),
      );
    };
    const measure = () => {
      const width = root?.clientWidth ?? 0;
      applyCompact(width > 0 ? width <= options.breakpoint : query.matches);
    };
    const observer =
      root && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    if (root) observer?.observe(root);
    query.addEventListener("change", measure);
    measure();
    return () => {
      cancelAnimationFrame(revealFrame);
      observer?.disconnect();
      query.removeEventListener("change", measure);
    };
  });

  return {
    id,
    open: () => (options.active?.() ?? true) && compact() && open(),
    close,
    toggle(element: HTMLButtonElement) {
      opener = element;
      if (open() || !compact() || !(options.active?.() ?? true)) return close();
      setOpen(true);
      const [panel, root] = [options.panel(), options.root()];
      if (!panel || !root) return;
      const position = () => {
        const [bounds, anchor] = [root.getBoundingClientRect(), element.getBoundingClientRect()];
        const top = anchor.bottom - bounds.top + 4;
        panel.style.setProperty("--navigation-menu-top", `${top}px`);
        panel.style.setProperty(
          "--navigation-menu-left",
          `${Math.max(8, Math.min(anchor.left - bounds.left, bounds.width - panel.offsetWidth - 8))}px`,
        );
        panel.style.setProperty(
          "--navigation-menu-height",
          `${Math.max(44, Math.min(bounds.bottom, innerHeight) - bounds.top - top - 8)}px`,
        );
      };
      position();
      const ac = new AbortController();
      const revealFocus = () =>
        panel.contains(document.activeElement) &&
        document.activeElement?.scrollIntoView({ block: "nearest" });
      panel.addEventListener("focusin", revealFocus, { signal: ac.signal });
      window.addEventListener("resize", position, { signal: ac.signal });
      window.addEventListener("scroll", position, { capture: true, signal: ac.signal });
      const dispose = bindSurfaceLayer(panel, { opener: element, onDismiss: () => close() });
      revealFocus();
      detachLayer = () => {
        ac.abort();
        dispose();
      };
    },
  };
}

export const WorkspaceNavigationToggle = (props: {
  navigation: ReturnType<typeof createWorkspaceNavigation>;
  label: string;
  title: string;
}) => (
  <button
    type="button"
    class="workspace-navigation-trigger hidden min-h-[var(--control-height)] min-w-0 max-w-full items-center gap-1 rounded-xs border-0 bg-transparent py-1 text-left font-sans text-lg font-medium leading-[1.35] text-ink shadow-none hover:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-focus pointer-coarse:min-h-11 [&>span]:truncate [&>svg]:size-4 [&>svg]:flex-none"
    aria-label={t("common.navToggleAria", {
      title: props.title,
      label:
        resolvedLocale() === "en"
          ? `${props.label.charAt(0).toLowerCase()}${props.label.slice(1)}`
          : props.label,
    })}
    aria-controls={props.navigation.id}
    aria-expanded={props.navigation.open() ? "true" : "false"}
    onClick={(e) => props.navigation.toggle(e.currentTarget)}
    onKeyDown={(e) => {
      if (e.key === "ArrowDown" && !props.navigation.open()) {
        e.preventDefault();
        props.navigation.toggle(e.currentTarget);
      }
    }}
  >
    <span>{props.title}</span>
    <Icon name="chevron" />
  </button>
);
