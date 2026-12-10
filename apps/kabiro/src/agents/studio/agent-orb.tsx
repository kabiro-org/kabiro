import { createMemo, createUniqueId, Match, Show, Switch } from "solid-js";

type OrbPalette = {
  base: string;
  deep: string;
  swirlA: string;
  swirlB: string;
  glow: string;
  rim: string;
  shadow: string;
};

type OrbPattern = 0 | 1 | 2 | 3;

const PALETTE_SPECS: ReadonlyArray<[string, string, string, string, string, number, number]> = [
  // 1. Cobalt Lilac
  ["#6f8ff8", "#3149c4", "#bfd0ff", "#f0cbf8", "49, 73, 196", 0.24, 0.24],
  // 2. Emerald Mint
  ["#3ea97c", "#186347", "#9ce8c7", "#e6f8d4", "24, 99, 71", 0.24, 0.22],
  // 3. Amethyst Orchid
  ["#8f6ce8", "#5032ad", "#d1bdff", "#fcd8f0", "80, 50, 173", 0.24, 0.24],
  // 4. Rose Quartz
  ["#df6a82", "#9e354e", "#fbb6c4", "#ffebd4", "158, 53, 78", 0.22, 0.22],
  // 5. Honey Amber
  ["#e39a3e", "#a65b14", "#fbd98f", "#fff5d4", "166, 91, 20", 0.22, 0.22],
  // 6. Cerulean Lagoon
  ["#3ba0b8", "#18657d", "#9ce0ef", "#dff8fa", "24, 101, 125", 0.22, 0.22],
  // 7. Terracotta Apricot
  ["#e37752", "#ac3f20", "#fdbca0", "#ffeedc", "172, 63, 32", 0.22, 0.22],
  // 8. Indigo Twilight
  ["#5c6ce2", "#2c3ba3", "#aebcff", "#d8e5ff", "44, 59, 163", 0.24, 0.24],
  // 9. Magenta Sunset (dual-tone magenta + warm peach)
  ["#d658a2", "#8f2568", "#f9b0dc", "#ffe0b8", "143, 37, 104", 0.23, 0.23],
  // 10. Jade Aurora (deep teal + icy aqua)
  ["#2fa599", "#145e5b", "#8ee8db", "#c6f4ff", "20, 94, 91", 0.23, 0.22],
  // 11. Chartreuse Moss
  ["#86b543", "#4a731c", "#d0ed9a", "#f5f9c8", "74, 115, 28", 0.22, 0.21],
  // 12. Crimson Vermilion
  ["#d95353", "#94262b", "#fba4a4", "#ffdcb8", "148, 38, 43", 0.23, 0.23],
  // 13. Sapphire Glacier (cobalt + ice cyan)
  ["#4b8be0", "#1e4d9c", "#a2d2ff", "#c9f6ff", "30, 77, 156", 0.24, 0.24],
  // 14. Plum Berry
  ["#a85cc9", "#642987", "#e2b6f9", "#ffcce4", "100, 41, 135", 0.24, 0.24],
  // 15. Ochre Copper
  ["#c9834b", "#85481d", "#f2c69c", "#fde9cf", "133, 72, 29", 0.22, 0.22],
  // 16. Slate Periwinkle
  ["#6c7f99", "#384a63", "#b8cce6", "#e3eefc", "56, 74, 99", 0.24, 0.22],
];

