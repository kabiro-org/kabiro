import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";

import {
  countRuntimeContextChoices,
  type RuntimeContextGroup,
  type RuntimeContextOption,
  type RuntimeContextStatusTone,
  resolveSelectedRuntimeContext,
} from "./desktop-space-state";

export interface RuntimeContextPickerProps {
  ariaLabel: string;
  subMenuAriaLabel?: string | undefined;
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

const STATUS_DOT_CLASS: Record<RuntimeContextStatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
};

const ACTIVE_ITEM_CLASS =
  "data-[selected=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[selected=true]:text-river-deep data-[selected=true]:data-[highlighted]:bg-accent-strong";

function StatusDot(props: { tone: RuntimeContextStatusTone | undefined }) {
  return (
    <Show when={props.tone}>
      {(tone) => (
        <span
          class={`size-1.5 flex-none rounded-pill ${STATUS_DOT_CLASS[tone()]}`}
          aria-hidden="true"
        />
      )}
    </Show>
  );
}

function OptionCheckmark(props: { selected: boolean; offset?: boolean | undefined }) {
  return (
    <span
      class={`runtime-context-option-check ${props.offset ? "mt-0.5 " : ""}inline-grid h-4 w-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px] ${props.selected ? "opacity-100" : "opacity-0"}`}
      aria-hidden="true"
    >
      <Icon name="check" />
    </span>
  );
}

function OptionPortBadge(props: { badge: string | undefined }) {
  return (
    <Show when={props.badge}>
      {(port) => (
        <span class="ms-auto flex-none rounded-xs bg-metadata px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
          {port()}
        </span>
      )}
    </Show>
  );
}

