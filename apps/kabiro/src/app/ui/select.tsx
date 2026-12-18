import {
  Select as PrimitiveSelect,
  SelectContent as PrimitiveSelectContent,
  SelectItem as PrimitiveSelectItem,
  SelectTrigger as PrimitiveSelectTrigger,
} from "@ui-sdk/solid/select";
import { For, Show } from "solid-js";
import { FLOATING_MENU_ITEM_CLASS, FLOATING_SURFACE_CLASS, joinClass } from "./client";
import { Icon } from "./icon";

interface ChoiceSelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

const SELECT_CONTENT_CLASS = `glass-menu grid max-h-[var(--available-height,min(360px,calc(100dvh-24px)))] min-w-[var(--anchor-width,12rem)] max-w-[calc(100vw-16px)] gap-0.5 ${FLOATING_SURFACE_CLASS}`;
const SELECT_ITEM_CLASS = `${FLOATING_MENU_ITEM_CLASS} px-2.5 font-medium aria-selected:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] aria-selected:text-river-deep aria-selected:data-[highlighted]:bg-accent-strong pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-2.5 pointer-coarse:py-2`;

export function ChoiceSelect(props: {
  options: readonly ChoiceSelectOption[];
  value: string;
  onChange?: ((value: string) => void) | undefined;
  name?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  size?: "default" | "compact" | undefined;
  variant?: "default" | "ghost" | undefined;
  class?: string | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  title?: string | undefined;
}) {
  return (
    <PrimitiveSelect
      items={props.options.map((o) => ({
        value: o.value,
        label: o.label,
        ...(o.disabled ? { disabled: true } : {}),
      }))}
      value={props.value}
      disabled={Boolean(props.disabled)}
      {...(props.name !== undefined ? { name: props.name } : {})}
      onValueChange={(next) => next !== null && next !== props.value && props.onChange?.(next)}
    >
      <PrimitiveSelectTrigger
        class={joinClass(
          `kabiro-select-trigger group/select inline-flex min-w-0 max-w-full cursor-pointer items-center justify-between gap-2 font-sans font-normal leading-[var(--leading-label)] text-ink transition-[background-color,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-[invalid=true]:border-danger data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 ${
            props.variant === "ghost"
              ? "rounded-xs border border-transparent bg-transparent shadow-none hover:not-disabled:bg-chrome-hover"
              : "rounded-control border border-line-default bg-input shadow-[inset_0_1px_2px_rgb(0_0_0/5%)] hover:not-disabled:border-line-strong"
          } ${
            props.size === "compact"
              ? "h-6 min-h-6 px-1.5 py-0 text-xs pointer-coarse:min-h-9"
              : "min-h-[var(--control-height)] px-3 py-1.5 text-sm pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:text-lg"
          }`,
          props.class,
        )}
        {...(props.id !== undefined ? { id: props.id } : {})}
        {...(props["aria-label"] !== undefined ? { "aria-label": props["aria-label"] } : {})}
        {...(props["aria-labelledby"] !== undefined
          ? { "aria-labelledby": props["aria-labelledby"] }
          : {})}
        {...(props.title !== undefined ? { title: props.title } : {})}
      >
        <span class="min-w-0 flex-1 truncate">
          {props.options.find((o) => o.value === props.value)?.label ?? ""}
        </span>
        <span
          class="inline-grid size-3.5 flex-none place-items-center text-ink-muted transition-transform duration-150 ease-spring group-aria-expanded/select:rotate-180 [&_svg]:size-3.5"
          aria-hidden="true"
        >
          <Icon name="chevron" />
        </span>
      </PrimitiveSelectTrigger>
      <PrimitiveSelectContent
        sideOffset={4}
        collisionPadding={8}
        align="start"
        class={SELECT_CONTENT_CLASS}
        onClick={(e) => e.preventDefault()}
        {...(props["aria-label"] !== undefined ? { "aria-label": props["aria-label"] } : {})}
      >
        <For each={props.options} keyed={(o) => o.value}>
          {(option) => (
            <PrimitiveSelectItem
              value={option().value}
              label={option().label}
              disabled={Boolean(option().disabled)}
              class={SELECT_ITEM_CLASS}
            >
              <span class="min-w-0 flex-1 truncate">{option().label}</span>
              <Show when={props.value === option().value}>
                <span
                  class="inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-3.5"
                  aria-hidden="true"
                >
                  <Icon name="check" />
                </span>
              </Show>
            </PrimitiveSelectItem>
          )}
        </For>
      </PrimitiveSelectContent>
    </PrimitiveSelect>
  );
}
