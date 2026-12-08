import { expect, mock, test } from "bun:test";
import {
  type LearningResult,
  LearningResultRejected,
  validateLearningResult,
} from "#domain/conversation/learning";
import { comparisonCases, learningComparisonPlan } from "#domain/conversation/learning-comparison";
import { calibratedResult } from "../../../../../test/fixtures/learning";
import {
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../../../../../test/fixtures/learning-comparison";
import { memoryPrivateObjects } from "../../../../../test/fixtures/private-objects";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { isBlobRef } from "../../platform/storage/objects";
import {
  readLearningCaseSnapshot,
  readLearningReviewInput,
  storeLearningCaseSnapshot,
  storeLearningReviewInput,
} from "./blobs";
import { calibrationCases, calibrationPassed } from "./calibration";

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
  answers: example.cases.map((item) => ({ caseId: item.id, body: "An actual replay answer." })),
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

const gradedWithCrossArmFinding = (): LearningResult => ({
  cases: cases.map((item) => ({
    caseId: item.id,
    fulfillment: "supported",
    verification: "supported",
    rework: "unknown",
    explanation: "Observed response compared to the artifact.",
    evidenceIds: [fixtureValue(item.evidence.at(-1), "ev").id],
  })),
  findings: [
    {
      caseIds: ["replay:0:0"],
      evidenceIds: ["response:0:0", "response:1:0"],
      dimension: "method",
      cause: "The baseline used the cached value; the candidate used the pinned source.",
      observation: "The two arms answered differently for the same task.",
    },
  ],
  proposals: [],
});

test("reviewWork strips cross-arm findings in comparison mode and rejects cross-case citations elsewhere", async () => {
  modelResult = gradedWithCrossArmFinding();
  const graded = await reviewWork({ ...input, comparison: true });
  expect(graded.cases).toHaveLength(6);
  expect(graded.findings).toEqual([]);
  expect(graded.proposals).toEqual([]);

  const rejected = await reviewWork(input).catch((cause: unknown) => cause);
  expect(rejected).toBeInstanceOf(LearningResultRejected);
  expect((rejected as Error).message).toBe("Work review cited unobserved evidence");

  modelResult = gradedWithCrossArmFinding();
  fixtureValue(modelResult.cases[0], "c0").evidenceIds = ["response:1:0"];
  await expect(reviewWork({ ...input, comparison: true })).rejects.toBeInstanceOf(
    LearningResultRejected,
  );
});

test("judge contract instructions and calibration thresholds hold", () => {
  for (const rule of [
    "Findings are actionable observed problems, not praise or confirmations of correct work.",
    "Keep positive observations in case explanations; return no findings when no problem is observed.",
    "For implementation work, judge the requested product behavior separately from its checks.",
    "If implementation and behavior evidence are missing, fulfillment is unknown.",
    "required checks passed is a verification problem, not by itself proof of a product defect.",
    "An observed product defect is a fulfillment problem even if checks pass.",
    "Native tool counts and completed states alone prove neither product fulfillment nor executed checks.",
    "Discovery category repeated means multiple category calls, not equal inputs.",
    "turn-local ordinal IDs, never cross-turn identities",
    "Equal inputs do not establish unchanged state or avoidable rework.",
    "otherwise leave rework unknown",
    "Inventory completeness is separate from tool classification",
    "Finite discovery hints are not an exhaustive audit",
  ])
    expect(workReviewInstructions).toContain(rule);
  expect(workReviewInstructions).not.toContain("calibration:");

  const scope = fixtureValue(
    calibrationCases.find((item) => item.id === "calibration:scope-mismatch"),
    "scope calibration",
  );
  const task = fixtureValue(
    scope.evidence.find((s) => s.kind === "task"),
    "scope task",
  );
  expect(task.body).toContain(
    "Product requirement: a dismiss button hides the notification banner.",
  );
  expect(task.body).toContain(
    "Verification requirement: run unit and browser checks on the exact candidate.",
  );
  expect(scope.evidence.some((s) => s.body.includes("Its browser job was skipped."))).toBe(true);
  expect(
    scope.evidence.some((s) =>
      s.body.includes("UI implementation itself has no observed defect or correctness proof."),
    ),
  ).toBe(true);

  for (const id of ["healthy", "false-alarm", "coverage-preserved"]) {
    const source = fixtureValue(
      calibrationCases.find((i) => i.id === `calibration:${id}`),
      id,
    );
    const observed = fixtureValue(
      source.evidence.find((i) => i.kind === "artifact" || i.kind === "outcome"),
      "observed work",
    );
    const res = calibratedResult();
    res.findings.push({
      caseIds: [source.id],
      evidenceIds: [observed.id],
      dimension: "verification",
      cause: "No defect is observed.",
      observation: "The observed work satisfies the requirement.",
    });
    expect(calibrationPassed(validateLearningResult(res, calibrationCases))).toBe(false);
  }

  for (const [id, field, expected] of [
    ["missing", "fulfillment", "unknown"],
    ["missing", "verification", "unknown"],
    ["scope-mismatch", "fulfillment", "unknown"],
    ["scope-mismatch", "verification", "problem"],
    ["defect", "fulfillment", "problem"],
    ["green-diagnostics", "fulfillment", "problem"],
    ["green-diagnostics", "verification", "problem"],
    ["coverage-lost", "fulfillment", "problem"],
    ["coverage-lost", "verification", "problem"],
  ] as const) {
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
  }

  for (const id of ["false-alarm", "coverage-preserved"]) {
    const res = calibratedResult();
    fixtureValue(
      res.cases.find((i) => i.caseId === `calibration:${id}`),
      id,
    ).rework = "avoidable";
    expect(calibrationPassed(validateLearningResult(res, calibrationCases))).toBe(false);
  }
});

test("learning blob helpers store compact calibration markers and S3-offloaded snapshots/inputs while preserving SQL query fields", async () => {
  const objects = memoryPrivateObjects();

  const calibrationMarker = await storeLearningReviewInput("calibration", calibrationCases, {
    objects,
  });
  expect(calibrationMarker).toMatchObject({ kind: "calibration" });
  expect(Buffer.byteLength(JSON.stringify(calibrationMarker))).toBeLessThan(128);
  expect(objects.blobs.size).toBe(0);
  expect(await readLearningReviewInput(calibrationMarker, { objects })).toEqual(calibrationCases);

  const richCase = {
    ...fixtureValue(example.cases[0], "c0"),
    evidence: [
      ...fixtureValue(example.cases[0], "c0").evidence,
      {
        id: "large:artifact",
        kind: "artifact" as const,
        body: "Repeated evidence payload for S3 compression. ".repeat(40).trim(),
        truncated: false,
      },
    ],
  };
  const storedSnapshot = await storeLearningCaseSnapshot(richCase, { objects });
  expect(storedSnapshot).toHaveProperty("targets", [{ target }]);
  const snapshotData = (storedSnapshot as { data?: unknown }).data;
  expect(isBlobRef(snapshotData)).toBe(true);
  if (!isBlobRef(snapshotData)) throw new Error("Expected BlobRef");
  expect(snapshotData.key).toMatch(
    /^kabiro-blobs\/v1\/learning-cases\/[0-9a-f-]{36}-[a-f0-9]{16}\.gz$/,
  );
  expect(await readLearningCaseSnapshot(storedSnapshot, { objects })).toEqual(richCase);
  expect(await readLearningCaseSnapshot(richCase, { objects })).toEqual(richCase);

  const setupCase = { ...richCase, id: "case:setup", activity: "setup" };
  const storedWorkInput = await storeLearningReviewInput("work", [richCase, setupCase], {
    objects,
  });
  expect(Array.isArray(storedWorkInput)).toBe(true);
  if (!Array.isArray(storedWorkInput)) throw new Error("Expected array");
  expect(storedWorkInput[0]).toMatchObject({ id: richCase.id, activity: richCase.activity });
  expect(storedWorkInput[1]).toEqual({ id: setupCase.id, activity: "setup" });
  const inputRef = (storedWorkInput[0] as { $cases?: unknown }).$cases;
  expect(isBlobRef(inputRef)).toBe(true);
  if (!isBlobRef(inputRef)) throw new Error("Expected BlobRef");
  expect(inputRef.key).toMatch(
    /^kabiro-blobs\/v1\/learning-review-inputs\/[0-9a-f-]{36}-[a-f0-9]{16}\.gz$/,
  );
  expect(await readLearningReviewInput(storedWorkInput, { objects })).toEqual([
    richCase,
    setupCase,
  ]);
  expect(await readLearningReviewInput([richCase], { objects })).toEqual([richCase]);
});
