import { Portal } from "@solidjs/web";
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";

export type RuntimeContextGroup = "project" | "ticket" | "other";

export interface RuntimeContextOption {
  id: string;
  label: string;
  triggerLabel?: string | undefined;
  badge?: string | undefined;
  detail?: string | undefined;
  group: RuntimeContextGroup;
}

export interface RuntimeContextPickerProps {
  ariaLabel: string;
  options: readonly RuntimeContextOption[];
  selectedID: string;
  fallbackLabel?: string | undefined;
  projectGroupLabel?: string | undefined;
  ticketGroupLabel?: string | undefined;
  otherGroupLabel?: string | undefined;
  singleOptionNote?: string | undefined;
  onSelect: (id: string) => void;
}

interface GroupedSection {
  key: RuntimeContextGroup;
  label: string;
  items: RuntimeContextOption[];
}

export function RuntimeContextPicker(props: RuntimeContextPickerProps) {
  const menuID = `runtime-context-${createUniqueId()}`;
  const [open, setOpen] = createSignal(false);
  const [position, setPosition] = createSignal<{
    left: number;
    top: number;
    placement: "bottom" | "top";
  }>({ left: 0, top: 0, placement: "bottom" });

  let triggerRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;
  let pendingFocus: "selected" | "first" | "last" = "selected";

  const sections = createMemo<GroupedSection[]>(() => {
    const project: RuntimeContextOption[] = [];
    const ticket: RuntimeContextOption[] = [];
    const other: RuntimeContextOption[] = [];
    for (const option of props.options) {
      if (option.group === "project") project.push(option);
      else if (option.group === "ticket") ticket.push(option);
      else other.push(option);
    }
    const grouped: GroupedSection[] = [];
    if (project.length > 0) {
      grouped.push({
        key: "project",
        label: props.projectGroupLabel ?? t("desktop.runtimeGroupProject"),
        items: project,
      });
    }
    if (ticket.length > 0) {
      grouped.push({
        key: "ticket",
        label: props.ticketGroupLabel ?? t("desktop.runtimeGroupTickets"),
        items: ticket,
      });
    }
    if (other.length > 0) {
      grouped.push({
        key: "other",
        label: props.otherGroupLabel ?? t("desktop.runtimeGroupOther"),
        items: other,
      });
    }
    return grouped;
  });

  const selectedOption = createMemo(() => {
    const exact = props.options.find((option) => option.id === props.selectedID);
    if (exact) return exact;
    return props.fallbackLabel ? undefined : props.options[0];
  });

  const isSingle = () => props.options.length <= 1;

  const triggerTitle = () => {
    const current = selectedOption();
    if (!current) return props.fallbackLabel ?? props.ariaLabel;
    const text = current.triggerLabel ?? current.label;
    return current.badge && !text.startsWith(current.badge) ? `${current.badge} · ${text}` : text;
  };

  const triggerDisplayText = () => {
    const current = selectedOption();
    if (!current) return props.fallbackLabel ?? "";
    return current.triggerLabel ?? current.label;
  };

  const triggerBadge = () => {
    const current = selectedOption();
    if (!current?.badge || current.group === "project") return undefined;
    return current.badge;
  };

  function updatePosition() {
    if (!triggerRef) return;
    const anchor = triggerRef.getBoundingClientRect();
    const pad = 8;
    const gap = 6;
    const width = popoverRef?.offsetWidth ?? 260;
    const height = popoverRef?.offsetHeight ?? 200;

    let left = Math.max(pad, Math.min(anchor.left, window.innerWidth - width - pad));
    let top = anchor.bottom + gap;
    let placement: "bottom" | "top" = "bottom";

    if (top + height > window.innerHeight - pad && anchor.top - gap - height >= pad) {
      top = anchor.top - gap - height;
      placement = "top";
    } else if (top + height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - height - pad);
    }

    if (Number.isNaN(left)) left = pad;
    if (Number.isNaN(top)) top = pad;
    setPosition({ left, top, placement });
  }

  function close(restoreFocus: boolean) {
    if (!open()) return;
    setOpen(false);
    if (restoreFocus) {
      queueMicrotask(() => triggerRef?.focus({ preventScroll: true }));
    }
  }

  function openMenu(focusTarget: "selected" | "first" | "last" = "selected") {
    if (props.options.length === 0) return;
    pendingFocus = focusTarget;
    setOpen(true);
  }

  function toggleMenu() {
    if (open()) close(true);
    else openMenu("selected");
  }

  function chooseOption(id: string) {
    close(true);
    if (id !== props.selectedID) {
      props.onSelect(id);
    }
  }

  function onTriggerKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openMenu("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenu("last");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleMenu();
    } else if (event.key === "Escape" && open()) {
      event.preventDefault();
      close(true);
    }
  }

  createEffect(open, (isOpen) => {
    if (!isOpen) return;
    updatePosition();
    queueMicrotask(() => {
      updatePosition();
      if (!popoverRef) return;
      const items = [
        ...popoverRef.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)'),
      ];
      if (items.length === 0) return;
      if (pendingFocus === "first") {
        items[0]?.focus({ preventScroll: true });
      } else if (pendingFocus === "last") {
        items[items.length - 1]?.focus({ preventScroll: true });
      } else {
        const selectedEl = items.find((item) => item.getAttribute("aria-selected") === "true");
        (selectedEl ?? items[0])?.focus({ preventScroll: true });
      }
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (event.key === "Tab") {
        close(false);
        return;
      }
      if (!popoverRef) return;
      const items = [
        ...popoverRef.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)'),
      ];
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
        items[next]?.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const prev =
          currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
        items[prev]?.focus({ preventScroll: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus({ preventScroll: true });
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus({ preventScroll: true });
      }
    };

    const onResizeOrScroll = () => updatePosition();
    const onBlur = () => close(false);

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    window.addEventListener("blur", onBlur);

    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      window.removeEventListener("blur", onBlur);
    };
  });

  return (
    <div class="runtime-context-picker order-2 relative inline-flex max-w-[min(280px,100%)] min-w-0 flex-[0_1_auto] items-center max-[480px]:max-w-[min(210px,100%)]">
      <button
        ref={triggerRef}
        type="button"
        class="runtime-context-trigger group inline-flex h-7 min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] pr-2 pl-2.5 text-left font-sans text-xs font-medium leading-none text-ink shadow-card [backdrop-filter:var(--backdrop-chrome)] transition-[background-color,border-color,color,box-shadow] duration-150 ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-card-hover data-[open=true]:border-line-accent data-[open=true]:bg-accent data-[open=true]:text-river-deep data-[open=true]:shadow-selection-ring pointer-coarse:h-auto pointer-coarse:min-h-9 pointer-coarse:py-1 pointer-coarse:pr-2.5 pointer-coarse:pl-3"
        draggable={false}
        aria-label={props.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={open() ? menuID : undefined}
        data-open={open() ? "true" : "false"}
        data-selected={props.selectedID}
        data-single={isSingle() ? "true" : undefined}
        title={triggerTitle()}
        onDragStart={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={toggleMenu}
        onKeyDown={onTriggerKeyDown}
      >
        <Show when={triggerBadge()}>
          {(badge) => (
            <span class="runtime-context-trigger-badge flex-none rounded-xs bg-accent px-1 py-0.5 font-mono text-[10px] font-semibold leading-[1.1] tracking-[0.02em] text-river-deep group-data-[open=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,transparent)] max-[480px]:hidden">
              {badge()}
            </span>
          )}
        </Show>
        <span class="runtime-context-trigger-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
          {triggerDisplayText()}
        </span>
        <span
          class="runtime-context-trigger-chevron inline-grid size-3 flex-none place-items-center text-ink-muted transition-transform duration-150 ease-spring group-data-[open=true]:rotate-180 group-data-[open=true]:text-river-deep group-data-[single=true]:opacity-48 [&_svg]:size-3"
          aria-hidden="true"
        >
          <Icon name="chevron" />
        </span>
      </button>

      <Show when={open()}>
        <Portal>
          <div
            class="runtime-context-backdrop fixed inset-0 z-[calc(var(--layer-modal)+18)] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              close(true);
            }}
          />
          <div
            ref={popoverRef}
            id={menuID}
            class="runtime-context-popover glass-menu fixed z-[calc(var(--layer-modal)+20)] grid max-h-[min(360px,calc(100dvh-24px))] min-w-[248px] max-w-[min(340px,calc(100vw-16px))] origin-top-left gap-0.5 overflow-y-auto data-[placement=top]:origin-bottom-left"
            role="listbox"
            aria-label={props.ariaLabel}
            data-placement={position().placement}
            style={{
              left: `${position().left}px`,
              top: `${position().top}px`,
            }}
          >
            <For each={sections()} keyed={(section) => section.key}>
              {(section, index) => (
                <>
                  <Show when={index() > 0}>
                    <hr class="runtime-context-separator mx-1.5 my-1 h-px border-0 bg-line-subtle" />
                  </Show>
                  <fieldset class="runtime-context-group m-0 grid min-w-0 gap-0.5 border-0 p-0">
                    <legend class="runtime-context-group-label block w-full px-2 py-1 font-mono text-[10px] font-semibold leading-[1.2] tracking-[0.08em] text-ink-faint uppercase">
                      {section().label}
                    </legend>
                    <For each={section().items} keyed={(item) => item.id}>
                      {(item) => {
                        const isSelected = () => item().id === props.selectedID;
                        return (
                          <button
                            type="button"
                            role="option"
                            class="runtime-context-option group flex min-h-[34px] w-full cursor-pointer items-start gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[1.25] text-ink shadow-none transition-[background-color,color] duration-150 ease-standard hover:bg-accent hover:text-river-deep focus-visible:bg-accent focus-visible:text-river-deep focus-visible:outline-none aria-selected:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] aria-selected:text-river-deep aria-selected:hover:bg-accent-strong aria-selected:focus-visible:bg-accent-strong pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-2.5 pointer-coarse:py-2"
                            aria-selected={isSelected() ? "true" : "false"}
                            title={
                              item().badge ? `${item().badge} · ${item().label}` : item().label
                            }
                            onClick={() => chooseOption(item().id)}
                          >
                            <span
                              class="runtime-context-option-check mt-0.5 inline-grid h-4 w-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                              aria-hidden="true"
                            >
                              <Show when={isSelected()}>
                                <Icon name="check" />
                              </Show>
                            </span>
                            <span class="runtime-context-option-copy grid min-w-0 flex-1 gap-0.5">
                              <span class="runtime-context-option-row flex min-w-0 items-center gap-1.5">
                                <Show when={item().badge}>
                                  {(badge) => (
                                    <span class="runtime-context-option-badge flex-none rounded-xs bg-accent px-1 py-0.5 font-mono text-[10px] font-semibold leading-[1.25] tracking-[0.02em] text-river-deep">
                                      {badge()}
                                    </span>
                                  )}
                                </Show>
                                <span class="runtime-context-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium group-aria-selected:font-semibold">
                                  {item().label}
                                </span>
                              </span>
                              <Show when={item().detail}>
                                {(detail) => (
                                  <span class="runtime-context-option-detail min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-[1.25] text-ink-faint">
                                    {detail()}
                                  </span>
                                )}
                              </Show>
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </fieldset>
                </>
              )}
            </For>
            <Show when={isSingle() && props.singleOptionNote}>
              {(note) => (
                <p class="runtime-context-empty-note m-0 mt-0.5 border-t border-line-subtle px-2 py-1 text-xs leading-[1.35] text-ink-faint">
                  {note()}
                </p>
              )}
            </Show>
          </div>
        </Portal>
      </Show>
    </div>
  );
}
