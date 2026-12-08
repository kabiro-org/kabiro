import { describe, expect, test } from "bun:test";
import { copyFeedbackLabel, saveFeedback } from "./feedback-state";
import { computeGlassPointerState } from "./glass-motion";
import {
  computeTooltipPlacement,
  defaultTooltipTiming,
  resolveTooltipDelay,
} from "./tooltip-timing";

describe("UI motion, tooltip timing/placement, and feedback states", () => {
  test("computeGlassPointerState tracks lift magnet, wide pill attenuation, sheen/highlight, and clamping", () => {
    expect(
      computeGlassPointerState({ left: 100, top: 40, width: 36, height: 36 }, 118, 58, "lift"),
    ).toEqual({
      px: 18,
      py: 18,
      mx: 0,
      my: 0,
    });
    const pulled = computeGlassPointerState(
      { left: 100, top: 40, width: 36, height: 36 },
      136,
      76,
      "lift",
      2.5,
    );
    expect({ px: pulled.px, py: pulled.py }).toEqual({ px: 36, py: 36 });
    expect(pulled.mx).toBeGreaterThan(0);
    expect(pulled.mx).toBeLessThanOrEqual(2.5);
    expect(pulled.my).toBeGreaterThan(0);
    expect(pulled.my).toBeLessThanOrEqual(2.5);

    const compact = computeGlassPointerState(
      { left: 0, top: 0, width: 36, height: 36 },
      36,
      18,
      "lift",
      2.5,
    );
    const wide = computeGlassPointerState(
      { left: 0, top: 0, width: 180, height: 36 },
      180,
      18,
      "lift",
      2.5,
    );
    expect(wide.mx).toBeLessThan(compact.mx);
    expect(wide.mx).toBe(2);

    expect(
      computeGlassPointerState({ left: 50, top: 20, width: 240, height: 120 }, 170, 60, "sheen"),
    ).toEqual({
      px: 120,
      py: 40,
      mx: 0,
      my: 0,
    });
    expect(
      computeGlassPointerState({ left: 50, top: 20, width: 300, height: 40 }, 80, 30, "highlight"),
    ).toEqual({
      px: 30,
      py: 10,
      mx: 0,
      my: 0,
    });

    const clamped = computeGlassPointerState(
      { left: 10, top: 10, width: 40, height: 40 },
      500,
      -100,
      "lift",
      2.5,
    );
    expect({ px: clamped.px, py: clamped.py, mx: clamped.mx }).toEqual({ px: 40, py: 0, mx: 2.5 });
    expect(clamped.my).toBeLessThan(0);
  });

  test("tooltip timing warm-up window, viewport clamping, and save/copy feedback labels", () => {
    const cold = { active: false, lastHiddenAt: 0 };
    expect(resolveTooltipDelay(cold, "normal", 1_000)).toBe(defaultTooltipTiming.normalDelayMs);
    expect(resolveTooltipDelay(cold, "quick", 1_000)).toBe(defaultTooltipTiming.quickDelayMs);
    expect(resolveTooltipDelay({ active: true, lastHiddenAt: 0 }, "normal", 1_000)).toBe(0);
    expect(resolveTooltipDelay({ active: false, lastHiddenAt: 1_000 }, "normal", 1_250)).toBe(0);
    expect(resolveTooltipDelay({ active: false, lastHiddenAt: 1_000 }, "normal", 2_000)).toBe(
      defaultTooltipTiming.normalDelayMs,
    );

    expect(
      computeTooltipPlacement(
        { left: 200, top: 20, right: 240, bottom: 56, width: 40, height: 36 },
        { width: 120, height: 28 },
        { width: 1280, height: 800 },
      ),
    ).toMatchObject({ side: "bottom", top: 64, left: 160 });
    expect(
      computeTooltipPlacement(
        { left: 1220, top: 750, right: 1260, bottom: 786, width: 40, height: 36 },
        { width: 140, height: 28 },
        { width: 1280, height: 800 },
      ),
    ).toMatchObject({ side: "top", top: 714, left: 1132 });

    expect(saveFeedback("idle")).toEqual({ state: "idle", message: "" });
    expect(saveFeedback("dirty")).toEqual({
      state: "idle",
      message: "Changes will save automatically",
    });
    expect(saveFeedback("saving")).toEqual({ state: "pending", message: "Saving…" });
    expect(saveFeedback("saved")).toEqual({ state: "success", message: "Saved" });
    expect(saveFeedback("error")).toEqual({
      state: "error",
      message: "Not saved. Your draft is retained.",
    });
    expect(copyFeedbackLabel("idle", "Copy URL")).toBe("Copy URL");
    expect(copyFeedbackLabel("pending")).toBe("Copying…");
    expect(copyFeedbackLabel("success")).toBe("Copied");
    expect(copyFeedbackLabel("error")).toBe("Copy failed");
  });
});
