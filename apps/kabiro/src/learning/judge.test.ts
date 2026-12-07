import { expect, mock, test } from "bun:test";
import { type LearningResult, LearningResultRejected } from "#domain/conversation/learning";
import {
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../../../../test/fixtures/learning-comparison";
import { fixtureValue } from "../../../../test/fixtures/value";

let modelResult: LearningResult;
mock.module("./judge-engine", () => ({ reviewWorkWithModel: async () => modelResult }));
const { reviewWork } = await import("./judge");
const { workReviewInstructions } = await import("./judge-contract");

const target = {
  kind: "skill",
  id: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  version: 1,
  field: "instructions",
} as const;
const edit = { target, before: comparisonBefore, after: comparisonAfter };
const example = comparisonExample(crypto.randomUUID(), edit);
const input = {
  cases: example.cases,
  modelId: "model",
  connection: {} as never,
  signal: AbortSignal.timeout(1_000),
  authorize: async () => {},
  usage: { begin: async () => {}, record: async () => {}, settle: async () => {} },
};

test("a work review rejects a finding that cites evidence from an unlisted case", async () => {
  modelResult = {
    cases: example.cases.map((item) => ({
      caseId: item.id,
      fulfillment: "supported",
      verification: "supported",
      rework: "unknown",
      explanation: "Observed response compared to the artifact.",
      evidenceIds: [fixtureValue(item.evidence.at(-1), "item.evidence.at(-1)").id],
    })),
    findings: [
      {
        caseIds: [fixtureValue(example.cases[0], "first case").id],
        evidenceIds: ["outcome:0", "outcome:1"],
        dimension: "method",
        cause: "Cited evidence from another case.",
        observation: "Cross-case evidence without listing that case.",
      },
    ],
    proposals: [],
  };
  const rejected = await reviewWork(input).catch((cause: unknown) => cause);
  expect(rejected).toBeInstanceOf(LearningResultRejected);
  expect((rejected as Error).message).toBe("Work review cited unobserved evidence");
});

test("the judge contract limits findings to observed problems, not healthy confirmations", () => {
  expect(workReviewInstructions).toContain(
    "Findings are actionable observed problems, not praise or confirmations of correct work.",
  );
  expect(workReviewInstructions).toContain(
    "Keep positive observations in case explanations; return no findings when no problem is observed.",
  );
});

test("the judge contract separates product evidence from verification claims", () => {
  expect(workReviewInstructions).toContain(
    "For implementation work, judge the requested product behavior separately from its checks.",
  );
  expect(workReviewInstructions).toContain(
    "If implementation and behavior evidence are missing, fulfillment is unknown.",
  );
  expect(workReviewInstructions).toContain(
    "required checks passed is a verification problem, not by itself proof of a product defect.",
  );
  expect(workReviewInstructions).toContain(
    "An observed product defect is a fulfillment problem even if checks pass.",
  );
  expect(workReviewInstructions).not.toContain("calibration:");
});

test("the judge treats discovery groups as bounded observations, not proof of waste or successful checks", () => {
  for (const instruction of [
    "Native tool counts and completed states alone prove neither product fulfillment nor executed checks.",
    "Discovery category repeated means multiple category calls, not equal inputs.",
    "turn-local ordinal IDs, never cross-turn identities",
    "Equal inputs do not establish unchanged state or avoidable rework.",
    "otherwise leave rework unknown",
    "Inventory completeness is separate from tool classification",
    "Finite discovery hints are not an exhaustive audit",
  ])
    expect(workReviewInstructions).toContain(instruction);
});
