import { Dialog as KobalteDialog } from "@kobalte/core/dialog";
import { DropdownMenu as KobalteDropdownMenu } from "@kobalte/core/dropdown-menu";
import { Popover as KobaltePopover } from "@kobalte/core/popover";
import { Tabs as KobalteTabs } from "@kobalte/core/tabs";
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";

/** Joins truthy class names without adding a runtime dependency. */
export function cn(...values: ReadonlyArray<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

const BADGE_TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "border-line-subtle bg-panel/70 text-ink-muted",
  accent: "border-line-accent bg-accent text-river-deep",
  success: "border-success/25 bg-success-soft text-success",
  warning: "border-warning/30 bg-warning-soft text-warning",
  danger: "border-line-danger bg-danger-soft text-danger",
};

/** Unified Liquid Glass pill badge replacing scattered ad-hoc pill styles. */
export function Badge(props: {
  tone?: BadgeTone | undefined;
  dot?: boolean | undefined;
  mono?: boolean | undefined;
  class?: string | undefined;
  title?: string | undefined;
  children: JSX.Element;
}) {
  const tone = () => props.tone ?? "neutral";
  return (
    <span
      title={props.title}
      class={cn(
        "inline-flex flex-none items-center gap-1.5 whitespace-nowrap rounded-pill border px-2 py-0.5 text-xs font-medium leading-[1.3]",
        props.mono && "font-mono",
        BADGE_TONE_CLASSES[tone()],
        props.class,
      )}
    >
      <Show when={props.dot}>
        <span
          aria-hidden="true"
          class={cn(
            "size-1.5 flex-none rounded-full",
            tone() === "accent" && "bg-river-deep",
            tone() === "success" && "bg-success",
            tone() === "warning" && "bg-warning",
            tone() === "danger" && "bg-danger",
            tone() === "neutral" && "bg-ink-faint",
          )}
        />
      </Show>
      {props.children}
    </span>
  );
}

/** Unified circular/compact icon button with coarse-pointer touch target support. */
export function IconButton(props: {
  label: string;
  title?: string | undefined;
  tip?: string | undefined;
  tipKbd?: string | undefined;
  size?: "sm" | "md" | undefined;
  glass?: boolean | undefined;
  active?: boolean | undefined;
  disabled?: boolean | undefined;
  class?: string | undefined;
  onClick?: JSX.EventHandlerUnion<HTMLButtonElement, MouseEvent> | undefined;
  children: JSX.Element;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.title}
      data-tip={props.tip}
      data-tip-kbd={props.tipKbd}
      data-active={props.active ? "true" : undefined}
      data-glass-interactive={props.glass ? "lift" : undefined}
      disabled={props.disabled}
      onClick={props.onClick}
      class={cn(
        "inline-grid flex-none place-items-center rounded-full border p-0 transition-[background-color,border-color,color] duration-150 ease-standard [&_svg]:size-3.5",
        props.size === "sm"
          ? "size-7 min-h-0 min-w-0 pointer-coarse:size-11"
          : "size-9 min-h-0 min-w-0 pointer-coarse:size-11",
        props.glass
          ? "glass-chrome text-ink hover:border-glass-border-strong hover:bg-chrome-hover"
          : "border-transparent bg-transparent text-ink-muted shadow-none hover:bg-code hover:text-ink",
        props.active && "border-line-accent bg-accent-strong text-river-deep",
        props.class,
      )}
    >
      {props.children}
    </button>
  );
}

/** Unified calm empty state for panels, lists, and cards. */
export function EmptyState(props: {
  title?: string | undefined;
  description: string;
  action?: JSX.Element | undefined;
  class?: string | undefined;
}) {
  return (
    <div
      class={cn(
        "grid place-items-center content-center gap-2.5 px-4 py-6 text-center text-sm text-ink-muted",
        props.class,
      )}
    >
      <Show when={props.title}>
        <strong class="font-medium text-ink">{props.title}</strong>
      </Show>
      <p class="m-0 max-w-[34ch] leading-[1.6]">{props.description}</p>
      <Show when={props.action}>
        <div class="mt-1">{props.action}</div>
      </Show>
    </div>
  );
}

