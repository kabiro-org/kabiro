import { Show } from "solid-js";
import { type IconName, type IconWeight, iconPaths } from "./icon-glyphs";

export type { IconName };

export function Icon(props: { readonly name: IconName; readonly weight?: IconWeight | undefined }) {
  const paths = () => iconPaths(props.name);
  return (
    <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <Show when={props.weight === "duotone" ? paths()[1] : undefined}>
        {(fill) => <path d={fill()} opacity="0.2" />}
      </Show>
      <path d={paths()[0]} />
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
