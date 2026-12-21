import { expect, test } from "bun:test";
import { planningDesign, planningProduct } from "../../../test/fixtures/technical-planning";
import { requirementDigest } from "./digests";
import {
  canonicalRequirementContent,
  requirementFormattingKey,
  technicalDesignContentInput,
  validateTechnicalDesignCoverage,
} from "./requirement";

test("requirement canonicalization, formatting key, and technical design criterion coverage", () => {
  const canonical = canonicalRequirementContent({
    summary: "  Export audit data  ",
    acceptanceCriteria: ["CSV downloads"],
    nonGoals: [],
  });
  expect(/^[0-9a-f]{64}$/.test(requirementDigest(canonical))).toBe(true);
  expect(() =>
    canonicalRequirementContent({
      summary: "Export",
      acceptanceCriteria: ["CSV", "CSV"],
      nonGoals: [],
    }),
  ).toThrow("duplicates");

  const td = technicalDesignContentInput.parse(planningDesign);
  const cr = planningProduct.acceptanceCriteria;
  expect(() => validateTechnicalDesignCoverage(td, cr)).not.toThrow();
  expect(() =>
    validateTechnicalDesignCoverage({ ...td, validation: td.validation.slice(1) }, cr),
  ).toThrow();
  expect(() =>
    validateTechnicalDesignCoverage(
      { ...td, validation: [...td.validation, { criterion: 4, check: "Extra" }] },
      cr,
    ),
  ).toThrow();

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