/** Owned Liquid Glass Popover backed by Kobalte 2 headless positioning & ARIA. */
export function GlassPopover(props: {
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  trigger: JSX.Element;
  contentClass?: string | undefined;
  label?: string | undefined;
  children: JSX.Element;
}) {
  return (
    <KobaltePopover
      gutter={8}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.onOpenChange ? { onOpenChange: props.onOpenChange } : {})}
    >
      <KobaltePopover.Trigger as="span" class="inline-flex">
        {props.trigger}
      </KobaltePopover.Trigger>
      <KobaltePopover.Portal>
        <KobaltePopover.Content
          aria-label={props.label}
          data-glass-interactive="sheen"
          class={cn(
            "glass-popover z-[calc(var(--layer-modal)+20)] grid max-h-[calc(100dvh-72px)] max-w-[calc(100vw-24px)] gap-2 overflow-y-auto focus:outline-none",
            props.contentClass,
          )}
        >
          {props.children}
        </KobaltePopover.Content>
      </KobaltePopover.Portal>
    </KobaltePopover>
  );
}

/** Owned Liquid Glass Dropdown Menu backed by Kobalte 2 keyboard navigation & collision clamping. */
export function GlassDropdownMenu(props: {
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  trigger: JSX.Element;
  contentClass?: string | undefined;
  children: JSX.Element;
}) {
  return (
    <KobalteDropdownMenu
      gutter={6}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.onOpenChange ? { onOpenChange: props.onOpenChange } : {})}
    >
      <KobalteDropdownMenu.Trigger as="span" class="inline-flex">
        {props.trigger}
      </KobalteDropdownMenu.Trigger>
      <KobalteDropdownMenu.Portal>
        <KobalteDropdownMenu.Content
          data-glass-interactive="sheen"
          class={cn(
            "glass-menu z-[calc(var(--layer-modal)+20)] grid min-w-48 max-w-[min(280px,calc(100vw-16px))] gap-0.5 overflow-y-auto focus:outline-none",
            props.contentClass,
          )}
        >
          {props.children}
        </KobalteDropdownMenu.Content>
      </KobalteDropdownMenu.Portal>
    </KobalteDropdownMenu>
  );
}

export function GlassMenuItem(props: {
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  class?: string | undefined;
  onSelect?: (() => void) | undefined;
  children: JSX.Element;
}) {
  return (
    <KobalteDropdownMenu.Item
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.onSelect ? { onSelect: props.onSelect } : {})}
      class={cn(
        "flex w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-sm font-medium text-ink outline-none transition-[background-color,color] duration-150 ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45",
        props.danger &&
          "text-danger data-[highlighted]:bg-danger-surface data-[highlighted]:text-danger",
        props.class,
      )}
    >
      {props.children}
    </KobalteDropdownMenu.Item>
  );
}

export function GlassMenuSeparator(props: { class?: string | undefined }) {
  return (
    <KobalteDropdownMenu.Separator
      class={cn("mx-1 my-1 h-px border-0 bg-line-subtle", props.class)}
    />
  );
}

