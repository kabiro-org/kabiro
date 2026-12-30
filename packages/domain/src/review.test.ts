import { expect, test } from "bun:test";
import * as R from "./review";

const uid = () => crypto.randomUUID();
const cOk = (name: string, a: unknown) =>
  R.candidateReviewCallInput.safeParse({ name, arguments: a }).success;
const rOk = (v: unknown) => R.candidateReviewResultInput.safeParse(v).success;
const aOk = (annotation: unknown) =>
  R.feedbackCreateInput.safeParse({ body: "x", annotation }).success;

test("candidate review permission allowlist, path/ref injection rejection, safetyProof, and verdict invariants", () => {
  expect(R.candidateReviewPermissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
  expect(
    R.candidateReviewPermissions
      .slice(1)
      .every(
        (r) =>
          ["read", "glob", "grep", "list"].includes(r.action) ||
          r.action.startsWith("kabiro_browser_"),
      ),
  ).toBe(true);

  for (const n of "review_execution shell subagent edit write eval review_read review_diff".split(
    " ",
  ))
    expect(cOk(n, {})).toBe(false);
  expect(cOk("review_probe", { command: "bun test packages/domain/src/review.test.ts" })).toBe(
    true,
  );

  const validProof: R.ReviewSafetyProof = {
    fact: "Export streams rows without buffering full table in memory.",
    level: 4,
    proof: "Ran bun test export.test.ts verifying chunked stream under 1 MiB.",
    risks: [
      {
        title: "CSV cell escaping",
        path: "src/export.ts",
        line: 42,
        likelihood: "low",
        impact: "medium",
        detail: "Leading = formulas are prefixed with single quote.",
      },
    ],
    cleared: ["Checked auth middleware on /api/export"],
  };
  const baseRes = {
    verdict: "passed",
    summary: "Works.",
    criteria: [{ criterion: 1, status: "passed", evidence: "Observed." }],
    findings: [],
    ui: "not-applicable",
    safetyProof: validProof,
  };
  expect(rOk(baseRes)).toBe(true);
  expect(R.isSafetyProofUnproven(validProof)).toBe(false);
  expect(R.isSafetyProofUnproven({ ...validProof, level: 3 })).toBe(true);
  for (const ch of [
    { criteria: [{ criterion: 1, status: "unverified", evidence: "x" }] },
    { criteria: [...baseRes.criteria, ...baseRes.criteria] },
    { ui: "unverified" },
    { findings: [{ severity: "blocking", title: "B", explanation: "x", reproduction: "y" }] },
    { verdict: "changes-requested" },
    { safetyProof: undefined },
    { safetyProof: { ...validProof, level: 0 } },
    { safetyProof: { ...validProof, level: 6 } },
    {
      safetyProof: {
        ...validProof,
        risks: [{ ...validProof.risks[0], path: "../escape.ts" }],
      },
    },
  ])
    expect(rOk({ ...baseRes, ...ch })).toBe(false);
});

test("visual feedback bounds, evidence annotations, dispatch carryApproval, and pending review threads", () => {
  const anc = {
    source: "preview" as const,
    attemptId: uid(),
    page: "/p",
    region: { x: 0.2, y: 0.3, width: 0.3, height: 0.04 },
  };
  expect([
    aOk(anc),
    aOk({ source: "preview", page: "/p" }),
    aOk({ ...anc, region: { x: 0.9, y: 0, width: 0.5, height: 0.1 } }),
    aOk({
      source: "evidence",
      scenarioId: "empty-form",
      page: "/f",
      mediaId: uid(),
      phase: "after",
    }),
    aOk({ source: "evidence", scenarioId: "empty-form", page: "/f" }),
    aOk({ source: "code", path: "src/app.ts", line: 42 }),
    aOk({ source: "code", path: "src/app.ts" }),
    aOk({ source: "code", path: "../secrets" }),
  ]).toEqual([true, false, false, true, false, true, true, false]);

  expect(
    R.feedbackDispatchInput.safeParse({ feedback: [{ id: uid() }], carryApproval: true }).success,
  ).toBe(true);

  const th: R.ReviewFeedback = {
    id: uid(),
    state: "open",
    authorId: "a",
    author: "M",
    commitSha: "d".repeat(40),
    annotation: null,
    createdAt: new Date().toISOString(),
    messages: [],
  };
  expect(R.pendingReviewThreads([th, { ...th, state: "resolved" }])).toEqual([th]);
});

const baseCarried: R.CarriedApprovalRecord = {
  approvedBy: uid(),
  approvedAt: "2026-12-30T10:00:00Z",
  fromCommitSha: "a".repeat(40),
  requirementApprovedAt: "2026-12-30T09:00:00Z",
  minSafetyLevel: 4,
  feedbackIds: ["fb-1"],
};
const passedResult: R.CandidateReviewResult = {
  verdict: "passed",
  delivery: "ordinary",
  summary: "Verified.",
  criteria: [{ criterion: 1, status: "passed", evidence: "ok" }],
  findings: [],
  ui: "checked",
  safetyProof: {
    fact: "Safe.",
    level: 4,
    proof: "Test passed.",
    risks: [],
    cleared: [],
  },
};

test.each([
  ["eligible after clean fix", {}, true],
  ["same commit rejected", { currentCommitSha: "a".repeat(40) }, false],
  ["spec changed rejected", { requirementApprovedAt: "2026-12-30T11:00:00Z" }, false],
  ["CI not succeeded rejected", { verificationState: "failed" }, false],
  [
    "human-required rejected",
    { reviewResult: { ...passedResult, delivery: "human-required" as const } },
    false,
  ],
  [
    "safety level regressed rejected",
    {
      reviewResult: {
        ...passedResult,
        safetyProof: { fact: "Safe.", level: 3, proof: "Traced.", risks: [], cleared: [] },
      },
    },
    false,
  ],
  ["new unapproved feedback rejected", { openFeedbackIds: ["fb-1", "fb-2"] }, false],
  [
    "high blastRadius on review result rejected even without legacy delivery flag",
    { reviewResult: { ...passedResult, delivery: undefined, blastRadius: "high" as const } },
    false,
  ],
  [
    "high deterministic blastRadius rejected even when review reports low",
    {
      blastRadius: "high" as const,
      reviewResult: { ...passedResult, delivery: undefined, blastRadius: "low" as const },
    },
    false,
  ],
])("evaluateCarriedApproval: %s", (_label, patch, expected) => {
  const res = R.evaluateCarriedApproval({
    carried: baseCarried,
    currentCommitSha: "b".repeat(40),
    requirementApprovedAt: "2026-12-30T09:00:00Z",
    verificationState: "succeeded",
    reviewState: "passed",
    reviewResult: passedResult,
    openFeedbackIds: ["fb-1"],
    ...patch,
  });
  expect(res.eligible).toBe(expected);
});

test.each([
  [
    "edit message with body and messageId",
    {
      feedbackId: "11111111-1111-4111-8111-111111111111",
      action: "edit",
      messageId: "msg-1",
      body: "Updated comment",
    },
    true,
  ],
  [
    "delete reply by messageId",
    {
      feedbackId: "11111111-1111-4111-8111-111111111111",
      action: "delete",
      messageId: "msg-2",
    },
    true,
  ],
  [
    "delete root thread without messageId",
    {
      feedbackId: "11111111-1111-4111-8111-111111111111",
      action: "delete",
    },
    true,
  ],
  [
    "rejects empty edit body",
    {
      feedbackId: "11111111-1111-4111-8111-111111111111",
      action: "edit",
      messageId: "msg-1",
      body: "   ",
    },
    false,
  ],
])("feedbackUpdateInput: %s", (_label, input, valid) => {
  expect(R.feedbackUpdateInput.safeParse(input).success).toBe(valid);
});