function RuntimeContextOptionRow(props: {
  item: RuntimeContextOption;
  selectedOptionID: string | undefined;
  selectedID: string;
  subMenuAriaLabel: string | undefined;
  onChoose: (id: string) => void;
}) {
  const isOptionSelected = () => props.selectedOptionID === props.item.id;
  const singleChild = () =>
    props.item.children?.length === 1 ? props.item.children[0] : undefined;
  const itemTitle = () =>
    props.item.badge ? `${props.item.badge} · ${props.item.label}` : props.item.label;

  return (
    <Show
      when={(props.item.children?.length ?? 0) > 1}
      fallback={
        <MenuItem
          class={`runtime-context-option ${ACTIVE_ITEM_CLASS}`}
          data-selected={isOptionSelected() ? "true" : undefined}
          title={itemTitle()}
          onSelect={() => props.onChoose(singleChild()?.id ?? props.item.id)}
        >
          <OptionCheckmark selected={isOptionSelected()} offset />
          <span class="runtime-context-option-copy grid min-w-0 flex-1 gap-0.5">
            <span class="runtime-context-option-row flex min-w-0 items-center gap-1.5">
              <StatusDot tone={singleChild()?.statusTone ?? props.item.statusTone} />
              <Show when={props.item.badge}>
                {(badge) => (
                  <span class="runtime-context-option-badge flex-none rounded-xs bg-accent px-1 py-0.5 font-mono text-[10px] font-semibold leading-[1.25] tracking-[0.02em] text-river-deep">
                    {badge()}
                  </span>
                )}
              </Show>
              <span
                class={`runtime-context-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm ${isOptionSelected() ? "font-semibold" : "font-medium"}`}
              >
                {props.item.label}
              </span>
              <OptionPortBadge badge={singleChild()?.badge} />
            </span>
            <Show when={props.item.detail}>
              {(detail) => (
                <span class="runtime-context-option-detail min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-[1.25] text-ink-faint">
                  {detail()}
                </span>
              )}
            </Show>
          </span>
        </MenuItem>
      }
    >
      <MenuSub>
        <MenuSubTrigger
          class={`runtime-context-option ${ACTIVE_ITEM_CLASS}`}
          data-selected={isOptionSelected() ? "true" : undefined}
          title={itemTitle()}
        >
          <OptionCheckmark selected={isOptionSelected()} offset />
          <span class="runtime-context-option-copy grid min-w-0 flex-1 gap-0.5">
            <span class="runtime-context-option-row flex min-w-0 items-center gap-1.5">
              <Show when={props.item.badge}>
                {(badge) => (
                  <span class="runtime-context-option-badge flex-none rounded-xs bg-accent px-1 py-0.5 font-mono text-[10px] font-semibold leading-[1.25] tracking-[0.02em] text-river-deep">
                    {badge()}
                  </span>
                )}
              </Show>
              <span
                class={`runtime-context-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm ${isOptionSelected() ? "font-semibold" : "font-medium"}`}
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
          <span
            class="inline-grid size-3.5 flex-none -rotate-90 place-items-center text-ink-faint [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        </MenuSubTrigger>
        <MenuSubContent
          class="runtime-context-popover min-w-[208px] max-w-[min(300px,calc(100vw-16px))]"
          aria-label={props.subMenuAriaLabel ?? props.item.label}
        >
          <For each={props.item.children ?? []} keyed={(child) => child.id}>
            {(child) => {
              const isChildSelected = () => child().id === props.selectedID;
              return (
                <MenuItem
                  class={`runtime-context-option ${ACTIVE_ITEM_CLASS}`}
                  data-selected={isChildSelected() ? "true" : undefined}
                  title={child().badge ? `${child().label} (${child().badge})` : child().label}
                  onSelect={() => props.onChoose(child().id)}
                >
                  <OptionCheckmark selected={isChildSelected()} />
                  <StatusDot tone={child().statusTone} />
                  <span class="grid min-w-0 flex-1 gap-0.5">
                    <span
                      class={`min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm ${isChildSelected() ? "font-semibold" : "font-medium"}`}
                    >
                      {child().label}
                    </span>
                    <Show when={child().detail}>
                      {(detail) => (
                        <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-[1.25] text-ink-faint">
                          {detail()}
                        </span>
                      )}
                    </Show>
                  </span>
                  <OptionPortBadge badge={child().badge} />
                </MenuItem>
              );
            }}
          </For>
        </MenuSubContent>
      </MenuSub>
    </Show>
  );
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

  const selected = createMemo(() =>
    resolveSelectedRuntimeContext(props.options, props.selectedID, Boolean(props.fallbackLabel)),
  );

  const isSingle = () => countRuntimeContextChoices(props.options) <= 1;

  const activeSubOption = () => {
    const current = selected();
    if (!current?.child || (current.option.children?.length ?? 0) <= 1) return undefined;
    return current.child;
  };

  const activeStatusTone = () => selected()?.child?.statusTone ?? selected()?.option.statusTone;

  const triggerTitle = () => {
    const current = selected();
    if (!current) return props.fallbackLabel ?? props.ariaLabel;
    const baseText = current.option.triggerLabel ?? current.option.label;
    const withBadge =
      current.option.badge && !baseText.startsWith(current.option.badge)
        ? `${current.option.badge} · ${baseText}`
        : baseText;
    const sub = activeSubOption();
    if (!sub) return withBadge;
    return `${withBadge} · ${sub.label}${sub.badge ? ` (${sub.badge})` : ""}`;
  };

  const triggerPrimaryText = () => {
    const current = selected();
    if (!current) return props.fallbackLabel ?? "";
    if (activeSubOption()) return current.option.label;
    return current.option.triggerLabel ?? current.option.label;
  };

  const triggerBadge = () => {
    const current = selected();
    if (!current?.option.badge || current.option.group === "project") return undefined;
    return current.option.badge;
  };

  function choose(id: string) {
    if (id && id !== props.selectedID) props.onSelect(id);
  }

  return (
    <div class="runtime-context-picker order-2 relative inline-flex max-w-[min(300px,100%)] min-w-0 flex-[0_1_auto] items-center max-[480px]:max-w-[min(220px,100%)]">
      <Menu
        open={open()}
        onOpenChange={(next) => {
          if (next && props.options.length === 0) return;
          setOpen(next);
        }}
      >
        <MenuTrigger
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
          <StatusDot tone={activeStatusTone()} />
          <Show when={triggerBadge()}>
            {(badge) => (
              <span class="runtime-context-trigger-badge flex-none rounded-xs bg-accent px-1 py-0.5 font-mono text-[10px] font-semibold leading-[1.1] tracking-[0.02em] text-river-deep group-data-[open]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,transparent)] max-[480px]:hidden">
                {badge()}
              </span>
            )}
          </Show>
          <span class="runtime-context-trigger-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {triggerPrimaryText()}
          </span>
          <Show when={activeSubOption()}>
            {(sub) => (
              <>
                <span class="flex-none text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <span class="max-w-[112px] flex-none overflow-hidden text-ellipsis whitespace-nowrap font-semibold">
                  {sub().label}
                </span>
              </>
            )}
          </Show>
          <span
            class="runtime-context-trigger-chevron inline-grid size-3 flex-none place-items-center text-ink-muted transition-transform duration-150 ease-spring group-data-[open]:rotate-180 group-data-[open]:text-river-deep group-data-[single=true]:opacity-48 [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        </MenuTrigger>

        <MenuContent
          class="runtime-context-popover min-w-[248px] max-w-[min(340px,calc(100vw-16px))]"
          align="start"
          aria-label={props.ariaLabel}
        >
          <For each={sections()} keyed={(section) => section.key}>
            {(section, index) => (
              <>
                <Show when={index() > 0}>
                  <MenuSeparator class="runtime-context-separator" />
                </Show>
                <MenuGroup class="runtime-context-group m-0 grid min-w-0 gap-0.5 border-0 p-0">
                  <MenuGroupLabel class="runtime-context-group-label">
                    {section().label}
                  </MenuGroupLabel>
                  <For each={section().items} keyed={(item) => item.id}>
                    {(item) => (
                      <RuntimeContextOptionRow
                        item={item()}
                        selectedOptionID={selected()?.option.id}
                        selectedID={props.selectedID}
                        subMenuAriaLabel={props.subMenuAriaLabel}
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
