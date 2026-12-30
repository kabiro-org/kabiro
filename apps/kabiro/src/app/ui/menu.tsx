import { Button as PrimitiveButton } from "@ui-sdk/solid/button";
import {
  Menu,
  MenuContent as PrimitiveMenuContent,
  MenuItem as PrimitiveMenuItem,
  MenuSeparator as PrimitiveMenuSeparator,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import { type ComponentProps, For, omit, Show } from "solid-js";
import { FLOATING_MENU_ITEM_CLASS, FLOATING_SURFACE_CLASS, mergePartClass } from "./client";
import { Icon } from "./icon";

export { Menu, MenuItemIcon, MenuTrigger } from "@ui-sdk/solid/menu";

export const HEADER_SWITCHER_TRIGGER_CLASS =
  "group inline-flex h-7 min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 text-left font-sans text-sm font-medium leading-none text-ink transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus pointer-coarse:min-h-9";
export const HEADER_TRIGGER_CHEVRON_CLASS =
  "inline-grid size-3 flex-none place-items-center text-ink-faint transition-transform duration-150 ease-spring group-data-[open]:rotate-180 group-aria-expanded:rotate-180 group-data-[single=true]:opacity-45 [&_svg]:size-3";

export const MenuContent = (props: ComponentProps<typeof PrimitiveMenuContent>) => (
  <PrimitiveMenuContent
    sideOffset={props.sideOffset ?? 6}
    collisionPadding={props.collisionPadding ?? 8}
    {...omit(props, "class", "sideOffset", "collisionPadding")}
    class={mergePartClass(
      `glass-menu grid max-h-[var(--available-height,calc(100dvh-16px))] min-w-[11rem] max-w-[calc(100vw-16px)] gap-0.5 ${FLOATING_SURFACE_CLASS}`,
      props.class,
    )}
  />
);

export const MenuItem = (props: ComponentProps<typeof PrimitiveMenuItem>) => (
  <PrimitiveMenuItem
    {...omit(props, "class")}
    class={mergePartClass(
      `${FLOATING_MENU_ITEM_CLASS} px-2 font-medium focus-visible:bg-accent focus-visible:text-river-deep data-[danger=true]:text-danger data-[danger=true]:data-[highlighted]:bg-danger-surface data-[danger=true]:data-[highlighted]:text-danger data-[danger=true]:focus-visible:bg-danger-surface data-[danger=true]:focus-visible:text-danger pointer-coarse:min-h-11 [&_svg]:size-3.5 [&_svg]:flex-none`,
      props.class,
    )}
  />
);

export const MenuSeparator = (props: ComponentProps<typeof PrimitiveMenuSeparator>) => (
  <PrimitiveMenuSeparator
    {...omit(props, "class")}
    class={mergePartClass("mx-1 my-1 h-px border-0 bg-line-subtle", props.class)}
  />
);

export type SplitButtonOption = {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
  onSelect(): void;
};

const SPLIT_VARIANT = {
  primary: "primary-button rounded-pill",
  quiet: "quiet-button rounded-pill",
  danger: "danger-button rounded-pill",
} as const;
const SPLIT_SIZE = {
  xs: "min-h-6 px-2 py-0.5 text-xs [&_svg]:size-3.5 pointer-coarse:min-h-[var(--touch-target)]",
  sm: "min-h-7 px-2.5 py-1 text-xs [&_svg]:size-3.5 pointer-coarse:min-h-[var(--touch-target)]",
  md: "min-h-[var(--control-height)] px-3 py-1.5 text-sm [&_svg]:size-4 pointer-coarse:min-h-[var(--touch-target)]",
} as const;

export function SplitButton(props: {
  variant?: "primary" | "quiet" | "danger" | undefined;
  size?: "xs" | "sm" | "md" | undefined;
  label: string;
  shortcut?: string | undefined;
  disabled?: boolean | undefined;
  title?: string | undefined;
  describedBy?: string | undefined;
  menuLabel: string;
  options: readonly SplitButtonOption[];
  class?: string | undefined;
  onClick(): void;
}) {
  const variant = () => props.variant ?? "primary";
  const size = () => props.size ?? "xs";
  const baseClass = () => `${SPLIT_VARIANT[variant()]} ${SPLIT_SIZE[size()]}`;
  return (
    <div class={`inline-flex items-stretch ${props.class ?? ""}`}>
      <PrimitiveButton
        type="button"
        class={`${baseClass()} rounded-e-none border-e-0 pe-2 whitespace-nowrap`}
        data-primary={variant() === "primary" ? "true" : undefined}
        data-danger={variant() === "danger" ? "true" : undefined}
        disabled={Boolean(props.disabled)}
        title={props.title}
        aria-describedby={props.describedBy}
        onClick={() => props.onClick()}
      >
        <span>{props.label}</span>
        <Show when={props.shortcut}>
          {(key) => (
            <kbd class="rounded-[3px] border border-current/35 px-1 font-mono text-[10px] leading-none opacity-75">
              {key()}
            </kbd>
          )}
        </Show>
      </PrimitiveButton>
      <Menu>
        <MenuTrigger
          class={`${baseClass()} rounded-s-none border-s border-s-current/20 px-1.5 [&_svg]:size-3`}
          disabled={Boolean(props.disabled)}
          aria-label={props.menuLabel}
        >
          <Icon name="chevron" />
        </MenuTrigger>
        <MenuContent align="end" class="w-72 p-1">
          <For each={props.options} keyed={(o) => o.id}>
            {(opt) => (
              <MenuItem
                disabled={Boolean(opt().disabled)}
                title={opt().title}
                class="flex flex-col items-start gap-0.5 py-1.5"
                onSelect={() => {
                  if (!opt().disabled) opt().onSelect();
                }}
              >
                <span class="flex w-full items-center justify-between gap-2 text-xs font-medium text-ink">
                  <span>{opt().label}</span>
                  <Show when={opt().shortcut}>
                    {(key) => (
                      <kbd class="rounded-[3px] border border-line-subtle px-1 font-mono text-[10px] leading-none text-ink-faint">
                        {key()}
                      </kbd>
                    )}
                  </Show>
                </span>
                <Show when={opt().description}>
                  {(desc) => (
                    <span class="text-[11px] font-normal leading-snug text-ink-muted whitespace-normal">
                      {desc()}
                    </span>
                  )}
                </Show>
              </MenuItem>
            )}
          </For>
        </MenuContent>
      </Menu>
    </div>
  );
}
