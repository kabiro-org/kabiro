import { createMemo, createUniqueId, For, Show } from "solid-js";

export type OrbPalette = {
  base: string;
  deep: string;
  swirlA: string;
  swirlB: string;
  rgb: string;
  glow: string;
  rim: string;
  shadow: string;
};

type OrbShape =
  | {
      kind: "ellipse";
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      rot?: number;
      fill: "sa" | "sb";
      opacity?: number;
    }
  | { kind: "path"; d: string; fill: "sa" | "sb"; opacity?: number };

const ORB_PATTERNS: readonly (readonly OrbShape[])[] = [
  [
    { kind: "ellipse", cx: 13.5, cy: 25.5, rx: 18, ry: 10, rot: -26, fill: "sa" },
    { kind: "ellipse", cx: 27.5, cy: 14, rx: 15, ry: 8.5, rot: 24, fill: "sb" },
    { kind: "ellipse", cx: 25, cy: 29.5, rx: 12.5, ry: 6.5, rot: -18, fill: "sa", opacity: 0.76 },
  ],
  [
    { kind: "ellipse", cx: 17, cy: 22, rx: 13.5, ry: 13.5, fill: "sa" },
    { kind: "ellipse", cx: 29, cy: 13, rx: 13, ry: 11, rot: 35, fill: "sb" },
    { kind: "ellipse", cx: 27.5, cy: 28, rx: 8, ry: 8, fill: "sa", opacity: 0.82 },
  ],
  [
    {
      kind: "path",
      d: "M4 25 C11 10, 29 10, 36 25 C28 34, 12 34, 4 25 Z",
      fill: "sa",
      opacity: 0.86,
    },
    { kind: "ellipse", cx: 21, cy: 12.5, rx: 16, ry: 7.5, rot: -12, fill: "sb" },
    { kind: "ellipse", cx: 13, cy: 27.5, rx: 6.5, ry: 6.5, fill: "sa", opacity: 0.8 },
  ],
  [
    { kind: "ellipse", cx: 11, cy: 16, rx: 14, ry: 16, rot: -22, fill: "sa", opacity: 0.84 },
    { kind: "ellipse", cx: 29.5, cy: 25, rx: 15, ry: 13, rot: 18, fill: "sb" },
    { kind: "ellipse", cx: 24, cy: 12, rx: 11, ry: 5.5, rot: 32, fill: "sa", opacity: 0.74 },
  ],
];

// 15 mineral palettes (coprime with 4 patterns) harmonized with Kabiro's Liquid Glass surfaces.
const ORB_PALETTES: readonly OrbPalette[] = (
  [
    ["#4a827d", "#1d4543", "#98cdc6", "#e4f2eb", "29, 69, 67"],
    ["#9c643c", "#522e15", "#d49f77", "#f2dfc9", "82, 46, 21"],
    ["#4d7858", "#1f3e29", "#98c2a0", "#e3eed6", "31, 62, 41"],
    ["#416d91", "#1a3854", "#8db8d8", "#e3eff5", "26, 56, 84"],
    ["#a65d6e", "#5b2735", "#dc9faa", "#f5e2de", "91, 39, 53"],
    ["#337668", "#143e37", "#80c2b2", "#daf0e4", "20, 62, 55"],
    ["#5f658a", "#2b2f4d", "#a5abd0", "#e8e7f2", "43, 47, 77"],
    ["#7a8745", "#3d461b", "#bcc787", "#eff2d4", "61, 70, 27"],
    ["#3f6d74", "#1b363c", "#8ebec2", "#efd6a3", "27, 54, 60"],
    ["#be694b", "#6b2f1d", "#e8a88d", "#f7e4d4", "107, 47, 29"],
    ["#527488", "#243c4b", "#9ebdd0", "#e4edf2", "36, 60, 75"],
    ["#c28b38", "#6b4510", "#ecc87a", "#f9edd0", "107, 69, 16"],
    ["#ab813e", "#5b3f16", "#dfbe7e", "#f6e9cc", "91, 63, 22"],
    ["#9e4c44", "#57211e", "#d69288", "#f3ded0", "87, 33, 30"],
    ["#7d5e88", "#3d2848", "#bfa1cb", "#efe2ee", "61, 40, 72"],
  ] as const
).map(([base, deep, swirlA, swirlB, rgb]) => ({
  base,
  deep,
  swirlA,
  swirlB,
  rgb,
  glow: "#fdfbf5",
  rim: `rgba(${rgb}, 0.32)`,
  shadow: `rgba(${rgb}, 0.26)`,
}));
const DEFAULT_PALETTE = ORB_PALETTES[8] as OrbPalette;

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 2246822507);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 3266489909);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export const resolveAgentOrbPalette = (seed: string): OrbPalette =>
  ORB_PALETTES[hashSeed(seed || "agent") % ORB_PALETTES.length] ?? DEFAULT_PALETTE;

