import {
  Checkbox as PrimitiveCheckbox,
  CheckboxGroup,
  CheckboxIndicator as PrimitiveCheckboxIndicator,
} from "@ui-sdk/solid/checkbox";
import type { ComponentProps } from "solid-js";
import { omit } from "solid-js";
import { Icon } from "../icon";
import { joinClass } from "./class-name";

export { CheckboxGroup };

export function Checkbox(props: ComponentProps<typeof PrimitiveCheckbox>) {
  const base =
    "kabiro-checkbox inline-grid size-[var(--control-icon-size,16px)] min-h-0! min-w-0! flex-none place-items-center rounded-[4px] border p-0 text-ink-inverse shadow-none transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 [&_svg]:size-3! [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:2.4] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]";
  return (
    <PrimitiveCheckbox
      {...omit(props, "class", "children")}
      class={(state) =>
        joinClass(
          state.checked
            ? `${base} border-river-deep! bg-river-deep!`
            : `${base} border-line-default bg-input hover:not-disabled:border-line-strong`,
          typeof props.class === "function"
            ? (props.class as (s: typeof state) => unknown)(state)
            : props.class,
        )
      }
    >
      {props.children ?? (
        <PrimitiveCheckboxIndicator class="inline-grid place-items-center">
          <Icon name="check" />
        </PrimitiveCheckboxIndicator>
      )}
    </PrimitiveCheckbox>
  );
}
