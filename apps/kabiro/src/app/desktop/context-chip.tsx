import { Show } from "solid-js";
import type { ContextItem, ContextItemKind } from "#domain/conversation";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../ui/icon";

const CONTEXT_ICONS: Record<ContextItemKind, IconName> = {
  ticket: "ticket",
  draft: "pencil",
  epic: "epic",
  wiki: "knowledge",
  service: "ide",
  datastore: "database",
  topology: "system",
  release: "release",
  incident: "signal",
  file: "file",
};

export const contextItemKey = (item: Pick<ContextItem, "kind" | "id">) => `${item.kind}:${item.id}`;
export const contextItemIcon = (kind: ContextItemKind): IconName => CONTEXT_ICONS[kind] ?? "system";

export const ContextChip = (p: {
  item: ContextItem;
  passive?: boolean | undefined;
  inline?: boolean | undefined;
  floating?: boolean | undefined;
  onClear?: (() => void) | undefined;
}) => (
  <span
    data-context-chip={contextItemKey(p.item)}
    data-context-kind={p.item.kind}
    data-passive={p.passive ? "true" : undefined}
    class={[
      "inline-flex max-w-full items-center gap-1.5 rounded-pill border font-medium transition-colors duration-[var(--duration-fast)] ease-standard [&_svg]:shrink-0",
      p.floating
        ? p.passive
          ? "min-h-7 pointer-coarse:min-h-9 border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] py-0.5 pl-2.5 pr-1.5 text-xs text-ink-muted shadow-float [backdrop-filter:var(--backdrop-popover)] animate-[island-bloom-in_var(--duration-fast)_var(--ease-spring)] hover:bg-chrome-hover hover:text-ink [&_svg]:size-3.5 [&_svg]:text-ink-muted"
          : "min-h-7 pointer-coarse:min-h-9 border-line-accent/65 bg-chrome [background-image:var(--glass-sheen)] py-0.5 pl-2.5 pr-1.5 text-xs text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] animate-[island-bloom-in_var(--duration-fast)_var(--ease-spring)] hover:bg-chrome-hover [&_svg]:size-3.5 [&_svg]:text-river-deep"
        : p.inline
          ? "border-line-accent/55 bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)] px-2 py-0.5 text-[11px] text-ink [&_svg]:size-3 [&_svg]:text-river-deep"
          : p.passive
            ? "border-line-subtle bg-subpane py-0.5 pl-2.5 pr-1.5 text-xs text-ink-muted [&_svg]:size-3.5 [&_svg]:text-ink-muted"
            : "border-line-accent/55 bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)] py-0.5 pl-2.5 pr-1.5 text-xs text-ink [&_svg]:size-3.5 [&_svg]:text-river-deep",
    ]}
  >
    <Icon name={contextItemIcon(p.item.kind)} />
    <span class={p.inline ? "max-w-[140px] truncate" : "max-w-[200px] truncate"}>
      {p.item.label}
    </span>
    {!p.inline &&
      !p.floating &&
      p.item.subtitle &&
      p.item.subtitle.trim() !== p.item.label.trim() && (
        <span class="max-w-[120px] truncate font-mono text-[10.5px] text-ink-muted">
          · {p.item.subtitle}
        </span>
      )}
    <Show when={p.onClear}>
      <button
        type="button"
        class="inline-grid size-4 min-h-0 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:bg-chrome-hover hover:text-ink pointer-coarse:size-8 pointer-coarse:min-h-8 pointer-coarse:min-w-8 [&_svg]:size-2.5"
        aria-label={t("desktop.clearFocus")}
        data-tip={t("desktop.clearFocus")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => p.onClear?.()}
      >
        <Icon name="close" />
      </button>
    </Show>
  </span>
);