export function AgentOrb(props: {
  seed: string;
  size?: number | undefined;
  status?: "published" | "draft" | undefined;
  class?: string | undefined;
}) {
  const uid = createUniqueId();
  const size = () => props.size ?? 24;
  const variant = createMemo(() => {
    const hash = hashSeed(props.seed || "agent");
    return {
      palette: ORB_PALETTES[hash % ORB_PALETTES.length] ?? DEFAULT_PALETTE,
      shapes: ORB_PATTERNS[(hash >>> 4) & 3] ?? ORB_PATTERNS[0] ?? [],
      angle: (hash >>> 6) % 360,
      focalX: 28 + ((hash >>> 15) % 8),
      focalY: 23 + ((hash >>> 19) % 8),
    };
  });
  const id = (name: string) => `orb-${name}-${uid}`;

  return (
    <span
      class={`relative inline-flex flex-none select-none items-center justify-center rounded-full ${props.class ?? ""}`}
      style={{
        width: `${size()}px`,
        height: `${size()}px`,
        "box-shadow":
          size() >= 22
            ? `0 3px 10px -2px ${variant().palette.shadow}, 0 1px 2px rgba(20, 26, 22, 0.14)`
            : undefined,
      }}
      aria-hidden="true"
    >
      <svg
        width={size()}
        height={size()}
        viewBox="0 0 40 40"
        fill="none"
        aria-hidden="true"
        class="block shrink-0 overflow-visible"
        style={{ width: `${size()}px`, height: `${size()}px`, stroke: "none", "stroke-width": "0" }}
      >
        <defs>
          <clipPath id={id("clip")}>
            <circle cx="20" cy="20" r="19" />
          </clipPath>
          <radialGradient
            id={id("base")}
            cx={`${variant().focalX}%`}
            cy={`${variant().focalY}%`}
            r="76%"
          >
            <stop offset="0%" stop-color={variant().palette.swirlA} />
            <stop offset="46%" stop-color={variant().palette.base} />
            <stop offset="100%" stop-color={variant().palette.deep} />
          </radialGradient>
          <radialGradient id={id("sa")} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color={variant().palette.swirlB} stop-opacity="0.78" />
            <stop offset="56%" stop-color={variant().palette.swirlA} stop-opacity="0.48" />
            <stop offset="100%" stop-color={variant().palette.base} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={id("sb")} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color={variant().palette.deep} stop-opacity="0.78" />
            <stop offset="58%" stop-color={variant().palette.base} stop-opacity="0.34" />
            <stop offset="100%" stop-color={variant().palette.deep} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={id("bounce")} cx="75%" cy="80%" r="42%">
            <stop offset="0%" stop-color={variant().palette.swirlB} stop-opacity="0.36" />
            <stop offset="58%" stop-color={variant().palette.swirlA} stop-opacity="0.1" />
            <stop offset="100%" stop-color={variant().palette.deep} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={id("spec")} cx="32%" cy="20%" r="44%">
            <stop offset="0%" stop-color={variant().palette.glow} stop-opacity="0.76" />
            <stop offset="46%" stop-color={variant().palette.glow} stop-opacity="0.18" />
            <stop offset="100%" stop-color={variant().palette.glow} stop-opacity="0" />
          </radialGradient>
          <linearGradient id={id("rim")} x1="20%" y1="0%" x2="80%" y2="100%">
            <stop offset="0%" stop-color="#fffdf7" stop-opacity="0.54" />
            <stop offset="45%" stop-color="#fffdf7" stop-opacity="0.12" />
            <stop offset="100%" stop-color="#fffdf7" stop-opacity="0.24" />
          </linearGradient>
        </defs>
        <g clip-path={`url(#${id("clip")})`} stroke="none">
          <circle cx="20" cy="20" r="19" fill={`url(#${id("base")})`} stroke="none" />
          <g transform={`rotate(${variant().angle} 20 20)`} stroke="none">
            <For each={variant().shapes}>
              {(shape) =>
                shape.kind === "path" ? (
                  <path
                    d={shape.d}
                    fill={`url(#${id(shape.fill)})`}
                    opacity={shape.opacity}
                    stroke="none"
                  />
                ) : (
                  <ellipse
                    cx={shape.cx}
                    cy={shape.cy}
                    rx={shape.rx}
                    ry={shape.ry}
                    transform={
                      shape.rot !== undefined
                        ? `rotate(${shape.rot} ${shape.cx} ${shape.cy})`
                        : undefined
                    }
                    fill={`url(#${id(shape.fill)})`}
                    opacity={shape.opacity}
                    stroke="none"
                  />
                )
              }
            </For>
          </g>
          <circle cx="20" cy="20" r="19" fill={`url(#${id("bounce")})`} stroke="none" />
          <ellipse
            cx="13.8"
            cy="10.2"
            rx="10.2"
            ry="5.4"
            transform="rotate(-24 13.8 10.2)"
            fill={`url(#${id("spec")})`}
            stroke="none"
          />
        </g>
        <circle
          cx="20"
          cy="20"
          r="18.7"
          fill="none"
          stroke={variant().palette.rim}
          stroke-width="0.85"
        />
        <circle
          cx="20"
          cy="20"
          r="17.85"
          fill="none"
          stroke={`url(#${id("rim")})`}
          stroke-width="0.75"
        />
      </svg>
      <Show when={props.status}>
        {(st) => {
          const dot = () => `${Math.max(8, Math.round(size() * 0.26))}px`;
          return (
            <span
              class={`absolute -right-0.5 -bottom-0.5 rounded-full border-[1.5px] border-card ${st() === "published" ? "bg-[var(--color-success)]" : "bg-ink-faint"}`}
              style={{ width: dot(), height: dot() }}
            />
          );
        }}
      </Show>
    </span>
  );
}
