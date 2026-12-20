import { Show } from "solid-js";
import { ICONS, type IconName, type IconWeight } from "./icon-glyphs";

export type { IconName };

export function Icon(props: { readonly name: IconName; readonly weight?: IconWeight | undefined }) {
  const glyph = () => ICONS[props.name];
  return (
    <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <Show when={props.weight === "duotone" ? glyph()[1] : undefined}>
        {(fillPath) => <path d={fillPath()} opacity="0.2" />}
      </Show>
      <path d={glyph()[0]} />
    </svg>
  );
}

export const IconBox = (props: {
  readonly name: IconName;
  readonly weight?: IconWeight | undefined;
  readonly class?: string | undefined;
}) => (
  <span class={["inline-grid flex-none place-items-center", props.class]} aria-hidden="true">
    <Icon name={props.name} weight={props.weight} />
  </span>
);
