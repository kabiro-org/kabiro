import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../i18n/client";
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
  countRuntimeContextChoices,
  type RuntimeContextGroup,
  type RuntimeContextOption,
  type RuntimeContextStatusTone,
  resolveSelectedRuntimeContext,
} from "./desktop-space-state";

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
  key: string;
  label: string;
  badge?: string | undefined;
  kind: "options" | "env-children";
  items?: readonly RuntimeContextOption[] | undefined;
  parent?: RuntimeContextOption | undefined;
}

const STATUS_DOT_CLASS: Record<RuntimeContextStatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
};

function StatusDot(props: { tone: RuntimeContextStatusTone | undefined; slot?: boolean }) {
  return (
    <Show
      when={props.tone}
      fallback={
        <Show when={props.slot}>
          <span class="inline-grid size-4 flex-none place-items-center" aria-hidden="true">
            <span class="size-[7px] rounded-full bg-ink-faint/45" />
          </span>
        </Show>
      }
    >
      {(tone) => (
        <span
          class={
            props.slot
              ? "inline-grid size-4 flex-none place-items-center"
              : "inline-grid flex-none place-items-center"
          }
          aria-hidden="true"
        >
          <span class={`size-[7px] rounded-full ${STATUS_DOT_CLASS[tone()]}`} />
        </span>
      )}
    </Show>
  );
}

function OptionCheckmark(props: { selected: boolean }) {
  return (
    <Show when={props.selected}>
      <span
        class="runtime-context-option-check inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
        aria-hidden="true"
      >
        <Icon name="check" />
      </span>
    </Show>
  );
}

function OptionPortBadge(props: { badge: string | undefined }) {
  return (
    <Show when={props.badge}>
      {(port) => (
        <span class="flex-none font-mono text-[10.5px] font-normal tabular-nums text-ink-faint">
          {port()}
        </span>
      )}
    </Show>
  );
}

function SingleOptionRow(props: {
  item: RuntimeContextOption;
  selected: boolean;
  onChoose: (id: string) => void;
}) {
  const singleChild = () =>
    props.item.children?.length === 1 ? props.item.children[0] : undefined;
  const statusTone = () => singleChild()?.statusTone ?? props.item.statusTone;
  const portBadge = () => singleChild()?.badge;
  const itemTitle = () =>
    props.item.badge ? `${props.item.badge} · ${props.item.label}` : props.item.label;

  return (
    <MenuItem
      class={`runtime-context-option ${MENU_ACTIVE_ITEM_CLASS}`}
      data-selected={props.selected ? "true" : undefined}
      title={itemTitle()}
      onSelect={() => props.onChoose(singleChild()?.id ?? props.item.id)}
    >
      <StatusDot tone={statusTone()} slot />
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
        <OptionPortBadge badge={portBadge()} />
        <OptionCheckmark selected={props.selected} />
      </span>
    </MenuItem>
  );
}

export function RuntimeContextPicker(props: RuntimeContextPickerProps) {
  const [open, setOpen] = createSignal(false);

  // Flatten multi-app environments into first-class sections so Preview matches
  // IDE & Chat pickers without cascading hover flyouts.
  const sections = createMemo<GroupedSection[]>(() => {
    const byGroup: Record<RuntimeContextGroup, RuntimeContextOption[]> = {
      project: [],
      ticket: [],
      other: [],
    };
    for (const option of props.options) {
      byGroup[option.group ?? "other"].push(option);
    }

    const groupLabels: Record<RuntimeContextGroup, string> = {
      project: props.projectGroupLabel ?? t("desktop.runtimeGroupProject"),
      ticket: props.ticketGroupLabel ?? t("desktop.runtimeGroupTickets"),
      other: props.otherGroupLabel ?? t("desktop.runtimeGroupOther"),
    };

    const result: GroupedSection[] = [];
    for (const groupKey of ["project", "ticket", "other"] as const) {
      const entries = byGroup[groupKey];
      if (entries.length === 0) continue;
      const singles: RuntimeContextOption[] = [];
      const flushSingles = (suffix: number) => {
        if (singles.length === 0) return;
        result.push({
          key: `${groupKey}:${suffix}`,
          label: groupLabels[groupKey],
          kind: "options",
          items: [...singles],
        });
        singles.length = 0;
      };
      let chunk = 0;
      for (const option of entries) {
        if ((option.children?.length ?? 0) > 1) {
          flushSingles(chunk++);
          result.push({
            key: `env:${option.id}`,
            label: option.label,
            badge: option.badge,
            kind: "env-children",
            parent: option,
          });
        } else {
          singles.push(option);
        }
      }
      flushSingles(chunk);
    }
    return result;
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
    <div class="runtime-context-picker relative inline-flex max-w-[min(300px,100%)] min-w-0 flex-[0_1_auto] items-center max-[480px]:max-w-[min(220px,100%)]">
      <Menu
        open={open()}
        onOpenChange={(next) => {
          if (next && props.options.length === 0) return;
          setOpen(next);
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
          <StatusDot tone={activeStatusTone()} />
          <Show when={triggerBadge()}>
            {(badge) => (
              <span class="runtime-context-trigger-badge flex-none font-mono text-[11px] font-semibold leading-none text-river-deep max-[480px]:hidden">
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
                <span class="max-w-[112px] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-xs font-normal text-ink-muted">
                  {sub().label}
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
          <For each={sections()} keyed={(section) => section.key}>
            {(section, index) => (
              <>
                <Show when={index() > 0}>
                  <MenuSeparator class="runtime-context-separator" />
                </Show>
                <MenuGroup class="runtime-context-group m-0 grid min-w-0 gap-0.5 border-0 p-0">
                  <MenuGroupLabel class="runtime-context-group-label flex items-center gap-1.5">
                    <Show when={section().badge}>
                      {(badge) => (
                        <span class="font-mono text-[10px] font-semibold text-river-deep">
                          {badge()}
                        </span>
                      )}
                    </Show>
                    <span class="truncate">{section().label}</span>
                  </MenuGroupLabel>
                  <Show
                    when={section().kind === "env-children" ? section().parent : undefined}
                    fallback={
                      <For each={section().items ?? []} keyed={(item) => item.id}>
                        {(item) => (
                          <SingleOptionRow
                            item={item()}
                            selected={selected()?.option.id === item().id}
                            onChoose={choose}
                          />
                        )}
                      </For>
                    }
                  >
                    {(parent) => (
                      <For each={parent().children ?? []} keyed={(child) => child.id}>
                        {(child) => {
                          const isChildSelected = () => child().id === props.selectedID;
                          return (
                            <MenuItem
                              class={`runtime-context-option ${MENU_ACTIVE_ITEM_CLASS}`}
                              data-selected={isChildSelected() ? "true" : undefined}
                              title={
                                child().badge
                                  ? `${child().label} (${child().badge})`
                                  : child().label
                              }
                              onSelect={() => choose(child().id)}
                            >
                              <StatusDot tone={child().statusTone} slot />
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
                              <span class="ms-auto flex flex-none items-center gap-1.5">
                                <OptionPortBadge badge={child().badge} />
                                <OptionCheckmark selected={isChildSelected()} />
                              </span>
                            </MenuItem>
                          );
                        }}
                      </For>
                    )}
                  </Show>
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
