import { createMemo, createUniqueId, Show } from "solid-js";

type OrbPalette = {
  base: string;
  deep: string;
  swirlA: string;
  swirlB: string;
  glow: string;
  rim: string;
  shadow: string;
};

const DEFAULT_PALETTE: OrbPalette = {
  base: "#7a95f8",
  deep: "#3852cc",
  swirlA: "#c3d0ff",
  swirlB: "#f2d6f8",
  glow: "#ffffff",
  rim: "rgba(56, 82, 204, 0.24)",
  shadow: "rgba(56, 82, 204, 0.24)",
};

const ORB_PALETTES: readonly OrbPalette[] = [
  // Periwinkle / Cobalt Silk (Wonderful flagship vibe)
  DEFAULT_PALETTE,
  // Emerald / Sage Glass
  {
    base: "#48ae82",
    deep: "#1f6c4f",
    swirlA: "#a5e8c9",
    swirlB: "#ecf8df",
    glow: "#ffffff",
    rim: "rgba(31, 108, 79, 0.24)",
    shadow: "rgba(31, 108, 79, 0.22)",
  },
  // Royal Iris / Amethyst
  {
    base: "#8e70ea",
    deep: "#5338b3",
    swirlA: "#d0bfff",
    swirlB: "#fce0f2",
    glow: "#ffffff",
    rim: "rgba(83, 56, 179, 0.24)",
    shadow: "rgba(83, 56, 179, 0.24)",
  },
  // Rose / Terracotta Pearl
  {
    base: "#df7084",
    deep: "#a43d54",
    swirlA: "#f9bcc7",
    swirlB: "#ffeedc",
    glow: "#ffffff",
    rim: "rgba(164, 61, 84, 0.22)",
    shadow: "rgba(164, 61, 84, 0.22)",
  },
  // Warm Amber / Honey
  {
    base: "#e29d47",
    deep: "#ad621a",
    swirlA: "#f9da97",
    swirlB: "#fff6dc",
    glow: "#ffffff",
    rim: "rgba(173, 98, 26, 0.22)",
    shadow: "rgba(173, 98, 26, 0.22)",
  },
  // Ocean Teal / Glacier
  {
    base: "#43a3ba",
    deep: "#1e6b82",
    swirlA: "#a3dfed",
    swirlB: "#e6f8fb",
    glow: "#ffffff",
    rim: "rgba(30, 107, 130, 0.22)",
    shadow: "rgba(30, 107, 130, 0.22)",
  },
  // Sunset Coral / Peach
  {
    base: "#e57e5b",
    deep: "#b34729",
    swirlA: "#fcc2a5",
    swirlB: "#fff0e0",
    glow: "#ffffff",
    rim: "rgba(179, 71, 41, 0.22)",
    shadow: "rgba(179, 71, 41, 0.22)",
  },
  // Indigo / Twilight
  {
    base: "#6073e5",
    deep: "#3243a8",
    swirlA: "#b2c0ff",
    swirlB: "#e4e9ff",
    glow: "#ffffff",
    rim: "rgba(50, 67, 168, 0.24)",
    shadow: "rgba(50, 67, 168, 0.24)",
  },
];

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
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
    const palette = ORB_PALETTES[hash % ORB_PALETTES.length] ?? DEFAULT_PALETTE;
    const angle = (hash >>> 4) % 360;
    return { palette, angle };
  });

  const clipId = `orb-clip-${uid}`;
  const baseGradId = `orb-base-${uid}`;
  const swirlAGradId = `orb-sa-${uid}`;
  const swirlBGradId = `orb-sb-${uid}`;
  const specGradId = `orb-spec-${uid}`;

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
        style={{
          width: `${size()}px`,
          height: `${size()}px`,
          stroke: "none",
          "stroke-width": "0",
        }}
      >
        <defs>
          <clipPath id={clipId}>
            <circle cx="20" cy="20" r="19" />
          </clipPath>
          <radialGradient id={baseGradId} cx="30%" cy="26%" r="78%">
            <stop offset="0%" stop-color={variant().palette.swirlA} />
            <stop offset="46%" stop-color={variant().palette.base} />
            <stop offset="100%" stop-color={variant().palette.deep} />
          </radialGradient>
          <radialGradient id={swirlAGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color={variant().palette.swirlB} stop-opacity="0.96" />
            <stop offset="62%" stop-color={variant().palette.swirlA} stop-opacity="0.58" />
            <stop offset="100%" stop-color={variant().palette.base} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={swirlBGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color={variant().palette.deep} stop-opacity="0.72" />
            <stop offset="60%" stop-color={variant().palette.base} stop-opacity="0.34" />
            <stop offset="100%" stop-color={variant().palette.deep} stop-opacity="0" />
          </radialGradient>
          <radialGradient id={specGradId} cx="30%" cy="22%" r="48%">
            <stop offset="0%" stop-color={variant().palette.glow} stop-opacity="0.9" />
            <stop offset="52%" stop-color={variant().palette.glow} stop-opacity="0.22" />
            <stop offset="100%" stop-color={variant().palette.glow} stop-opacity="0" />
          </radialGradient>
        </defs>

        <g clip-path={`url(#${clipId})`} stroke="none">
          <circle cx="20" cy="20" r="19" fill={`url(#${baseGradId})`} stroke="none" />
          <g transform={`rotate(${variant().angle} 20 20)`} stroke="none">
            <ellipse
              cx="13.5"
              cy="25.5"
              rx="18"
              ry="10"
              transform="rotate(-26 13.5 25.5)"
              fill={`url(#${swirlAGradId})`}
              stroke="none"
            />
            <ellipse
              cx="27.5"
              cy="14"
              rx="15"
              ry="8.5"
              transform="rotate(24 27.5 14)"
              fill={`url(#${swirlBGradId})`}
              stroke="none"
            />
            <ellipse
              cx="25"
              cy="29.5"
              rx="12.5"
              ry="6.5"
              transform="rotate(-18 25 29.5)"
              fill={`url(#${swirlAGradId})`}
              opacity="0.8"
              stroke="none"
            />
          </g>
          {/* Glossy top-left glass specular crescent */}
          <ellipse
            cx="14"
            cy="11.5"
            rx="11.5"
            ry="7.5"
            transform="rotate(-24 14 11.5)"
            fill={`url(#${specGradId})`}
            stroke="none"
          />
        </g>

        {/* Crisp glass rim */}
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
        {(st) => (
          <span
            class={`absolute -right-0.5 -bottom-0.5 rounded-full border-[1.5px] border-card ${
              st() === "published" ? "bg-[var(--color-success)]" : "bg-ink-faint"
            }`}
            style={{
              width: `${Math.max(8, Math.round(size() * 0.26))}px`,
              height: `${Math.max(8, Math.round(size() * 0.26))}px`,
            }}
          />
        )}
      </Show>
    </span>
  );
}
