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

test("learning edits, reviewer bounds, sampling, batching, and commands", () => {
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
  expect(L.validateLearningResult(res, cases).proposals[0]?.edit).toEqual(edit);
  const badRev = mod(res, (r) => {
    fixtureValue(fixtureValue(r.proposals[0], "p0").edit, "e").target.revisionId =
      "10000000-0000-4000-8000-000000000003";
  });
  expect(() => L.validateLearningResult(badRev, cases)).toThrow("observed exact revision");
  expect(() =>
    L.validateLearningResult(
      mod(res, (r) => {
        fixtureValue(r.proposals[0], "p0").target = "input";
      }),
      cases,
    ),
  ).toThrow("declared target");

  const badVal = (fn: (r: L.LearningResult) => void, msg: string) =>
    expect(() => L.validateLearningResult(mod(sampleWorkResult(cases), fn), cases)).toThrow(msg);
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

  const smp = Array.from({ length: 1000 }, (_, i) =>
    L.sampleLearningCase(`turn:${i}`, "completed"),
  );
  const hits = smp.filter(Boolean).length;
  expect([hits > 150 && hits < 250, smp]).toEqual([
    true,
    Array.from({ length: 1000 }, (_, i) => L.sampleLearningCase(`turn:${i}`, "completed")),
  ]);
  for (const st of ["failed", "interrupted", "unknown"] as const)
    expect(L.sampleLearningCase("a", st)).toBe(true);
  expect(L.sampleLearningCase("a", "completed", ["skipped-checks"])).toBe(true);

  const now = Date.parse("2026-10-26T12:00:00Z");
  const yg = { ...c0, settledAt: new Date(now).toISOString() };
  expect([
    L.learningBatchDue([], now),
    L.learningBatchDue([yg], now),
    L.learningBatchDue(Array(6).fill(yg), now),
    L.learningBatchDue([{ ...yg, settledAt: new Date(now - 86_400_000).toISOString() }], now),
  ]).toEqual([false, false, true, true]);

  const cmd = {
    commandId: uid(),
    projectId: uid(),
    scope: "project",
    developerOnly: false,
    cases: 3,
  };
  expect(L.learningReviewNowCommand.parse(cmd).kind).toBe("review-now");
  for (const b of [{ cases: 0 }, { cases: 7 }, { ownerId: uid() }])
    expect(() => L.learningReviewNowCommand.parse({ ...cmd, ...b })).toThrow();

  expect(
    L.learningPolicyCommand.parse({
      commandId: uid(),
      projectId: uid(),
      scope: "project",
      expectedVersion: 0,
      enabled: true,
    }).enabled,
  ).toBe(true);
});
