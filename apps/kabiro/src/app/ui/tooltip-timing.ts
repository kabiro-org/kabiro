export type TooltipSpeed = "normal" | "quick";

export interface TooltipTimingConfig {
  readonly normalDelayMs: number;
  readonly quickDelayMs: number;
  readonly warmupWindowMs: number;
  readonly exitGraceMs: number;
}

export const defaultTooltipTiming: TooltipTimingConfig = {
  normalDelayMs: 520,
  quickDelayMs: 160,
  warmupWindowMs: 450,
  exitGraceMs: 85,
};

export interface TooltipWarmupState {
  readonly active: boolean;
  readonly lastHiddenAt: number;
}

/**
 * Linear-style intent-aware tooltip delay:
 * - First hover on everyday chrome waits calmly (`normalDelayMs`) so fast clicks aren't distracted.
 * - Status / unfamiliar icons use `quickDelayMs` to answer "what is this?" immediately.
 * - Once one tooltip is visible (or within `warmupWindowMs` of leaving one), moving to another
 *   control displays its tooltip instantaneously (0ms) because the user's intent is inspecting options.
 */
export function resolveTooltipDelay(
  state: TooltipWarmupState,
  speed: TooltipSpeed,
  now: number,
  config: TooltipTimingConfig = defaultTooltipTiming,
): number {
  if (state.active) return 0;
  if (state.lastHiddenAt > 0 && now - state.lastHiddenAt <= config.warmupWindowMs) return 0;
  return speed === "quick" ? config.quickDelayMs : config.normalDelayMs;
}

export interface TooltipRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface TooltipPlacement {
  readonly left: number;
  readonly top: number;
  readonly side: "bottom" | "top";
}

export function computeTooltipPlacement(
  anchor: TooltipRect,
  tooltip: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 8,
  edgePad = 8,
): TooltipPlacement {
  const preferTop = anchor.bottom + gap + tooltip.height + edgePad > viewport.height;
  const side: "bottom" | "top" =
    preferTop && anchor.top - gap - tooltip.height >= edgePad ? "top" : "bottom";
  const rawTop = side === "top" ? anchor.top - gap - tooltip.height : anchor.bottom + gap;
  const top = Math.max(edgePad, Math.min(rawTop, viewport.height - tooltip.height - edgePad));
  const centeredLeft = anchor.left + anchor.width / 2 - tooltip.width / 2;
  const left = Math.max(edgePad, Math.min(centeredLeft, viewport.width - tooltip.width - edgePad));
  return { left: Math.round(left), top: Math.round(top), side };
}
