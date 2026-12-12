import { Show } from "solid-js";

const HUES = [224, 162, 266, 344, 34, 196, 16, 286] as const;

function hueForSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  return HUES[(hash >>> 0) % HUES.length] ?? 224;
}

export function AgentOrb(props: {
  seed: string;
  size?: number | undefined;
  status?: "published" | "draft" | undefined;
  class?: string | undefined;
}) {
  const size = () => props.size ?? 24;
  const hue = () => hueForSeed(props.seed || "agent");
  const initial = () => (props.seed.replace(/^[^a-zA-Z0-9]+/, "")[0] ?? "A").toUpperCase();

  return (
    <span
      class={`relative inline-flex flex-none select-none items-center justify-center rounded-md font-mono font-semibold leading-none ${props.class ?? ""}`}
      style={{
        width: `${size()}px`,
        height: `${size()}px`,
        "font-size": `${Math.max(9, Math.round(size() * 0.46))}px`,
        background: `hsl(${hue()} 65% 52% / 0.16)`,
        color: `hsl(${hue()} 58% 42%)`,
        border: `1px solid hsl(${hue()} 60% 50% / 0.28)`,
      }}
      aria-hidden="true"
    >
      {initial()}
      <Show when={props.status}>
        {(st) => {
          const dot = `${Math.max(7, Math.round(size() * 0.26))}px`;
          return (
            <span
              class={`absolute -right-0.5 -bottom-0.5 rounded-full border-[1.5px] border-card ${
                st() === "published" ? "bg-[var(--color-success)]" : "bg-ink-faint"
              }`}
              style={{ width: dot, height: dot }}
            />
          );
        }}
      </Show>
    </span>
  );
}
