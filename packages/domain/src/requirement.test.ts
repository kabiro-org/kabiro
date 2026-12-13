import { expect, test } from "bun:test";
import { planningDesign, planningProduct } from "../../../test/fixtures/technical-planning";
import { createRequirementRevision } from "./digests";
import {
  canonicalRequirementContent,
  requirementFormattingKey,
  technicalDesignContentInput,
  validateTechnicalDesignCoverage,
} from "./requirement";

test("requirement revisions and technical design coverage", () => {
  const c = {
    summary: "  Export audit data  ",
    acceptanceCriteria: ["CSV downloads", "Exact timestamps"],
    nonGoals: ["Scheduled exports"],
  };
  const rev = createRequirementRevision({
    id: crypto.randomUUID(),
    ticketId: crypto.randomUUID(),
    ordinal: 1,
    content: c,
  });
  const want =
    '{"acceptanceCriteria":["CSV downloads","Exact timestamps"],"nonGoals":["Scheduled exports"],"summary":"Export audit data"}';
  expect(rev.canonicalContent).toBe(want);
  expect(rev.contentDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(Object.isFrozen(rev)).toBe(true);
  expect(canonicalRequirementContent(c)).toBe(want);
  const dup = { summary: "Export", acceptanceCriteria: ["CSV", "CSV"], nonGoals: [] };
  expect(() => canonicalRequirementContent(dup)).toThrow("duplicates");

  const td = technicalDesignContentInput.parse(planningDesign);
  const cr = planningProduct.acceptanceCriteria;
  expect(() => validateTechnicalDesignCoverage(td, cr)).not.toThrow();
  const missing = { ...td, validation: td.validation.slice(1) };
  expect(() => validateTechnicalDesignCoverage(missing, cr)).toThrow();
  const extra = { ...td, validation: [...td.validation, { criterion: 4, check: "Invented" }] };
  expect(() => validateTechnicalDesignCoverage(extra, cr)).toThrow();
  const tooMany = { ...td, diagrams: [...td.diagrams, ...td.diagrams, ...td.diagrams] };
  expect(technicalDesignContentInput.safeParse(tooMany).success).toBe(false);
});

test.each([
  [
    "whitespace and blank-line formatting tweaks keep identical formatting key",
    canonicalRequirementContent({
      summary: "Export invoices.\n\nKeep headers.",
      acceptanceCriteria: ["CSV downloads cleanly"],
      nonGoals: [],
    }),
    canonicalRequirementContent({
      summary: "Export  invoices.\r\n\r\n\r\nKeep headers.  ",
      acceptanceCriteria: ["CSV   downloads cleanly"],
      nonGoals: [],
    }),
    true,
  ],
  [
    "meaningful acceptance criterion edit produces a different formatting key",
    canonicalRequirementContent({
      summary: "Export invoices.",
      acceptanceCriteria: ["CSV downloads cleanly"],
      nonGoals: [],
    }),
    canonicalRequirementContent({
      summary: "Export invoices.",
      acceptanceCriteria: ["CSV downloads cleanly", "Includes tax column"],
      nonGoals: [],
    }),
    false,
  ],
])("requirementFormattingKey: %s", (_name, before, after, same) => {
  expect(requirementFormattingKey(before) === requirementFormattingKey(after)).toBe(same);
});