const ORB_PALETTES: readonly OrbPalette[] = PALETTE_SPECS.map(
  ([base, deep, swirlA, swirlB, rgb, rimA, shadowA]) => ({
    base,
    deep,
    swirlA,
    swirlB,
    glow: "#ffffff",
    rim: `rgba(${rgb}, ${rimA})`,
    shadow: `rgba(${rgb}, ${shadowA})`,
  }),
);
const DEFAULT_PALETTE = ORB_PALETTES[0] as OrbPalette;

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
  }
  // Murmur3 32-bit avalanche so similar seeds (e.g. agent-1, agent-2) disperse evenly.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 2246822507);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 3266489909);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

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
      pattern: ((hash >>> 4) & 3) as OrbPattern,
      angle: (hash >>> 6) % 360,
      focalX: 26 + ((hash >>> 15) % 10),
      focalY: 22 + ((hash >>> 19) % 10),
    };
  });

  const ids = {
    clip: `orb-clip-${uid}`,
    base: `orb-base-${uid}`,
    sa: `orb-sa-${uid}`,
    sb: `orb-sb-${uid}`,
    spec: `orb-spec-${uid}`,
  };

  return (
    <span
      class={`relative inline-flex flex-none items-center justify-center rounded-full ${props.class ?? ""}`}
      style={{
        width: `${size()}px`,
        height: `${size()}px`,
        "box-shadow": size() >= 26 ? `0 3px 10px -2px ${variant().palette.shadow}` : undefined,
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
          <clipPath id={ids.clip}>
            <circle cx="20" cy="20" r="19" />
          </clipPath>
          <radialGradient
            id={ids.base}
            cx={`${variant().focalX}%`}
            cy={`${variant().focalY}%`}
            r="78%"
          >
            <stop offset="0%" stop-color={variant().palette.swirlA} />
            <stop offset="46%" stop-color={variant().palette.base} />
            <stop offset="100%" stop-color={variant().palette.deep} />
          </radialGradient>
          <radialGradient id={ids.sa} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color={variant().palette.swirlB} stop-opacity="0.96" />
            <stop offset="62%" stop-color={variant().palette.swirlA} stop-opacity="0.58" />
            <stop offset="100%" stop-color={variant().palette.base} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={ids.sb} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color={variant().palette.deep} stop-opacity="0.72" />
            <stop offset="60%" stop-color={variant().palette.base} stop-opacity="0.34" />
            <stop offset="100%" stop-color={variant().palette.deep} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={ids.spec} cx="30%" cy="22%" r="48%">
            <stop offset="0%" stop-color={variant().palette.glow} stop-opacity="0.9" />
            <stop offset="52%" stop-color={variant().palette.glow} stop-opacity="0.22" />
            <stop offset="100%" stop-color={variant().palette.glow} stop-opacity="0" />
          </radialGradient>
        </defs>

        <g clip-path={`url(#${ids.clip})`} stroke="none">
          <circle cx="20" cy="20" r="19" fill={`url(#${ids.base})`} stroke="none" />
          <g transform={`rotate(${variant().angle} 20 20)`} stroke="none">
            <Switch>
              {/* Pattern 0: Aurora ribbons */}
              <Match when={variant().pattern === 0}>
                <ellipse
                  cx="13.5"
                  cy="25.5"
                  rx="18"
                  ry="10"
                  transform="rotate(-26 13.5 25.5)"
                  fill={`url(#${ids.sa})`}
                  stroke="none"
                />
                <ellipse
                  cx="27.5"
                  cy="14"
                  rx="15"
                  ry="8.5"
                  transform="rotate(24 27.5 14)"
                  fill={`url(#${ids.sb})`}
                  stroke="none"
                />
                <ellipse
                  cx="25"
                  cy="29.5"
                  rx="12.5"
                  ry="6.5"
                  transform="rotate(-18 25 29.5)"
                  fill={`url(#${ids.sa})`}
                  opacity="0.8"
                  stroke="none"
                />
              </Match>
              {/* Pattern 1: Nebula bloom */}
              <Match when={variant().pattern === 1}>
                <circle cx="17" cy="22" r="13.5" fill={`url(#${ids.sa})`} stroke="none" />
                <ellipse
                  cx="29"
                  cy="13"
                  rx="13"
                  ry="11"
                  transform="rotate(35 29 13)"
                  fill={`url(#${ids.sb})`}
                  stroke="none"
                />
                <circle
                  cx="27.5"
                  cy="28"
                  r="8"
                  fill={`url(#${ids.sa})`}
                  opacity="0.88"
                  stroke="none"
                />
              </Match>
              {/* Pattern 2: Orbital crescent */}
              <Match when={variant().pattern === 2}>
                <path
                  d="M4 25 C11 10, 29 10, 36 25 C28 34, 12 34, 4 25 Z"
                  fill={`url(#${ids.sa})`}
                  opacity="0.92"
                  stroke="none"
                />
                <ellipse
                  cx="21"
                  cy="12.5"
                  rx="16"
                  ry="7.5"
                  transform="rotate(-12 21 12.5)"
                  fill={`url(#${ids.sb})`}
                  stroke="none"
                />
                <circle
                  cx="13"
                  cy="27.5"
                  r="6.5"
                  fill={`url(#${ids.sa})`}
                  opacity="0.85"
                  stroke="none"
                />
              </Match>
              {/* Pattern 3: Prism duet */}
              <Match when={variant().pattern === 3}>
                <ellipse
                  cx="11"
                  cy="16"
                  rx="14"
                  ry="16"
                  transform="rotate(-22 11 16)"
                  fill={`url(#${ids.sa})`}
                  opacity="0.9"
                  stroke="none"
                />
                <ellipse
                  cx="29.5"
                  cy="25"
                  rx="15"
                  ry="13"
                  transform="rotate(18 29.5 25)"
                  fill={`url(#${ids.sb})`}
                  stroke="none"
                />
                <ellipse
                  cx="24"
                  cy="12"
                  rx="11"
                  ry="5.5"
                  transform="rotate(32 24 12)"
                  fill={`url(#${ids.sa})`}
                  opacity="0.78"
                  stroke="none"
                />
              </Match>
            </Switch>
          </g>
          <ellipse
            cx="14"
            cy="11.5"
            rx="11.5"
            ry="7.5"
            transform="rotate(-24 14 11.5)"
            fill={`url(#${ids.spec})`}
            stroke="none"
          />
        </g>
        <circle
          cx="20"
          cy="20"
          r="18.6"
          fill="none"
          stroke={variant().palette.rim}
          stroke-width="0.9"
        />
        <circle
          cx="20"
          cy="20"
          r="17.7"
          fill="none"
          stroke="rgba(255,255,255,0.42)"
          stroke-width="0.7"
        />
      </svg>

      <Show when={props.status}>
        {(st) => {
          const dot = `${Math.max(8, Math.round(size() * 0.26))}px`;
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
