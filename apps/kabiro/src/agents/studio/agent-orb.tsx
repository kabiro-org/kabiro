import { createMemo } from "solid-js";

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

const PALETTES = [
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
] as const;

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export function AgentOrb(props: {
  seed: string;
  size?: number | undefined;
  class?: string | undefined;
}) {
  const size = () => props.size ?? 24;
  const style = createMemo(() => {
    const hash = hashSeed(props.seed || "agent");
    const [base, deep, swirlA, swirlB, rgb] = PALETTES[hash % PALETTES.length] ?? PALETTES[8];
    const fx = 28 + ((hash >>> 15) % 8);
    const fy = 23 + ((hash >>> 19) % 8);
    return {
      width: `${size()}px`,
      height: `${size()}px`,
      background: `radial-gradient(circle at 32% 20%, rgba(253,251,245,0.72) 0%, transparent 45%), radial-gradient(circle at 75% 80%, ${swirlB}5c 0%, transparent 44%), radial-gradient(circle at ${fx}% ${fy}%, ${swirlA} 0%, ${base} 48%, ${deep} 100%)`,
      "box-shadow":
        size() >= 22
          ? `inset 0 0 0 1px rgba(255,253,247,0.4), 0 3px 10px -2px rgba(${rgb}, 0.26), 0 1px 2px rgba(20, 26, 22, 0.14)`
          : "inset 0 0 0 1px rgba(255,253,247,0.35)",
    };
  });

  return (
    <span
      class={`relative inline-flex flex-none select-none rounded-full ${props.class ?? ""}`}
      style={style()}
      aria-hidden="true"
    />
  );
}
