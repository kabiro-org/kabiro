import { Show } from "solid-js";
import { ICONS, type IconName, type IconWeight } from "./icon-glyphs";

export type { IconName };

export interface IconProps {
  /** Semantic Kabiro icon key backed by Phosphor Icons v2.1.1 (256×256 grid). */
  readonly name: IconName;
  /**
   * Visual weight:
   * - `"regular"` (default): crisp single-path outline for standard chrome & controls.
   * - `"duotone"`: adds a 20% opacity inner fill layer for active dock, pill, and tab states.
   */
  readonly weight?: IconWeight | undefined;
}

export function Icon(props: IconProps) {
  const glyph = () => ICONS[props.name];
  const duotone = () => props.weight === "duotone";
  const duotoneFill = () => (duotone() ? glyph()[1] : undefined);
  const outlinePath = () => {
    const current = glyph();
    return duotone() ? (current[2] ?? current[0]) : current[0];
  };

  return (
    <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <Show when={duotoneFill()}>{(fillPath) => <path d={fillPath()} opacity="0.2" />}</Show>
      <path d={outlinePath()} />
    </svg>
  );
}