/** Owned Liquid Glass Modal Dialog backed by Kobalte 2 focus trap & ARIA. */
export function GlassDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string | undefined;
  wide?: boolean | undefined;
  closeDisabled?: boolean | undefined;
  footer?: JSX.Element | undefined;
  children: JSX.Element;
}) {
  return (
    <KobalteDialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next && props.closeDisabled) return;
        props.onOpenChange(next);
      }}
    >
      <KobalteDialog.Portal>
        <KobalteDialog.Overlay class="fixed inset-0 z-[var(--layer-modal)] bg-[var(--material-backdrop)] [backdrop-filter:var(--backdrop-backdrop)] animate-[veil-in_var(--duration-fast)_var(--ease-enter)]" />
        <div class="fixed inset-0 z-[calc(var(--layer-modal)+1)] grid place-items-center p-3">
          <KobalteDialog.Content
            class={cn(
              "glass-dialog flex max-h-[min(86dvh,48rem)] flex-col overflow-hidden animate-[dialog-in_var(--duration-fast)_var(--ease-enter)] focus:outline-none",
              props.wide
                ? "w-[min(48rem,calc(100vw-var(--space-6)))]"
                : "w-[min(34rem,calc(100vw-var(--space-6)))]",
            )}
          >
            <header class="flex flex-none items-start justify-between gap-4 border-b border-line-subtle px-5 pb-4 pt-5 max-sm:px-4">
              <div class="grid min-w-0 gap-1">
                <KobalteDialog.Title class="m-0 font-sans text-lg font-semibold leading-[1.35] tracking-[-0.015em] text-ink [overflow-wrap:anywhere]">
                  {props.title}
                </KobalteDialog.Title>
                <Show when={props.subtitle}>
                  <KobalteDialog.Description class="m-0 text-xs leading-[1.6] text-ink-muted">
                    {props.subtitle}
                  </KobalteDialog.Description>
                </Show>
              </div>
              <KobalteDialog.CloseButton
                disabled={props.closeDisabled}
                aria-label={t("common.closeNamed", { name: props.title })}
                class="inline-grid size-7 flex-none place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-150 hover:bg-code hover:text-ink pointer-coarse:size-11"
              >
                <Icon name="close" />
              </KobalteDialog.CloseButton>
            </header>
            <div class="grid min-h-0 flex-1 gap-4 overflow-y-auto overscroll-contain p-5 text-sm leading-[1.6] max-sm:px-4">
              {props.children}
            </div>
            <Show when={props.footer}>
              <footer class="flex flex-none flex-wrap items-center justify-end gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-5 py-4 max-sm:px-4">
                {props.footer}
              </footer>
            </Show>
          </KobalteDialog.Content>
        </div>
      </KobalteDialog.Portal>
    </KobalteDialog>
  );
}

/** Owned Liquid Glass Segmented Tabs backed by Kobalte 2 with sliding indicator. */
export function GlassSegmentedTabs<T extends string>(props: {
  label: string;
  options: ReadonlyArray<{ readonly id: T; readonly label: string; readonly hint?: string }>;
  value: T;
  disabled?: boolean | undefined;
  class?: string | undefined;
  onChange: (value: T) => void;
}) {
  return (
    <KobalteTabs
      value={props.value}
      onChange={(next) => props.onChange(next as T)}
      class={cn("inline-flex max-w-full min-w-0", props.class)}
    >
      <KobalteTabs.List
        aria-label={props.label}
        class="relative inline-flex max-w-full min-w-0 flex-wrap items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
      >
        <KobalteTabs.Indicator class="pointer-events-none absolute top-1 bottom-1 left-0 rounded-pill bg-segment-active shadow-segment-active transition-[transform,width] duration-200 ease-glass-spring" />
        <For each={props.options} keyed={(item) => item.id}>
          {(item) => (
            <KobalteTabs.Trigger
              value={item().id}
              {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
              {...(item().hint !== undefined ? { title: item().hint } : {})}
              class="relative z-10 inline-flex min-h-7 cursor-pointer items-center justify-center whitespace-nowrap rounded-pill border-0 bg-transparent px-3 text-xs font-medium text-ink-muted shadow-none transition-colors duration-150 hover:text-ink data-[selected]:font-semibold data-[selected]:text-ink pointer-coarse:min-h-9"
            >
              {item().label}
            </KobalteTabs.Trigger>
          )}
        </For>
      </KobalteTabs.List>
    </KobalteTabs>
  );
}
