import { expect, test } from "bun:test";
import { planningDesign, planningProduct } from "../../../test/fixtures/technical-planning";
import { createRequirementRevision } from "./digests";
import {
  canonicalRequirementContent,
  requirementFormattingKey,
  technicalDesignContentInput,
  validateTechnicalDesignCoverage,
} from "./requirement";

test("requirement canonicalization, formatting key, and technical design criterion coverage", () => {
  const rev = createRequirementRevision({
    id: crypto.randomUUID(),
    ticketId: crypto.randomUUID(),
    ordinal: 1,
    content: {
      summary: "  Export audit data  ",
      acceptanceCriteria: ["CSV downloads"],
      nonGoals: [],
    },
  });
  expect([Object.isFrozen(rev), /^[0-9a-f]{64}$/.test(rev.contentDigest)]).toEqual([true, true]);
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
