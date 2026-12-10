import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { resolvedLocale, t } from "../i18n/client";
import { Icon } from "./icon";
import { bindSurfaceLayer } from "./popover";

function isVisibleElement(element: HTMLElement | undefined | null): element is HTMLElement {
  return Boolean(element && element.getClientRects().length > 0);
}

function positionNavigationPanel(
  panel: HTMLElement,
  root: HTMLElement,
  opener: HTMLButtonElement | undefined,
) {
  if (!opener) return;
  const bounds = root.getBoundingClientRect();
  const anchor = opener.getBoundingClientRect();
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
}

function followRestoredFocus(root: HTMLElement | undefined, restore: () => void): () => void {
  let frame = 0;
  let active = true;
  let observer: MutationObserver | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    if (!active) return;
    active = false;
    cancelAnimationFrame(frame);
    observer?.disconnect();
    if (timer !== undefined) clearTimeout(timer);
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", stop, true);
  };

  const scheduleRestore = () => {
    if (!active || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (active && document.activeElement === document.body) restore();
    });
  };

  frame = requestAnimationFrame(() => {
    frame = 0;
    if (!active) return;
    restore();
    // A page that loads late renders its own header, which replaces the focused opener.
    // Watch DOM mutations instead of polling to follow focus to the new opener until interaction.
    observer = new MutationObserver(scheduleRestore);
    observer.observe(root ?? document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "class", "style"],
    });
    timer = setTimeout(stop, 4000);
    document.addEventListener("pointerdown", stop, true);
    document.addEventListener("keydown", stop, true);
  });

  return stop;
}

/** The same sidebar stays mounted when it becomes a compact navigation popover. */
export function createWorkspaceNavigation(options: {
  root(): HTMLElement | undefined;
  panel(): HTMLElement | undefined;
  breakpoint: number;
  active?: (() => boolean) | undefined;
}) {
  const id = `workspace-navigation-${crypto.randomUUID()}`;
  const [compact, setCompact] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  let opener: HTMLButtonElement | undefined;
  let stopFocusFollow: (() => void) | undefined;

  onCleanup(() => stopFocusFollow?.());

  const close = (restoreFocus = false) => {
    setOpen(false);
    stopFocusFollow?.();
    stopFocusFollow = undefined;
    if (!restoreFocus) return;
    const restore = () => {
      const target = isVisibleElement(opener)
        ? opener
        : Array.from(
            options.root()?.querySelectorAll<HTMLButtonElement>(`[aria-controls="${id}"]`) ?? [],
          ).find(isVisibleElement);
      target?.focus({ preventScroll: true });
    };
    stopFocusFollow = followRestoredFocus(options.root(), restore);
  };

  createEffect(
    () => undefined,
    () => {
      const query = matchMedia(`(max-width: ${options.breakpoint}px)`);
      let revealFrame = 0;
      const measure = () => {
        const narrow = query.matches;
        setCompact(narrow);
        if (!narrow) {
          close();
          cancelAnimationFrame(revealFrame);
          revealFrame = requestAnimationFrame(() => {
            options
              .panel()
              ?.querySelector<HTMLElement>('[aria-current="page"]')
              ?.scrollIntoView({ block: "nearest" });
          });
        }
      };
      query.addEventListener("change", measure);
      measure();
      return () => {
        cancelAnimationFrame(revealFrame);
        query.removeEventListener("change", measure);
      };
    },
  );

  const layerState = createMemo(
    () => ({
      shown: compact() && open(),
      active: options.active?.() ?? true,
    }),
    {
      equals: (prev, next) => prev.shown === next.shown && prev.active === next.active,
    },
  );
  createEffect(layerState, ({ shown, active }) => {
    if (!active) {
      close();
      return;
    }
    if (!shown) return;
    const panel = options.panel();
    const root = options.root();
    if (!panel || !root || !opener) return;
    const position = () => positionNavigationPanel(panel, root, opener);
    position();
    const revealFocus = () => {
      if (panel.contains(document.activeElement))
        document.activeElement?.scrollIntoView({ block: "nearest" });
    };
    panel.addEventListener("focusin", revealFocus);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    const dispose = bindSurfaceLayer(panel, {
      opener,
      onDismiss: () => close(),
    });
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) revealFocus();
    });
    return () => {
      disposed = true;
      panel.removeEventListener("focusin", revealFocus);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      dispose();
    };
  });

  return {
    id,
    open,
    close,
    toggle(element: HTMLButtonElement) {
      opener = element;
      setOpen((value) => !value);
    },
  };
}

export function WorkspaceNavigationToggle(props: {
  navigation: ReturnType<typeof createWorkspaceNavigation>;
  label: string;
  title: string;
}) {
  return (
    <button
      type="button"
      class="workspace-navigation-trigger hidden min-h-[var(--control-height)] min-w-0 max-w-full items-center gap-1 rounded-xs border-0 bg-transparent py-1 text-left font-sans text-lg font-medium leading-[1.35] text-ink shadow-none hover:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-focus pointer-coarse:min-h-11 [&>span]:overflow-hidden [&>span]:text-ellipsis [&>span]:whitespace-nowrap [&>svg]:size-4 [&>svg]:flex-none"
      aria-label={t("common.navToggleAria", {
        title: props.title,
        label:
          resolvedLocale() === "en"
            ? `${props.label.charAt(0).toLowerCase()}${props.label.slice(1)}`
            : props.label,
      })}
      aria-controls={props.navigation.id}
      aria-expanded={props.navigation.open() ? "true" : "false"}
      onClick={(event) => props.navigation.toggle(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" && !props.navigation.open()) {
          event.preventDefault();
          props.navigation.toggle(event.currentTarget);
        }
      }}
    >
      <span>{props.title}</span>
      <Icon name="chevron" />
    </button>
  );
}
