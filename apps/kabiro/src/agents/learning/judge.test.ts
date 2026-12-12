import { describe, expect, test } from "bun:test";
import { type LearningResult, LearningResultRejected } from "#domain/learning";
import { sampleWorkCases } from "../../../../../test/fixtures/learning";
import { memoryPrivateObjects } from "../../../../../test/fixtures/private-objects";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { isBlobRef } from "../../platform/storage/objects";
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
const cases = sampleWorkCases();
const input = {
  cases,
  modelId: "model",
  connection: {} as never,
  signal: AbortSignal.timeout(1_000),
  authorize: async () => {},
  usage: { begin: async () => {}, record: async () => {}, settle: async () => {} },
};

const crossCaseResult = (): LearningResult => ({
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
      caseIds: ["work:healthy"],
      evidenceIds: ["healthy:answer", "defect:check"],
      dimension: "method",
      cause: "Cross-case citation.",
      observation: "Observed.",
    },
  ],
  proposals: [],
});

test("reviewWork rejects cross-case citations and validates verdicts against observed evidence", async () => {
  const rejected = await reviewWork(input, async () => crossCaseResult()).catch((c: unknown) => c);
  expect(rejected).toBeInstanceOf(LearningResultRejected);
  expect((rejected as Error).message).toBe("Work review cited unobserved evidence");

  const valid = crossCaseResult();
  valid.findings = [];
  const graded = await reviewWork(input, async () => valid);
  expect(graded.cases).toHaveLength(2);
  expect(graded.findings).toEqual([]);
});

describe("judge instructions", () => {
  test("instructions stay crisp, human-in-the-loop, and free of calibration bureaucracy", () => {
    for (const rule of [
      "every proposal goes to a human to apply or dismiss",
      "never treat an agent summary alone as proof",
      'Missing or truncated evidence means "unknown", never "supported".',
      "Propose nothing when work went well or evidence is thin.",
      "primary language of the project and evidence",
    ])
      expect(workReviewInstructions).toContain(rule);
    expect(workReviewInstructions).not.toContain("calibration:");
    expect(workReviewInstructions.split("\n").length).toBeLessThanOrEqual(25);
  });
});

test("learning blob helpers store and read S3-offloaded snapshots and review inputs", async () => {
  const objects = memoryPrivateObjects();
  const base = fixtureValue(cases[0], "c0");
  const richCase = {
    ...base,
    targets: [
      {
        target,
        evidenceId: "healthy:source",
        text: "Inspect source before answering.",
        truncated: false,
      },
    ],
    evidence: [
      ...base.evidence,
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
  const storedInput = await storeLearningReviewInput([richCase, setupCase], { objects });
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
