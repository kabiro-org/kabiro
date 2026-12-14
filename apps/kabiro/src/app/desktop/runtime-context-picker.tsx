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
  items: readonly {
    id: string;
    label: string;
    title: string;
    badge?: string | undefined;
    detail?: string | undefined;
    portBadge?: string | undefined;
    statusTone?: RuntimeContextStatusTone | undefined;
    selected: boolean;
  }[];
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
  item: GroupedSection["items"][number];
  onChoose: (id: string) => void;
}) {
  return (
    <MenuItem
      class={`runtime-context-option ${MENU_ACTIVE_ITEM_CLASS}`}
      data-selected={props.item.selected ? "true" : undefined}
      title={props.item.title}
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
            class={`runtime-context-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm ${props.item.selected ? "font-semibold" : "font-medium"}`}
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
        <Show when={props.item.selected}>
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

function mapGroupSections(
  groupKey: RuntimeContextGroup,
  label: string,
  entries: readonly RuntimeContextOption[],
  selectedID: string,
  selectedOptionID: string | undefined,
): GroupedSection[] {
  const result: GroupedSection[] = [];
  let singles: GroupedSection["items"][number][] = [];
  let chunk = 0;
  const flushSingles = () => {
    if (!singles.length) return;
    result.push({ key: `${groupKey}:${chunk++}`, label, items: singles });
    singles = [];
  };
  for (const option of entries) {
    if ((option.children?.length ?? 0) > 1) {
      flushSingles();
      result.push({
        key: `env:${option.id}`,
        label: option.label,
        badge: option.badge,
        items: (option.children ?? []).map((child) => ({
          id: child.id,
          label: child.label,
          title: child.badge ? `${child.label} (${child.badge})` : child.label,
          detail: child.detail,
          portBadge: child.badge,
          statusTone: child.statusTone,
          selected: child.id === selectedID,
        })),
      });
    } else {
      const singleChild = option.children?.length === 1 ? option.children[0] : undefined;
      singles.push({
        id: singleChild?.id ?? option.id,
        label: option.label,
        title: option.badge ? `${option.badge} · ${option.label}` : option.label,
        badge: option.badge,
        detail: option.detail,
        portBadge: singleChild?.badge,
        statusTone: singleChild?.statusTone ?? option.statusTone,
        selected: selectedOptionID === option.id,
      });
    }
  }
  flushSingles();
  return result;
}

export function RuntimeContextPicker(props: RuntimeContextPickerProps) {
  const [open, setOpen] = createSignal(false);

  const selected = createMemo(() =>
    resolveSelectedRuntimeContext(props.options, props.selectedID, Boolean(props.fallbackLabel)),
  );
  const isSingle = () => countRuntimeContextChoices(props.options) <= 1;
  const activeSubOption = () => {
    const cur = selected();
    return cur?.child && (cur.option.children?.length ?? 0) > 1 ? cur.child : undefined;
  };
  const activeStatusTone = () => selected()?.child?.statusTone ?? selected()?.option.statusTone;

  // Flatten multi-app environments into first-class sections so Preview matches IDE & Chat pickers.
  const sections = createMemo<GroupedSection[]>(() => {
    const byGroup: Record<RuntimeContextGroup, RuntimeContextOption[]> = {
      project: [],
      ticket: [],
      other: [],
    };
    for (const option of props.options) byGroup[option.group ?? "other"].push(option);
    const groupLabels: Record<RuntimeContextGroup, string> = {
      project: props.projectGroupLabel ?? t("desktop.runtimeGroupProject"),
      ticket: props.ticketGroupLabel ?? t("desktop.runtimeGroupTickets"),
      other: props.otherGroupLabel ?? t("desktop.runtimeGroupOther"),
    };
    const selectedOptionID = selected()?.option.id;
    return (["project", "ticket", "other"] as const).flatMap((groupKey) =>
      byGroup[groupKey].length
        ? mapGroupSections(
            groupKey,
            groupLabels[groupKey],
            byGroup[groupKey],
            props.selectedID,
            selectedOptionID,
          )
        : [],
    );
  });

  const triggerTitle = () => {
    const cur = selected();
    if (!cur) return props.fallbackLabel ?? props.ariaLabel;
    const baseText = cur.option.triggerLabel ?? cur.option.label;
    const withBadge =
      cur.option.badge && !baseText.startsWith(cur.option.badge)
        ? `${cur.option.badge} · ${baseText}`
        : baseText;
    const sub = activeSubOption();
    return sub ? `${withBadge} · ${sub.label}${sub.badge ? ` (${sub.badge})` : ""}` : withBadge;
  };
  const triggerPrimaryText = () => {
    const cur = selected();
    if (!cur) return props.fallbackLabel ?? "";
    return activeSubOption() ? cur.option.label : (cur.option.triggerLabel ?? cur.option.label);
  };
  const triggerBadge = () => {
    const cur = selected();
    return cur?.option.badge && cur.option.group !== "project" ? cur.option.badge : undefined;
  };
  const choose = (id: string) => {
    if (id && id !== props.selectedID) props.onSelect(id);
  };

  return (
    <div class="runtime-context-picker relative inline-flex max-w-[min(300px,100%)] min-w-0 flex-[0_1_auto] items-center max-[480px]:max-w-[min(220px,100%)]">
      <Menu
        open={open()}
        onOpenChange={(next) => {
          if (!next || props.options.length > 0) setOpen(next);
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
                  <For each={section().items} keyed={(item) => item.id}>
                    {(item) => <ContextOptionRow item={item()} onChoose={choose} />}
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
