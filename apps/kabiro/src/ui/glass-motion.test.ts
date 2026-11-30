import { describe, expect, test } from "bun:test";
import { computeGlassPointerState } from "./glass-motion";

describe("computeGlassPointerState", () => {
  test("centers magnet at zero when pointer is centered on a lift control", () => {
    const state = computeGlassPointerState(
      { left: 100, top: 40, width: 36, height: 36 },
      118,
      58,
      "lift",
    );
    expect(state.px).toBe(18);
    expect(state.py).toBe(18);
    expect(state.mx).toBe(0);
    expect(state.my).toBe(0);
  });

  test("pulls a compact lift control gently toward the pointer within max bounds", () => {
    const state = computeGlassPointerState(
      { left: 100, top: 40, width: 36, height: 36 },
      136,
      76,
      "lift",
      2.5,
    );
    expect(state.px).toBe(36);
    expect(state.py).toBe(36);
    expect(state.mx).toBeGreaterThan(0);
    expect(state.mx).toBeLessThanOrEqual(2.5);
    expect(state.my).toBeGreaterThan(0);
    expect(state.my).toBeLessThanOrEqual(2.5);
  });

  test("attenuates horizontal travel on wide pills so they feel calm", () => {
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
  });

  test("keeps magnetic offset at zero for sheen and highlight surfaces while tracking pointer light", () => {
    const sheen = computeGlassPointerState(
      { left: 50, top: 20, width: 240, height: 120 },
      170,
      60,
      "sheen",
    );
    expect(sheen).toEqual({ px: 120, py: 40, mx: 0, my: 0 });

    const highlight = computeGlassPointerState(
      { left: 50, top: 20, width: 300, height: 40 },
      80,
      30,
      "highlight",
    );
    expect(highlight).toEqual({ px: 30, py: 10, mx: 0, my: 0 });
  });

  test("clamps out-of-bounds pointer coordinates safely", () => {
    const state = computeGlassPointerState(
      { left: 10, top: 10, width: 40, height: 40 },
      500,
      -100,
      "lift",
      2.5,
    );
    expect(state.px).toBe(40);
    expect(state.py).toBe(0);
    expect(state.mx).toBe(2.5);
    expect(state.my).toBeLessThan(0);
  });
});
