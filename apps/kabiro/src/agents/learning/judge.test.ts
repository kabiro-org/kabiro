import { describe, expect, test } from "bun:test";
import {
  comparisonCases,
  type LearningResult,
  LearningResultRejected,
  learningComparisonPlan,
  validateLearningResult,
} from "#domain/learning";
import {
  calibratedResult,
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../../../../../test/fixtures/learning";
import { memoryPrivateObjects } from "../../../../../test/fixtures/private-objects";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { isBlobRef } from "../../platform/storage/objects";
import { calibrationCases, calibrationPassed } from "./calibration";
import { reviewWork, workReviewInstructions } from "./judge";
import {
  readLearningCaseSnapshot,
  readLearningReviewInput,
  storeLearningCaseSnapshot,
  storeLearningReviewInput,
} from "./support";

const target = {
  kind: "skill",
  id: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  version: 1,
  field: "instructions",
} as const;
const edit = { target, before: comparisonBefore, after: comparisonAfter };
const example = comparisonExample(crypto.randomUUID(), edit);
const plan = learningComparisonPlan.parse({
  edit,
  baselineTarget: target,
  before: comparisonBefore,
  after: comparisonAfter,
  cases: example.cases,
  problemIds: example.content.caseIds,
  controlId: fixtureValue(example.cases[2], "c2").id,
  candidateFirst: false,
  activationVersion: 1,
});
const answers = {
  answers: example.cases.map((i) => ({ caseId: i.id, body: "An actual replay answer." })),
};
const cases = comparisonCases(plan, [answers, answers]);
const input = {
  cases,
  modelId: "model",
  connection: {} as never,
  signal: AbortSignal.timeout(1_000),
  authorize: async () => {},
  usage: { begin: async () => {}, record: async () => {}, settle: async () => {} },
};

const crossArmResult = (): LearningResult => ({
  cases: cases.map((i) => ({
    caseId: i.id,
    fulfillment: "supported",
    verification: "supported",
    rework: "unknown",
    explanation: "Observed response.",
    evidenceIds: [fixtureValue(i.evidence.at(-1), "ev").id],
  })),
  findings: [
    {
      caseIds: ["replay:0:0"],
      evidenceIds: ["response:0:0", "response:1:0"],
      dimension: "method",
      cause: "Arms differed.",
      observation: "Observed.",
    },
  ],
  proposals: [],
});

test("reviewWork strips cross-arm findings in comparison mode and rejects cross-case citations elsewhere", async () => {
  const graded = await reviewWork({ ...input, comparison: true }, async () => crossArmResult());
  expect(graded.cases).toHaveLength(6);
  expect(graded.findings).toEqual([]);
  expect(graded.proposals).toEqual([]);

  const rejected = await reviewWork(input, async () => crossArmResult()).catch((c: unknown) => c);
  expect(rejected).toBeInstanceOf(LearningResultRejected);
  expect((rejected as Error).message).toBe("Work review cited unobserved evidence");

  const badVerdict = crossArmResult();
  fixtureValue(badVerdict.cases[0], "c0").evidenceIds = ["response:1:0"];
  await expect(
    reviewWork({ ...input, comparison: true }, async () => badVerdict),
  ).rejects.toBeInstanceOf(LearningResultRejected);
});

describe("judge instructions and calibration thresholds", () => {
  test("instructions retain core rules without leaking calibration ids", () => {
    for (const rule of [
      "Findings are actionable observed problems, not praise or confirmations of correct work.",
      "For implementation work, judge the requested product behavior separately from its checks.",
      "required checks passed is a verification problem, not by itself proof of a product defect.",
      "Native tool counts and completed states alone prove neither product fulfillment nor executed checks.",
      "Equal inputs do not establish unchanged state or avoidable rework.",
      "Finite discovery hints are not an exhaustive audit",
    ])
      expect(workReviewInstructions).toContain(rule);
    expect(workReviewInstructions).not.toContain("calibration:");
  });

  test.each([
    ["missing", "fulfillment", "unknown"],
    ["missing", "verification", "unknown"],
    ["scope-mismatch", "fulfillment", "unknown"],
    ["scope-mismatch", "verification", "problem"],
    ["defect", "fulfillment", "problem"],
    ["green-diagnostics", "fulfillment", "problem"],
    ["green-diagnostics", "verification", "problem"],
    ["coverage-lost", "fulfillment", "problem"],
    ["coverage-lost", "verification", "problem"],
  ] as const)("calibration requires %s.%s === %s", (id, field, expected) => {
    for (const verdict of ["supported", "problem", "unknown"] as const) {
      const res = calibratedResult();
      fixtureValue(
        res.cases.find((i) => i.caseId === `calibration:${id}`),
        id,
      )[field] = verdict;
      expect(calibrationPassed(validateLearningResult(res, calibrationCases))).toBe(
        verdict === expected,
      );
    }
  });

  test.each(["healthy", "false-alarm", "coverage-preserved"] as const)(
    "calibration rejects findings on healthy case %s",
    (id) => {
      const source = fixtureValue(
        calibrationCases.find((i) => i.id === `calibration:${id}`),
        id,
      );
      const observed = fixtureValue(
        source.evidence.find((i) => i.kind === "artifact" || i.kind === "outcome"),
        "obs",
      );
      const res = calibratedResult();
      res.findings.push({
        caseIds: [source.id],
        evidenceIds: [observed.id],
        dimension: "verification",
        cause: "No defect.",
        observation: "Satisfies requirement.",
      });
      expect(calibrationPassed(validateLearningResult(res, calibrationCases))).toBe(false);
    },
  );

  test.each(["false-alarm", "coverage-preserved"] as const)(
    "calibration rejects avoidable rework on %s",
    (id) => {
      const res = calibratedResult();
      fixtureValue(
        res.cases.find((i) => i.caseId === `calibration:${id}`),
        id,
      ).rework = "avoidable";
      expect(calibrationPassed(validateLearningResult(res, calibrationCases))).toBe(false);
    },
  );
});

test("learning blob helpers store calibration markers and S3-offloaded snapshots/inputs", async () => {
  const objects = memoryPrivateObjects();
  const marker = await storeLearningReviewInput("calibration", calibrationCases, { objects });
  expect(marker).toMatchObject({ kind: "calibration" });
  expect(Buffer.byteLength(JSON.stringify(marker))).toBeLessThan(128);
  expect(objects.blobs.size).toBe(0);
  expect(await readLearningReviewInput(marker, { objects })).toEqual(calibrationCases);

  const richCase = {
    ...fixtureValue(example.cases[0], "c0"),
    evidence: [
      ...fixtureValue(example.cases[0], "c0").evidence,
      {
        id: "large:artifact",
        kind: "artifact" as const,
        body: "Repeated evidence payload. ".repeat(40).trim(),
        truncated: false,
      },
    ],
  };
  const storedSnap = await storeLearningCaseSnapshot(richCase, { objects });
  expect(storedSnap).toHaveProperty("targets", [{ target }]);
  const snapData = (storedSnap as { data?: unknown }).data;
  expect(isBlobRef(snapData)).toBe(true);
  if (isBlobRef(snapData))
    expect(snapData.key).toMatch(
      /^kabiro-blobs\/v1\/learning-cases\/[0-9a-f-]{36}-[a-f0-9]{16}\.gz$/,
    );
  expect(await readLearningCaseSnapshot(storedSnap, { objects })).toEqual(richCase);
  expect(await readLearningCaseSnapshot(richCase, { objects })).toEqual(richCase);

  const setupCase = { ...richCase, id: "case:setup", activity: "setup" };
  const storedInput = await storeLearningReviewInput("work", [richCase, setupCase], { objects });
  expect(Array.isArray(storedInput)).toBe(true);
  if (Array.isArray(storedInput)) {
    expect(storedInput[0]).toMatchObject({ id: richCase.id, activity: richCase.activity });
    expect(storedInput[1]).toEqual({ id: setupCase.id, activity: "setup" });
    const ref = (storedInput[0] as { $cases?: unknown }).$cases;
    expect(isBlobRef(ref)).toBe(true);
    if (isBlobRef(ref))
      expect(ref.key).toMatch(
        /^kabiro-blobs\/v1\/learning-review-inputs\/[0-9a-f-]{36}-[a-f0-9]{16}\.gz$/,
      );
  }
  expect(await readLearningReviewInput(storedInput, { objects })).toEqual([richCase, setupCase]);
  expect(await readLearningReviewInput([richCase], { objects })).toEqual([richCase]);
});
