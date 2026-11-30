import { createEffect, createSignal, For, Show } from "solid-js";
import { t } from "./i18n/client";
import { Icon } from "./icon";
import { CopyButton } from "./ui/feedback";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "./workspace-tabs";

export const workspacePanelID = "workspace-view-panel";
export const workspaceTabElementID = (id: string) => `workspace-tab-${encodeURIComponent(id)}`;

export function WorkspaceTabbar(props: {
  tabs: readonly WorkspaceTab[];
  activeTabID: string | undefined;
  shareURL?: string | undefined;
  onActivate: (tab: WorkspaceTab) => void;
  onClose: (id: string) => void;
  onMinimize: () => void;
}) {
  const [overflow, setOverflow] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(false);
  let scroller: HTMLDivElement | undefined;
  let chooser: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;

  // A tab and its actions are separate elements, so reveal both ends of the pill.
  function revealTab(id: string) {
    const button = document.getElementById(workspaceTabElementID(id));
    const actions = button
      ?.closest(".workspace-tabs")
      ?.querySelector(`[data-tab-actions="${CSS.escape(id)}"]`);
    actions?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    button?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }

  function focusTab(id: string | undefined) {
    if (!id) return;
    const button = document.getElementById(workspaceTabElementID(id));
    button?.focus({ preventScroll: true });
    revealTab(id);
  }

  function activate(tab: WorkspaceTab) {
    props.onActivate(tab);
    setMenuOpen(false);
    queueMicrotask(() => focusTab(tab.id));
  }

  function close(tab: WorkspaceTab) {
    const index = props.tabs.findIndex((candidate) => candidate.id === tab.id);
    const nextID =
      props.activeTabID !== tab.id
        ? props.activeTabID
        : (props.tabs[index + 1]?.id ?? props.tabs[index - 1]?.id);
    props.onClose(tab.id);
    queueMicrotask(() => focusTab(nextID));
  }

  function navigate(event: KeyboardEvent, tab: WorkspaceTab) {
    const index = props.tabs.findIndex((candidate) => candidate.id === tab.id);
    let next: WorkspaceTab | undefined;
    switch (event.key) {
      case "ArrowLeft":
        next = props.tabs[(index - 1 + props.tabs.length) % props.tabs.length];
        break;
      case "ArrowRight":
        next = props.tabs[(index + 1) % props.tabs.length];
        break;
      case "Home":
        next = props.tabs[0];
        break;
      case "End":
        next = props.tabs.at(-1);
        break;
      case "Delete":
        event.preventDefault();
        close(tab);
        return;
      default:
        return;
    }
    event.preventDefault();
    if (next) activate(next);
  }

  createEffect(
    () => true,
    () => {
      if (!scroller) return;
      let shown = scroller.clientWidth > 0;
      const measure = () => {
        if (!scroller) return;
        setOverflow(scroller.scrollWidth > scroller.clientWidth + 1);
        // A minimized window cannot scroll, so reveal the active tab when it returns.
        const visible = scroller.clientWidth > 0;
        if (visible && !shown && props.activeTabID) revealTab(props.activeTabID);
        shown = visible;
      };
      const observer = new ResizeObserver(measure);
      observer.observe(scroller);
      const wheel = (event: WheelEvent) => {
        if (
          !scroller ||
          event.ctrlKey ||
          event.metaKey ||
          Math.abs(event.deltaX) >= Math.abs(event.deltaY)
        )
          return;
        const unit =
          event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? scroller.clientWidth
            : event.deltaMode === WheelEvent.DOM_DELTA_LINE
              ? Number.parseFloat(getComputedStyle(scroller).lineHeight) || 16
              : 1;
        const next = Math.max(
          0,
          Math.min(
            scroller.scrollWidth - scroller.clientWidth,
            scroller.scrollLeft + event.deltaY * unit,
          ),
        );
        if (next === scroller.scrollLeft) return;
        event.preventDefault();
        scroller.scrollLeft = next;
      };
      scroller.addEventListener("wheel", wheel, { passive: false });
      measure();
      return () => {
        observer.disconnect();
        scroller?.removeEventListener("wheel", wheel);
      };
    },
  );
  createEffect(
    () => [props.tabs, props.activeTabID] as const,
    () => {
      queueMicrotask(() => {
        if (scroller) setOverflow(scroller.scrollWidth > scroller.clientWidth + 1);
        if (props.activeTabID) revealTab(props.activeTabID);
      });
    },
  );
  createEffect(menuOpen, (open) => {
    if (!open) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const selected = menu?.querySelector<HTMLElement>('[aria-checked="true"]');
      (selected ?? menu?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus();
    });
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !menu?.contains(target) && !chooser?.contains(target)) setMenuOpen(false);
    };
    const dismissOnKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        chooser?.focus({ preventScroll: true });
      } else if (event.key === "Tab") {
        setMenuOpen(false);
        chooser?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", dismissOnKey);
    return () => {
      cancelled = true;
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", dismissOnKey);
    };
  });

  function navigateMenu(event: KeyboardEvent) {
    const buttons = Array.from(
      menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [],
    );
    const index = event.target instanceof HTMLButtonElement ? buttons.indexOf(event.target) : -1;
    const next =
      event.key === "ArrowDown"
        ? buttons[(index + 1) % buttons.length]
        : event.key === "ArrowUp"
          ? buttons[(index - 1 + buttons.length) % buttons.length]
          : event.key === "Home"
            ? buttons[0]
            : event.key === "End"
              ? buttons.at(-1)
              : undefined;
    if (next) {
      event.preventDefault();
      next.focus();
    }
  }

  return (
    <div class="workspace-tabbar relative flex h-[var(--workspace-tab-height)] flex-none border-b border-line-subtle bg-transparent">
      <div
        class="workspace-tabs flex min-h-[var(--workspace-tab-height)] min-w-0 flex-1 items-stretch gap-0 overflow-x-auto p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        ref={scroller}
      >
        {/* Tabs are the only children of the tablist. Their close and open actions follow it and
            are interleaved visually with CSS order, so assistive technology sees a valid tablist. */}
        <div
          class="workspace-tab-list contents"
          role="tablist"
          aria-label={t("common.tabbarOpenViewsAria")}
        >
          <For each={props.tabs}>
            {(tab) => {
              const active = () => props.activeTabID === tab.id;
              return (
                <div
                  class={`workspace-tab flex h-[var(--workspace-tab-height)] min-w-[calc(var(--workspace-tab-min-width)-var(--tab-actions-width))] max-w-[calc(var(--workspace-tab-max-width)-var(--tab-actions-width))] shrink-0 items-center text-ink-muted [--tab-actions-width:calc(var(--workspace-tab-close-size)*var(--tab-action-count,1)+var(--space-1))]${active() ? " active bg-accent text-ink shadow-[inset_0_calc(-1*var(--workspace-tab-active-line-size))_var(--color-river-deep)]" : ""}`}
                  role="presentation"
                  style={{
                    order: props.tabs.indexOf(tab) * 2,
                    "--tab-action-count": workspaceTabRuntimeURL(tab) ? 2 : 1,
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    id={workspaceTabElementID(tab.id)}
                    class="workspace-tab-label min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-none bg-transparent py-2 pr-1 pl-3 text-left text-sm font-medium text-inherit hover:bg-transparent"
                    title={tab.label}
                    aria-selected={active() ? "true" : "false"}
                    aria-controls={workspacePanelID}
                    tabindex={active() ? 0 : -1}
                    onClick={() => props.onActivate(tab)}
                    onKeyDown={(event) => navigate(event, tab)}
                  >
                    {tab.label}
                  </button>
                </div>
              );
            }}
          </For>
        </div>
        <For each={props.tabs}>
          {(tab) => {
            const active = () => props.activeTabID === tab.id;
            return (
              <div
                class={`workspace-tab-actions group/tabact flex h-[var(--workspace-tab-height)] shrink-0 items-center border-r border-line-subtle text-ink-muted${active() ? " active bg-accent text-ink shadow-[inset_0_calc(-1*var(--workspace-tab-active-line-size))_var(--color-river-deep)]" : ""}`}
                data-tab-actions={tab.id}
                style={{ order: props.tabs.indexOf(tab) * 2 + 1 }}
              >
                <Show when={workspaceTabRuntimeURL(tab)}>
                  {(url) => (
                    <a
                      class="workspace-tab-action workspace-tab-external grid aspect-square size-[var(--workspace-tab-close-size)] min-h-0 min-w-0 flex-none place-items-center rounded-full border border-transparent bg-transparent p-0 text-inherit opacity-[var(--workspace-tab-close-opacity)] hover:border-line-strong hover:bg-card-hover hover:opacity-100 focus-visible:opacity-100 group-[.active]/tabact:opacity-100 pointer-coarse:size-[var(--touch-target)] [&_svg]:size-[var(--window-control-icon-size)]"
                      aria-label={t("common.tabbarOpenInNewTabNamed", { label: tab.label })}
                      title={t("common.tabbarOpenInNewTab")}
                      href={url()}
                      target="_blank"
                      rel="noopener"
                      tabindex={active() ? 0 : -1}
                    >
                      <Icon name="external" />
                    </a>
                  )}
                </Show>
                <button
                  type="button"
                  class="workspace-tab-action workspace-tab-close mr-1 grid aspect-square size-[var(--workspace-tab-close-size)] min-h-0 min-w-0 flex-none place-items-center rounded-full border border-transparent bg-transparent p-0 text-inherit opacity-[var(--workspace-tab-close-opacity)] hover:border-line-danger hover:bg-danger-soft hover:text-danger hover:opacity-100 focus-visible:opacity-100 group-[.active]/tabact:opacity-100 pointer-coarse:size-[var(--touch-target)] [&_svg]:size-[var(--window-control-icon-size)]"
                  aria-label={t("common.closeNamed", { name: tab.label })}
                  title={t("common.closeNamed", { name: tab.label })}
                  tabindex={active() ? 0 : -1}
                  onClick={() => close(tab)}
                >
                  <Icon name="close" />
                </button>
              </div>
            );
          }}
        </For>
      </div>
      <div class="workspace-tabbar-actions flex h-[var(--workspace-tab-height)] flex-none items-center gap-1 pr-[var(--window-control-inset)] pl-1 [&>.copy-feedback-error]:glass-menu [&>.copy-feedback-error]:absolute [&>.copy-feedback-error]:top-full [&>.copy-feedback-error]:right-[var(--window-control-inset)] [&>.copy-feedback-error]:z-[var(--layer-menu)] [&>.copy-feedback-error]:max-w-[min(22rem,calc(100%-var(--space-4)))] [&>.copy-feedback-error]:rounded-control [&>.copy-feedback-error]:px-3 [&>.copy-feedback-error]:py-2">
        <Show when={props.shareURL}>
          {(url) => (
            <CopyButton
              value={url()}
              label={t("common.copyLink")}
              class="workspace-action"
              iconOnly
              errorMessage={t("common.copyLinkError")}
            />
          )}
        </Show>
        <Show when={overflow()}>
          <button
            type="button"
            class="bare-icon workspace-tab-chooser grid aspect-square size-[var(--window-control-size)] min-h-0 min-w-0 flex-none place-items-center rounded-full p-0 text-ink-muted hover:bg-chrome-hover pointer-coarse:size-[var(--touch-target)]"
            aria-label={t("common.tabbarChooseOpenTab")}
            title={t("common.tabbarChooseOpenTab")}
            aria-expanded={menuOpen() ? "true" : "false"}
            aria-haspopup="menu"
            ref={chooser}
            onClick={() => setMenuOpen(!menuOpen())}
          >
            <Icon name="chevron" />
          </button>
        </Show>
        <button
          type="button"
          class="bare-icon window-minimize-control grid aspect-square size-[var(--window-control-size)] min-h-0 min-w-0 flex-none place-items-center rounded-[var(--window-control-radius)] border border-transparent bg-transparent p-0 text-ink-muted shadow-none hover:translate-none hover:scale-100 hover:border-transparent hover:bg-chrome-hover hover:text-ink active:translate-none active:scale-100 pointer-coarse:size-[var(--touch-target)] [&_svg]:size-[var(--window-control-icon-size)]"
          aria-label={t("common.minimizeWorkspace")}
          title={t("common.minimizeWorkspace")}
          onClick={props.onMinimize}
        >
          <Icon name="minimize" />
        </button>
      </div>
      <Show when={menuOpen() && overflow()}>
        <div
          class="workspace-tab-menu glass-menu absolute top-[calc(100%+var(--space-1))] right-[var(--window-control-inset)] z-[var(--layer-menu)] grid max-h-[min(var(--menu-project-max-height),50vh)] w-[min(var(--menu-settings-width),calc(100%-var(--space-4)))] gap-1 overflow-auto [&>button]:flex [&>button]:items-center [&>button]:justify-between [&>button]:gap-2 [&>button]:rounded-menu-item [&>button]:p-2 [&>button]:text-left [&>button]:text-sm [&>button]:leading-[1.35] [&>button:hover]:bg-accent [&>button[aria-checked=true]]:bg-accent"
          role="menu"
          aria-label={t("common.tabbarOpenTabsAria")}
          ref={menu}
          onKeyDown={navigateMenu}
        >
          <For each={props.tabs}>
            {(tab) => (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={props.activeTabID === tab.id ? "true" : "false"}
                onClick={() => activate(tab)}
              >
                <span>{tab.label}</span>
                <Show when={props.activeTabID === tab.id}>
                  <span class="selection-dot" />
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
