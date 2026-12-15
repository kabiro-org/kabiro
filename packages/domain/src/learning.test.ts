import { expect, test } from "bun:test";
import { sampleWorkCases, sampleWorkResult } from "../../../test/fixtures/learning";
import { fixtureValue } from "../../../test/fixtures/value";
import * as L from "./learning";

const uid = () => crypto.randomUUID();

const mod = <T>(v: T, fn: (c: T) => void): T => {
  const c = structuredClone(v);
  fn(c);
  return c;
};

test("learning edits, work & repo-audit validation, 5% sampling, batching, and commands", () => {
  const target = {
    kind: "skill" as const,
    id: "10000000-0000-4000-8000-000000000001",
    revisionId: "10000000-0000-4000-8000-000000000002",
    version: 1,
    field: "instructions" as const,
  };
  const edit = L.learningEdit.parse({ target, before: "  foo", after: "  $&" });
  expect([edit.before, L.applyLearningEdit("Start\n  foo\nEnd", edit)]).toEqual([
    "  foo",
    "Start\n  $&\nEnd",
  ]);
  expect(() => L.applyLearningEdit("foo foo", { before: "foo", after: "bar" })).toThrow(
    "unique passage",
  );
  expect(() => L.applyLearningEdit("newer", { before: "foo", after: "bar" })).toThrow(
    "no longer matches",
  );

  const cases = sampleWorkCases();
  const c0 = fixtureValue(cases[0], "c0");
  c0.targets = [
    { target, evidenceId: "healthy:source", text: "Start\n  foo\nEnd", truncated: false },
  ];
  const res = sampleWorkResult(cases);
  res.proposals = [
    {
      title: "Exact",
      target: "skill",
      caseIds: [c0.id],
      evidenceIds: ["healthy:source"],
      change: "R.",
      expectedEffect: "L.",
      validation: "C.",
      edit,
    },
  ];
  expect(L.validateLearningResult(res, cases, "work").proposals[0]?.edit).toEqual(edit);

  const badRev = mod(res, (r) => {
    fixtureValue(fixtureValue(r.proposals[0], "p0").edit, "e").target.revisionId =
      "10000000-0000-4000-8000-000000000003";
  });
  expect(() => L.validateLearningResult(badRev, cases, "work")).toThrow("observed exact revision");
  expect(() =>
    L.validateLearningResult(
      mod(res, (r) => {
        fixtureValue(r.proposals[0], "p0").target = "input";
      }),
      cases,
      "work",
    ),
  ).toThrow("declared target");

  const badVal = (fn: (r: L.LearningResult) => void, msg: string) =>
    expect(() => L.validateLearningResult(mod(sampleWorkResult(cases), fn), cases, "work")).toThrow(
      msg,
    );
  badVal((r) => {
    r.cases.pop();
  }, "every admitted case");
  badVal((r) => {
    r.cases[1] = fixtureValue(r.cases[0], "c0");
  }, "every admitted case");
  badVal((r) => {
    fixtureValue(r.cases[0], "c0").evidenceIds = ["not-observed"];
  }, "unobserved evidence");
  badVal((r) => {
    fixtureValue(r.cases[0], "c0").evidenceIds = ["healthy:task"];
  }, "Missing work evidence");
  badVal((r) => {
    r.findings.push({
      caseIds: ["work:healthy"],
      evidenceIds: ["healthy:task"],
      dimension: "method",
      cause: "G",
      observation: "U",
    });
  }, "observed work");

  // Repo-audit validation: allows empty cases[] and guardrail proposals citing repo paths, rejects work-case verdicts or direct edits
  const auditValid: L.LearningResult = {
    cases: [],
    findings: [
      {
        caseIds: [],
        evidenceIds: ["repo:src/Services/OrderService.cs:42", "review:rev-1"],
        dimension: "method",
        cause: "Missing CancellationToken propagation across async service methods",
        observation: "3 review blockers in recent merges omitted CancellationToken forwarding.",
      },
    ],
    proposals: [
      {
        title: "Enforce CA2016 CancellationToken forwarding in .editorconfig",
        target: "guardrail",
        caseIds: [],
        evidenceIds: ["repo:.editorconfig:1", "repo:src/Services/OrderService.cs:42"],
        change: "Set dotnet_diagnostic.CA2016.severity = error in .editorconfig.",
        expectedEffect: "Prevents hung requests during shutdown.",
        validation: "Run dotnet build --warnaserror and unit test CA2016 violation.",
        edit: null,
      },
    ],
  };
  expect(L.validateLearningResult(auditValid, [], "repo-audit").proposals[0]?.target).toBe(
    "guardrail",
  );
  expect(() =>
    L.validateLearningResult({ ...auditValid, cases: res.cases }, [], "repo-audit"),
  ).toThrow("must not emit work-case verdicts");
  expect(() =>
    L.validateLearningResult(
      mod(auditValid, (r) => {
        fixtureValue(r.proposals[0], "p0").edit = edit;
      }),
      [],
      "repo-audit",
    ),
  ).toThrow("cannot attach direct settings edits");
  expect(() =>
    L.validateLearningResult(
      mod(auditValid, (r) => {
        fixtureValue(r.findings[0], "f0").caseIds = [c0.id];
      }),
      [],
      "repo-audit",
    ),
  ).toThrow("must not reference work cases");
  expect(() =>
    L.validateLearningResult(
      mod(auditValid, (r) => {
        fixtureValue(r.proposals[0], "p0").caseIds = [c0.id];
      }),
      [],
      "repo-audit",
    ),
  ).toThrow("must not reference work cases");

  for (const validEvidence of [
    "repo:src/Services/OrderService.cs:42",
    "repo:src/Services/OrderService.cs:10-25",
    "repo:.editorconfig:1",
    "repo:Makefile",
    "repo:apps/kabiro/src/routes/projects.$projectId.agents.tsx:4",
    "git:abc1234",
    "git:aaa1111..bbb2222",
    "review:rev-1",
    "feedback:10000000-0000-4000-8000-000000000001",
    "src/client.ts:12",
    ".editorconfig",
    "package.json:1-5",
  ]) {
    expect(
      L.validateLearningResult(
        mod(auditValid, (r) => {
          fixtureValue(r.proposals[0], "p0").evidenceIds = [validEvidence];
        }),
        [],
        "repo-audit",
      ).proposals[0]?.evidenceIds,
    ).toEqual([validEvidence]);
  }

  for (const invalidEvidence of [
    "arbitrary",
    "trust-me",
    "some random note",
    "repo:",
    "repo:../etc/passwd",
    "repo:/etc/passwd",
    "repo:src/a.ts:0",
    "repo:src/a.ts:20-10",
    "repo:src/a.ts:abc",
    "git:not-a-sha",
    "git:123",
    "review:",
    "feedback:",
    "unknown:src/a.ts",
    "/abs/path.ts",
    "../escape.ts",
    "https://example.com/a.ts",
  ]) {
    expect(() =>
      L.validateLearningResult(
        mod(auditValid, (r) => {
          fixtureValue(r.proposals[0], "p0").evidenceIds = [invalidEvidence];
        }),
        [],
        "repo-audit",
      ),
    ).toThrow("valid repository paths or structured evidence IDs");
  }

  // 5% healthy baseline sampling (~50/1000) + 100% friction triggers
  const smp = Array.from({ length: 1000 }, (_, i) =>
    L.sampleLearningCase(`turn:${i}`, "completed"),
  );
  const hits = smp.filter(Boolean).length;
  expect([hits > 25 && hits < 80, smp]).toEqual([
    true,
    Array.from({ length: 1000 }, (_, i) => L.sampleLearningCase(`turn:${i}`, "completed")),
  ]);
  for (const st of ["failed", "interrupted", "unknown"] as const)
    expect(L.sampleLearningCase("a", st)).toBe(true);
  expect(L.sampleLearningCase("a", "completed", ["candidate-review-changes-requested"])).toBe(true);

  const now = Date.parse("2026-10-26T12:00:00Z");
  const yg = { ...c0, settledAt: new Date(now).toISOString() };
  expect([
    L.learningBatchDue([], now),
    L.learningBatchDue([yg], now),
    L.learningBatchDue(Array(6).fill(yg), now),
    L.learningBatchDue([{ ...yg, settledAt: new Date(now - 86_400_000).toISOString() }], now),
  ]).toEqual([false, false, true, true]);

  const cmd = { commandId: uid(), projectId: uid(), cases: 3 };
  expect(L.learningReviewNowCommand.parse(cmd).kind).toBe("work");
  expect(
    L.learningReviewNowCommand.parse({ commandId: uid(), projectId: uid(), kind: "repo-audit" })
      .kind,
  ).toBe("repo-audit");
  for (const b of [{ cases: 0 }, { cases: 7 }, { ownerId: uid() }])
    expect(() => L.learningReviewNowCommand.parse({ ...cmd, ...b })).toThrow();

  expect(
    L.learningPolicyCommand.parse({
      commandId: uid(),
      projectId: uid(),
      expectedVersion: 0,
      enabled: true,
    }).enabled,
  ).toBe(true);

  // Multi-select guardrail ticket bundling command
  const bundleCmd = L.learningDecisionCommand.parse({
    commandId: uid(),
    decision: "create-ticket",
    proposalIds: [uid(), uid()],
  });
  expect(bundleCmd.decision).toBe("create-ticket");
  if (bundleCmd.decision === "create-ticket") expect(bundleCmd.proposalIds).toHaveLength(2);
});
