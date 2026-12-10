import {
  Select as PrimitiveSelect,
  SelectContent as PrimitiveSelectContent,
  SelectGroup as PrimitiveSelectGroup,
  SelectGroupLabel as PrimitiveSelectGroupLabel,
  SelectItem as PrimitiveSelectItem,
  SelectItemIndicator as PrimitiveSelectItemIndicator,
  SelectSeparator as PrimitiveSelectSeparator,
  SelectTrigger as PrimitiveSelectTrigger,
} from "@ui-sdk/solid/select";
import type { ComponentProps } from "solid-js";
import { For, omit, Show } from "solid-js";
import { joinClass, mergePartClass } from "./client";
import { Icon } from "./icon";

export const Select = PrimitiveSelect;
export const SelectTrigger = PrimitiveSelectTrigger;
export const SelectGroup = PrimitiveSelectGroup;
export const SelectItemIndicator = PrimitiveSelectItemIndicator;

export function SelectContent(props: ComponentProps<typeof PrimitiveSelectContent>) {
  return (
    <PrimitiveSelectContent
      sideOffset={props.sideOffset ?? 4}
      collisionPadding={props.collisionPadding ?? 8}
      {...omit(props, "class", "sideOffset", "collisionPadding")}
      class={mergePartClass(
        "glass-menu m-0 grid max-h-[var(--available-height,min(360px,calc(100dvh-24px)))] min-w-[var(--anchor-width,12rem)] max-w-[calc(100vw-16px)] gap-0.5 overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none",
        props.class,
      )}
    />
  );
}

export function SelectGroupLabel(props: ComponentProps<typeof PrimitiveSelectGroupLabel>) {
  return (
    <PrimitiveSelectGroupLabel
      {...omit(props, "class")}
      class={mergePartClass(
        "block w-full px-2 py-1 font-mono text-[10px] font-semibold leading-[1.2] tracking-[0.08em] text-ink-faint uppercase",
        props.class,
      )}
    />
  );
}

export function SelectSeparator(props: ComponentProps<typeof PrimitiveSelectSeparator>) {
  return (
    <PrimitiveSelectSeparator
      {...omit(props, "class")}
      class={mergePartClass("mx-1.5 my-1 h-px border-0 bg-line-subtle", props.class)}
    />
  );
}

export function SelectItem<T = string>(props: ComponentProps<typeof PrimitiveSelectItem<T>>) {
  return (
    <PrimitiveSelectItem
      {...omit(props, "class")}
      class={mergePartClass(
        "group flex min-h-[30px] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2.5 py-1.5 text-left font-sans text-sm font-medium leading-[1.25] text-ink shadow-none outline-none transition-[background-color,color] duration-150 ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep aria-selected:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] aria-selected:text-river-deep aria-selected:data-[highlighted]:bg-accent-strong data-[disabled]:cursor-default data-[disabled]:opacity-45 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-2.5 pointer-coarse:py-2",
        props.class,
      )}
    />
  );
}

export interface ChoiceSelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

/**
 * Liquid-Glass UI SDK Select matching Kabiro's `ui/controls.css` input/select geometry,
 * keyboard typeahead, ARIA combobox semantics, and native `<form>` FormData submission.
 */
export function ChoiceSelect(props: {
  options: readonly ChoiceSelectOption[];
  value: string;
  onChange?: ((value: string) => void) | undefined;
  name?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  required?: boolean | undefined;
  placeholder?: string | undefined;
  size?: "default" | "compact" | undefined;
  variant?: "default" | "ghost" | undefined;
  class?: string | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  "aria-describedby"?: string | undefined;
  "aria-invalid"?: "true" | "false" | undefined;
  title?: string | undefined;
  triggerDataAttributes?: Readonly<Record<`data-${string}`, string>> | undefined;
}) {
  const items = () =>
    props.options.map((option) => ({
      value: option.value,
      label: option.label,
      ...(option.disabled ? { disabled: true } : {}),
    }));
  const selectedLabel = () =>
    props.options.find((option) => option.value === props.value)?.label ?? props.placeholder ?? "";

  return (
    <PrimitiveSelect
      items={items()}
      value={props.value}
      disabled={Boolean(props.disabled)}
      required={Boolean(props.required)}
      {...(props.name !== undefined ? { name: props.name } : {})}
      {...(props.placeholder !== undefined ? { placeholder: props.placeholder } : {})}
      onValueChange={(next) => {
        if (next !== null && next !== props.value) props.onChange?.(next);
      }}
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
        {...(props["aria-describedby"] !== undefined
          ? { "aria-describedby": props["aria-describedby"] }
          : {})}
        {...(props["aria-invalid"] !== undefined ? { "aria-invalid": props["aria-invalid"] } : {})}
        {...(props.title !== undefined ? { title: props.title } : {})}
        {...(props.triggerDataAttributes ?? {})}
      >
        <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
          {selectedLabel()}
        </span>
        <span
          class="inline-grid size-3.5 flex-none place-items-center text-ink-muted transition-transform duration-150 ease-spring group-aria-expanded/select:rotate-180 [&_svg]:size-3.5 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.8] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
          aria-hidden="true"
        >
          <Icon name="chevron" />
        </span>
      </PrimitiveSelectTrigger>
      <SelectContent
        align="start"
        onClick={(event) => event.preventDefault()}
        {...(props["aria-label"] !== undefined ? { "aria-label": props["aria-label"] } : {})}
      >
        <For each={props.options} keyed={(option) => option.value}>
          {(option) => (
            <SelectItem
              value={option().value}
              label={option().label}
              disabled={Boolean(option().disabled)}
            >
              <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                {option().label}
              </span>
              <Show when={props.value === option().value}>
                <span
                  class="inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-3.5 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:2] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
                  aria-hidden="true"
                >
                  <Icon name="check" />
                </span>
              </Show>
            </SelectItem>
          )}
        </For>
      </SelectContent>
    </PrimitiveSelect>
  );
}
