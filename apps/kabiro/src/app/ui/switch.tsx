import {
  Switch as PrimitiveSwitch,
  SwitchThumb as PrimitiveSwitchThumb,
} from "@ui-sdk/solid/switch";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { joinClass } from "./client";

export function Switch(props: ComponentProps<typeof PrimitiveSwitch>) {
  const track =
    "kabiro-switch group/switch relative inline-flex h-5 w-9 min-h-0! min-w-0! flex-none cursor-pointer items-center rounded-pill border p-0.5 shadow-none transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45";
  return (
    <PrimitiveSwitch
      {...omit(props, "class", "children")}
      class={(state) =>
        joinClass(
          state.checked
            ? `${track} border-river-deep! bg-river-deep!`
            : `${track} border-line-default bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] hover:not-disabled:border-line-strong`,
          typeof props.class === "function"
            ? (props.class as (s: typeof state) => unknown)(state)
            : props.class,
        )
      }
    >
      {props.children ?? (
        <PrimitiveSwitchThumb class="pointer-events-none block size-3.5 rounded-pill bg-ink-inverse shadow-sm transition-transform duration-[var(--duration-fast)] ease-spring data-[checked]:translate-x-4 group-aria-checked/switch:translate-x-4" />
      )}
    </PrimitiveSwitch>
  );
}
