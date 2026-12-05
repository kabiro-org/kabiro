import { expect, test } from "bun:test";
import { buildGoalInstructions } from "./build-completion";

test("Build goals keep native completion without a legacy JSON report contract", () => {
  const instructions = buildGoalInstructions(2);
  expect(instructions).toContain("Kabiro Build goal v1: criteria=2");
  expect(instructions).toContain("No JSON completion form is required.");
  expect(() => buildGoalInstructions(0)).toThrow();
  expect(() => buildGoalInstructions(101)).toThrow();
});
