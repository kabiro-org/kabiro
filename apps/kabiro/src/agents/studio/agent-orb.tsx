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

const PALETTE_SPECS: ReadonlyArray<[string, string, string, string, string, number, number]> = [
  ["#7a95f8", "#3852cc", "#c3d0ff", "#f2d6f8", "56, 82, 204", 0.24, 0.24],
  ["#48ae82", "#1f6c4f", "#a5e8c9", "#ecf8df", "31, 108, 79", 0.24, 0.22],
  ["#8e70ea", "#5338b3", "#d0bfff", "#fce0f2", "83, 56, 179", 0.24, 0.24],
  ["#df7084", "#a43d54", "#f9bcc7", "#ffeedc", "164, 61, 84", 0.22, 0.22],
  ["#e29d47", "#ad621a", "#f9da97", "#fff6dc", "173, 98, 26", 0.22, 0.22],
  ["#43a3ba", "#1e6b82", "#a3dfed", "#e6f8fb", "30, 107, 130", 0.22, 0.22],
  ["#e57e5b", "#b34729", "#fcc2a5", "#fff0e0", "179, 71, 41", 0.22, 0.22],
  ["#6073e5", "#3243a8", "#b2c0ff", "#e4e9ff", "50, 67, 168", 0.24, 0.24],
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
      angle: (hash >>> 4) % 360,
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
          <radialGradient id={ids.base} cx="30%" cy="26%" r="78%">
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
