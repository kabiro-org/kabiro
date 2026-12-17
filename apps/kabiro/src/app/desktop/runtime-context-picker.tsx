import { createMemo, createSignal, For, Show } from "solid-js";
import { Icon } from "../ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  MENU_ACTIVE_ITEM_CLASS,
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

import {
  resolvePickerSelection,
  type RuntimeContextStatusTone,
  type RuntimePickerItem,
  type RuntimePickerSection,
} from "./desktop-space-state";

export interface RuntimeContextPickerProps {
  ariaLabel: string;
  sections: readonly RuntimePickerSection[];
  selectedID: string;
  fallbackLabel?: string | undefined;
  singleOptionNote?: string | undefined;
  onSelect: (id: string) => void;
}

const itemRowTitle = (item: RuntimePickerItem): string =>
  item.badge
    ? `${item.badge} · ${item.label}`
    : item.portBadge
      ? `${item.label} (${item.portBadge})`
      : item.label;

function itemTriggerTitle(item: RuntimePickerItem): string {
  const base = item.triggerLabel ?? item.label;
  const badge = item.badge ?? item.triggerBadge;
  const withBadge = badge && !base.startsWith(badge) ? `${badge} · ${base}` : base;
  return item.triggerSubLabel
    ? `${withBadge} · ${item.triggerSubLabel}${item.portBadge ? ` (${item.portBadge})` : ""}`
    : withBadge;
}

const STATUS_DOT_CLASS: Record<RuntimeContextStatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
};

function StatusDot(props: { tone: RuntimeContextStatusTone | undefined; slot?: boolean }) {
  return (
    <Show when={props.tone || props.slot}>
      <span
        class={`inline-grid flex-none place-items-center${props.slot ? " size-4" : ""}`}
        aria-hidden="true"
      >
        <span
          class={`size-[7px] rounded-full ${props.tone ? STATUS_DOT_CLASS[props.tone] : "bg-ink-faint/45"}`}
        />
      </span>
    </Show>
  );
}

function ContextOptionRow(props: {
  item: RuntimePickerItem;
  selected: boolean;
  onChoose: (id: string) => void;
}) {
  return (
    <MenuItem
      class={`runtime-context-option ${MENU_ACTIVE_ITEM_CLASS}`}
      data-selected={props.selected ? "true" : undefined}
      title={itemRowTitle(props.item)}
      onSelect={() => props.onChoose(props.item.id)}
    >
      <StatusDot tone={props.item.statusTone} slot />
      <span class="runtime-context-option-copy grid min-w-0 flex-1 gap-0.5">
        <span class="runtime-context-option-row flex min-w-0 items-center gap-1.5">
          <Show when={props.item.badge}>
            {(badge) => (
              <span class="runtime-context-option-badge flex-none font-mono text-[10.5px] font-semibold leading-none text-river-deep">
                {badge()}
              </span>
            )}
          </Show>
          <span
            class={`runtime-context-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm ${props.selected ? "font-semibold" : "font-medium"}`}
          >
            {props.item.label}
          </span>
        </span>
        <Show when={props.item.detail}>
          {(detail) => (
            <span class="runtime-context-option-detail min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-[1.25] text-ink-faint">
              {detail()}
            </span>
          )}
        </Show>
      </span>
      <span class="ms-auto flex flex-none items-center gap-1.5">
        <Show when={props.item.portBadge}>
          {(port) => (
            <span class="flex-none font-mono text-[10.5px] font-normal tabular-nums text-ink-faint">
              {port()}
            </span>
          )}
        </Show>
        <Show when={props.selected}>
          <span
            class="runtime-context-option-check inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
            aria-hidden="true"
          >
            <Icon name="check" />
          </span>
        </Show>
      </span>
    </MenuItem>
  );
}

export function RuntimeContextPicker(props: RuntimeContextPickerProps) {
  const [open, setOpen] = createSignal(false);
  const resolved = createMemo(() =>
    resolvePickerSelection(props.sections, props.selectedID, Boolean(props.fallbackLabel)),
  );
  const active = () => resolved().item;
  const isSingle = () => resolved().choiceCount <= 1;
  const triggerTitle = () => {
    const item = active();
    return item ? itemTriggerTitle(item) : (props.fallbackLabel ?? props.ariaLabel);
  };
  const choose = (id: string) => {
    if (id && id !== props.selectedID) props.onSelect(id);
  };

  return (
    <div class="runtime-context-picker relative inline-flex max-w-[min(300px,100%)] min-w-0 flex-[0_1_auto] items-center max-[480px]:max-w-[min(220px,100%)]">
      <Menu
        open={open()}
        onOpenChange={(next) => {
          if (!next || props.sections.length > 0) setOpen(next);
        }}
      >
        <MenuTrigger
          class={`runtime-context-trigger ${HEADER_SWITCHER_TRIGGER_CLASS}`}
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
          <StatusDot tone={active()?.statusTone} />
          <Show when={active()?.triggerBadge}>
            {(badge) => (
              <span class="runtime-context-trigger-badge flex-none font-mono text-[11px] font-semibold leading-none text-river-deep max-[480px]:hidden">
                {badge()}
              </span>
            )}
          </Show>
          <span class="runtime-context-trigger-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {active()?.triggerLabel ?? active()?.label ?? props.fallbackLabel ?? ""}
          </span>
          <Show when={active()?.triggerSubLabel}>
            {(sub) => (
              <>
                <span class="flex-none text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <span class="max-w-[112px] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-xs font-normal text-ink-muted">
                  {sub()}
                </span>
              </>
            )}
          </Show>
          <span
            class={`runtime-context-trigger-chevron ${HEADER_TRIGGER_CHEVRON_CLASS}`}
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        </MenuTrigger>

        <MenuContent
          class="runtime-context-popover min-w-[260px] max-w-[min(340px,calc(100vw-16px))]"
          align="start"
          aria-label={props.ariaLabel}
        >
          <For each={props.sections} keyed={(section) => section.key}>
            {(section, index) => (
              <>
                <Show when={index() > 0}>
                  <MenuSeparator class="runtime-context-separator" />
                </Show>
                <MenuGroup class="runtime-context-group m-0 grid min-w-0 gap-0.5 border-0 p-0">
                  <MenuGroupLabel
                    class="runtime-context-group-label flex items-center gap-1.5"
                    title={section().detail}
                  >
                    <Show when={section().badge}>
                      {(badge) => (
                        <span class="font-mono text-[10px] font-semibold text-river-deep">
                          {badge()}
                        </span>
                      )}
                    </Show>
                    <span class="truncate">{section().label}</span>
                  </MenuGroupLabel>
                  <For each={section().items} keyed={(item) => item.id}>
                    {(item) => (
                      <ContextOptionRow
                        item={item()}
                        selected={item().id === props.selectedID}
                        onChoose={choose}
                      />
                    )}
                  </For>
                </MenuGroup>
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
        </MenuContent>
      </Menu>
    </div>
  );
}
