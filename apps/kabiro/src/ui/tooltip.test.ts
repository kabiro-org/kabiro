import { describe, expect, test } from "bun:test";
import {
  computeTooltipPlacement,
  defaultTooltipTiming,
  resolveTooltipDelay,
} from "./tooltip-timing";

describe("smart tooltip intent timing & placement", () => {
  test("first hover uses normal or quick delay; hovering adjacent items transfers instantaneously (0ms)", () => {
    const cold = { active: false, lastHiddenAt: 0 };
    expect(resolveTooltipDelay(cold, "normal", 1_000)).toBe(defaultTooltipTiming.normalDelayMs);
    expect(resolveTooltipDelay(cold, "quick", 1_000)).toBe(defaultTooltipTiming.quickDelayMs);

    // Moving directly from an open tooltip to another button -> 0ms instant
    expect(resolveTooltipDelay({ active: true, lastHiddenAt: 0 }, "normal", 1_000)).toBe(0);

    // Moving to a nearby button within the warm-up window -> 0ms instant
    expect(resolveTooltipDelay({ active: false, lastHiddenAt: 1_000 }, "normal", 1_250)).toBe(0);

    // After warm-up window expires -> returns to calm normal delay
    expect(resolveTooltipDelay({ active: false, lastHiddenAt: 1_000 }, "normal", 2_000)).toBe(
      defaultTooltipTiming.normalDelayMs,
    );
  });

  test("flips above the anchor near the bottom edge and clamps horizontally inside the viewport", () => {
    const bottomPlaced = computeTooltipPlacement(
      { left: 200, top: 20, right: 240, bottom: 56, width: 40, height: 36 },
      { width: 120, height: 28 },
      { width: 1280, height: 800 },
    );
    expect(bottomPlaced.side).toBe("bottom");
    expect(bottomPlaced.top).toBe(64);
    expect(bottomPlaced.left).toBe(160);

    const flippedTop = computeTooltipPlacement(
      { left: 1220, top: 750, right: 1260, bottom: 786, width: 40, height: 36 },
      { width: 140, height: 28 },
      { width: 1280, height: 800 },
    );
    expect(flippedTop.side).toBe("top");
    expect(flippedTop.top).toBe(714);
    expect(flippedTop.left).toBe(1132);
  });
});
