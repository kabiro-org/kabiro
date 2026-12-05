import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectItemIndicator,
  SelectSeparator,
  SelectTrigger,
} from "../ui/select";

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
  const [open, setOpen] = createSignal(false);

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

  return (
    <div class="runtime-context-picker order-2 relative inline-flex max-w-[min(280px,100%)] min-w-0 flex-[0_1_auto] items-center max-[480px]:max-w-[min(210px,100%)]">
      <Select
        value={props.selectedID || null}
        open={open()}
        onOpenChange={(next) => {
          if (next && props.options.length === 0) return;
          setOpen(next);
        }}
        onValueChange={(next) => {
          if (next && next !== props.selectedID) props.onSelect(next);
        }}
      >
        <SelectTrigger
          class="runtime-context-trigger group inline-flex h-7 min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] pr-2 pl-2.5 text-left font-sans text-xs font-medium leading-none text-ink shadow-card [backdrop-filter:var(--backdrop-chrome)] transition-[background-color,border-color,color,box-shadow] duration-150 ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-card-hover data-[open]:border-line-accent data-[open]:bg-accent data-[open]:text-river-deep data-[open]:shadow-selection-ring pointer-coarse:h-auto pointer-coarse:min-h-9 pointer-coarse:py-1 pointer-coarse:pr-2.5 pointer-coarse:pl-3"
          draggable={false}
          aria-label={props.ariaLabel}
          data-selected={props.selectedID}
          data-single={isSingle() ? "true" : undefined}
          title={triggerTitle()}
          onDragStart={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <Show when={triggerBadge()}>
            {(badge) => (
              <span class="runtime-context-trigger-badge flex-none rounded-xs bg-accent px-1 py-0.5 font-mono text-[10px] font-semibold leading-[1.1] tracking-[0.02em] text-river-deep group-data-[open]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,transparent)] max-[480px]:hidden">
                {badge()}
              </span>
            )}
          </Show>
          <span class="runtime-context-trigger-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {triggerDisplayText()}
          </span>
          <span
            class="runtime-context-trigger-chevron inline-grid size-3 flex-none place-items-center text-ink-muted transition-transform duration-150 ease-spring group-data-[open]:rotate-180 group-data-[open]:text-river-deep group-data-[single=true]:opacity-48 [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        </SelectTrigger>

        <SelectContent
          class="runtime-context-popover min-w-[248px] max-w-[min(340px,calc(100vw-16px))]"
          align="start"
          aria-label={props.ariaLabel}
        >
          <For each={sections()} keyed={(section) => section.key}>
            {(section, index) => (
              <>
                <Show when={index() > 0}>
                  <SelectSeparator class="runtime-context-separator" />
                </Show>
                <SelectGroup class="runtime-context-group m-0 grid min-w-0 gap-0.5 border-0 p-0">
                  <SelectGroupLabel class="runtime-context-group-label">
                    {section().label}
                  </SelectGroupLabel>
                  <For each={section().items} keyed={(item) => item.id}>
                    {(item) => (
                      <SelectItem
                        value={item().id}
                        label={item().label}
                        class="runtime-context-option"
                        title={item().badge ? `${item().badge} · ${item().label}` : item().label}
                      >
                        <SelectItemIndicator
                          keepMounted
                          class="runtime-context-option-check mt-0.5 inline-grid h-4 w-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px] opacity-0 data-[selected]:opacity-100"
                        >
                          <Icon name="check" />
                        </SelectItemIndicator>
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
                      </SelectItem>
                    )}
                  </For>
                </SelectGroup>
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
        </SelectContent>
      </Select>
    </div>
  );
}
