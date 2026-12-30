import { createSignal, createUniqueId, onCleanup, onSettled } from "solid-js";
import { resolvedLocale, t } from "../i18n/client";
import { Icon } from "./icon";
import { bindSurfaceLayer } from "./popover";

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
  let detachLayer: (() => void) | undefined;

  const close = (restoreFocus = false) => {
    detachLayer?.();
    detachLayer = undefined;
    setOpen(false);
    if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
  };
  onCleanup(() => detachLayer?.());

  onSettled(() => {
    const query = matchMedia(`(max-width: ${options.breakpoint}px)`);
    const update = () => {
      const width = options.root()?.clientWidth ?? 0;
      const isCompact = width > 0 ? width <= options.breakpoint : query.matches;
      setCompact(isCompact);
      if (!isCompact) close();
    };
    query.addEventListener("change", update);
    const rootEl = options.root();
    const ro =
      rootEl && typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : undefined;
    if (rootEl && ro) ro.observe(rootEl);
    update();
    return () => {
      query.removeEventListener("change", update);
      ro?.disconnect();
    };
  });

  return {
    id,
    open: () => (options.active?.() ?? true) && compact() && open(),
    close,
    toggle(element: HTMLButtonElement) {
      opener = element;
      const panel = options.panel();
      if (open() || !compact() || !(options.active?.() ?? true) || !panel) return close();
      setOpen(true);
      detachLayer = bindSurfaceLayer(panel, { opener: element, onDismiss: () => close() });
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
    class="workspace-navigation-trigger hidden min-h-[var(--control-height)] min-w-0 max-w-full items-center gap-1 rounded-xs border-0 bg-transparent py-1 text-left font-sans text-lg font-medium leading-[var(--leading-label)] text-ink shadow-none hover:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-focus pointer-coarse:min-h-11 [&>span]:truncate [&>svg]:size-4 [&>svg]:flex-none"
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
  >
    <span>{props.title}</span>
    <Icon name="chevron" />
  </button>
);
