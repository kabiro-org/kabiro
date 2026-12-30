import {
  Select as PrimitiveSelect,
  SelectContent as PrimitiveSelectContent,
  SelectItem as PrimitiveSelectItem,
  SelectTrigger as PrimitiveSelectTrigger,
} from "@ui-sdk/solid/select";
import { createMemo, createSignal, For, Show } from "solid-js";
import { FLOATING_MENU_ITEM_CLASS, FLOATING_SURFACE_CLASS, joinClass } from "./client";
import { IconBox } from "./icon";

export const ChoiceSelect = (p: {
  options: readonly {
    readonly value: string;
    readonly label: string;
    readonly disabled?: boolean | undefined;
  }[];
  value: string;
  onChange?: ((value: string) => void) | undefined;
  name?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  size?: "default" | "compact" | undefined;
  variant?: "default" | "ghost" | undefined;
  searchable?: boolean | undefined;
  searchPlaceholder?: string | undefined;
  class?: string | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  title?: string | undefined;
}) => {
  const [query, setQuery] = createSignal("");
  const showSearch = createMemo(() => p.searchable ?? p.options.length > 8);
  const filteredOptions = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q || !showSearch()) return p.options;
    return p.options.filter(
      (o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q),
    );
  });
  return (
    <PrimitiveSelect
      items={p.options.map((o) => ({
        value: o.value,
        label: o.label,
        ...(o.disabled ? { disabled: true } : {}),
      }))}
      value={p.value}
      disabled={Boolean(p.disabled)}
      {...(p.name !== undefined ? { name: p.name } : {})}
      onOpenChange={(open) => {
        if (!open && query()) setQuery("");
      }}
      onValueChange={(next) => next !== null && next !== p.value && p.onChange?.(next)}
    >
      <PrimitiveSelectTrigger
        class={joinClass(
          `kabiro-select-trigger group/select inline-flex min-w-0 max-w-full cursor-pointer items-center justify-between gap-2 font-sans font-normal leading-[var(--leading-label)] text-ink transition-[background-color,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-[invalid=true]:border-danger data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 ${
            p.variant === "ghost"
              ? "rounded-xs border border-transparent bg-transparent shadow-none hover:not-disabled:bg-chrome-hover"
              : "rounded-control border border-line-default bg-input shadow-[inset_0_1px_2px_rgb(0_0_0/5%)] hover:not-disabled:border-line-strong"
          } ${
            p.size === "compact"
              ? "h-6 min-h-6 px-1.5 py-0 text-xs pointer-coarse:min-h-9"
              : "min-h-[var(--control-height)] px-3 py-1.5 text-sm pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:text-lg"
          }`,
          p.class,
        )}
        {...(p.id !== undefined ? { id: p.id } : {})}
        {...(p["aria-label"] !== undefined ? { "aria-label": p["aria-label"] } : {})}
        {...(p["aria-labelledby"] !== undefined ? { "aria-labelledby": p["aria-labelledby"] } : {})}
        {...(p.title !== undefined ? { title: p.title } : {})}
      >
        <span class="min-w-0 flex-1 truncate">
          {p.options.find((o) => o.value === p.value)?.label ?? ""}
        </span>
        <IconBox
          name="chevron"
          class="size-3.5 text-ink-muted transition-transform duration-[var(--duration-fast)] ease-spring group-aria-expanded/select:rotate-180 [&_svg]:size-3.5"
        />
      </PrimitiveSelectTrigger>
      <PrimitiveSelectContent
        sideOffset={4}
        collisionPadding={8}
        align="start"
        class={`glass-menu grid max-h-[var(--available-height,min(360px,calc(100dvh-24px)))] min-w-[var(--anchor-width,12rem)] max-w-[calc(100vw-16px)] gap-0.5 ${FLOATING_SURFACE_CLASS}`}
        onClick={(e) => e.preventDefault()}
        {...(p["aria-label"] !== undefined ? { "aria-label": p["aria-label"] } : {})}
      >
        <Show when={showSearch()}>
          <div class="sticky top-0 z-10 -mx-1.5 -mt-1.5 mb-1 border-b border-line-subtle bg-popover/95 px-2 py-1.5 backdrop-blur-md">
            <div class="relative flex items-center">
              <IconBox
                name="search"
                class="pointer-events-none absolute left-2 size-3.5 text-ink-muted [&_svg]:size-3.5"
              />
              <input
                type="search"
                value={query()}
                placeholder={p.searchPlaceholder ?? "Filter…"}
                aria-label={p.searchPlaceholder ?? "Filter options"}
                class="h-7 min-h-7! w-full rounded-xs border border-line-subtle bg-input pl-7 pr-2 text-xs text-ink outline-none focus:border-line-accent"
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
              />
            </div>
          </div>
        </Show>
        <For
          each={filteredOptions()}
          keyed={(o) => o.value}
          fallback={<p class="m-0 px-2.5 py-2 text-xs text-ink-muted">No matching options</p>}
        >
          {(o) => (
            <PrimitiveSelectItem
              value={o().value}
              label={o().label}
              disabled={Boolean(o().disabled)}
              class={`${FLOATING_MENU_ITEM_CLASS} px-2.5 font-medium aria-selected:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] aria-selected:text-river-deep aria-selected:data-[highlighted]:bg-accent-strong pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-2.5 pointer-coarse:py-2`}
            >
              <span class="min-w-0 flex-1 truncate">{o().label}</span>
              {p.value === o().value && (
                <IconBox name="check" class="size-3.5 text-river-deep [&_svg]:size-3.5" />
              )}
            </PrimitiveSelectItem>
          )}
        </For>
      </PrimitiveSelectContent>
    </PrimitiveSelect>
  );
};
