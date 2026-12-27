import { expect, test } from "bun:test";
import { canonicalRequirementContent, requirementFormattingKey } from "./requirement";

test("requirement canonicalization and formatting key", () => {
  const canonical = canonicalRequirementContent({
    summary: "  Export audit data  ",
    acceptanceCriteria: ["CSV downloads"],
    nonGoals: [],
  });
  expect(JSON.parse(canonical)).toEqual({
    summary: "Export audit data",
    acceptanceCriteria: ["CSV downloads"],
    nonGoals: [],
  });
  expect(() =>
    canonicalRequirementContent({
      summary: "Export",
      acceptanceCriteria: ["CSV", "CSV"],
      nonGoals: [],
    }),
  ).toThrow("duplicates");

  const a = canonicalRequirementContent({
    summary: "Export.\n\nKeep.",
    acceptanceCriteria: ["CSV"],
    nonGoals: [],
  });
  const b = canonicalRequirementContent({
    summary: "Export.\r\n\r\n\r\nKeep.  ",
    acceptanceCriteria: ["CSV"],
    nonGoals: [],
  });
  const d = canonicalRequirementContent({
    summary: "Export.",
    acceptanceCriteria: ["CSV", "Tax"],
    nonGoals: [],
  });
  expect([
    requirementFormattingKey(a) === requirementFormattingKey(b),
    requirementFormattingKey(a) === requirementFormattingKey(d),
  ]).toEqual([true, false]);
});
