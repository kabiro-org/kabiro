import { expect, test } from "bun:test";
import {
  calibrationCases,
  calibrationPassed,
} from "../../../../apps/kabiro/src/agents/learning/calibration";
import { calibratedResult } from "../../../../test/fixtures/learning";
import {
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../../../../test/fixtures/learning-comparison";
import { fixtureValue } from "../../../../test/fixtures/value";
import * as L from "./learning";
import * as LC from "./learning-comparison";

const uid = () => crypto.randomUUID();
const mod = <T>(v: T, fn: (c: T) => void): T => {
  const c = structuredClone(v);
  fn(c);
  return c;
};

test("learning edits, calibration, reviewer bounds, sampling, batching, and comparisons", () => {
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

  const cases = structuredClone(calibrationCases);
  const c0 = fixtureValue(cases[0], "c0");
  c0.targets = [
    { target, evidenceId: "healthy:source", text: "Start\n  foo\nEnd", truncated: false },
  ];
  const res = calibratedResult();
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

  const cal = L.validateLearningResult(calibratedResult(), calibrationCases);
  expect(calibrationPassed(cal)).toBe(true);
  for (let i = 0; i < cal.cases.length; i++) {
    const m = mod(cal, (r) => {
      const it = fixtureValue(r.cases[i], "ci");
      it.fulfillment = it.fulfillment === "problem" ? "supported" : "problem";
    });
    expect(calibrationPassed(m)).toBe(false);
  }
  for (const it of cal.cases.filter((c) => c.verification !== "unknown"))
    expect(
      calibrationPassed(
        mod(cal, (r) => {
          fixtureValue(
            r.cases.find((v) => v.caseId === it.caseId),
            it.caseId,
          ).verification = "unknown";
        }),
      ),
    ).toBe(false);

  const badVal = (fn: (r: L.LearningResult) => void, msg: string) =>
    expect(() => L.validateLearningResult(mod(calibratedResult(), fn), calibrationCases)).toThrow(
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
      caseIds: ["calibration:healthy"],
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
  const yg = { ...fixtureValue(calibrationCases[0], "c0"), settledAt: new Date(now).toISOString() };
  expect([
    L.learningBatchDue([], now),
    L.learningBatchDue([yg], now),
    L.learningBatchDue(Array(6).fill(yg), now),
    L.learningBatchDue([{ ...yg, settledAt: new Date(now - 86_400_000).toISOString() }], now),
  ]).toEqual([false, false, true, true]);

  const gen = "0ca311d7-90ad-4008-ade7-77ae942ff774";
  const leg = new RegExp(L.legacyWikiCallPattern);
  expect([
    leg.test(`wiki:${gen}:1f16234b-0f1a-4f3e-8a39-0f4ad1b1b3a0`),
    leg.test(`wiki:${gen}`),
    leg.test("turn:15094104-4bad-4eb8-afd9-4cddccf60be8"),
  ]).toEqual([true, false, false]);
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

  const t2 = {
    kind: "skill",
    id: uid(),
    revisionId: uid(),
    version: 1,
    field: "instructions",
  } as const;
  const e2: L.LearningEdit = { target: t2, before: comparisonBefore, after: comparisonAfter };
  const ex = comparisonExample(uid(), e2);
  const plan = LC.learningComparisonPlan.parse({
    edit: e2,
    baselineTarget: e2.target,
    before: comparisonBefore,
    after: comparisonAfter,
    cases: ex.cases,
    problemIds: ex.content.caseIds,
    controlId: fixtureValue(ex.cases[2], "c2").id,
    candidateFirst: true,
    activationVersion: 1,
  });
  const ans = { answers: ex.cases.map((c) => ({ caseId: c.id, body: "Replay." })) };
  const ev = LC.comparisonCases(plan, [ans, ans]);
  const passed: L.LearningResult = {
    cases: ev.map((item, i) => ({
      caseId: item.id,
      fulfillment: i === 3 || i === 4 ? "problem" : "supported",
      verification: "supported",
      rework: "unknown",
      explanation: "Observed.",
      evidenceIds: [fixtureValue(item.evidence.at(-1), "ev").id],
    })),
    findings: [],
    proposals: [],
  };
  const setC = (b: L.LearningResult, i: number, o: Partial<L.LearningResult["cases"][0]>) =>
    mod(b, (r) => Object.assign(fixtureValue(r.cases[i], "c"), o));

  expect(LC.comparisonPassed(plan, passed)).toBe(true);
  for (const i of [0, 1, 2, 5])
    expect(LC.comparisonPassed(plan, setC(passed, i, { fulfillment: "unknown" }))).toBe(false);
  expect(LC.comparisonPassed(plan, setC(passed, 3, { fulfillment: "supported" }))).toBe(false);

  const unk = mod(passed, (r) => {
    for (const c of r.cases) c.verification = "unknown";
  });
  expect([plan.verification, LC.comparisonPassed(plan, unk)]).toEqual(["text", true]);
  for (const i of [0, 1, 2])
    for (const fulfillment of ["unknown", "problem"] as const)
      expect(LC.comparisonPassed(plan, setC(unk, i, { fulfillment }))).toBe(false);
  expect([
    LC.comparisonPassed(plan, setC(unk, 1, { rework: "avoidable" })),
    LC.comparisonPassed(plan, setC(unk, 4, { fulfillment: "supported" })),
    LC.comparisonPassed(plan, setC(unk, 5, { fulfillment: "problem" })),
    LC.comparisonPassed(plan, setC(unk, 0, { verification: "problem" })),
  ]).toEqual([false, false, false, false]);

  const exec = { ...plan, verification: "executed" as const };
  expect(LC.comparisonPassed(exec, passed)).toBe(true);
  for (const i of [0, 1, 2, 5]) {
    const u = setC(passed, i, { verification: "unknown" });
    expect([LC.comparisonPassed(exec, u), LC.comparisonPassed(plan, u)]).toEqual([false, true]);
  }
  const { verification: _v, ...legacy } = plan;
  expect(LC.learningComparisonPlan.parse(legacy).verification).toBe("text");
  expect([
    ev.every((i) => i.targets.length === 0),
    ev.every((i) => i.evidence.filter((s) => s.kind === "outcome").length === 1),
    JSON.stringify(ev).includes(comparisonBefore),
  ]).toEqual([true, true, false]);
  const flipped = mod(passed, (r) => {
    for (const c of r.cases)
      c.caseId = c.caseId.replace(/replay:(0|1):/, (_, a) => `replay:${1 - Number(a)}:`);
  });
  expect(LC.comparisonPassed({ ...plan, candidateFirst: false }, flipped)).toBe(true);

  const src = fixtureValue(ex.cases[0], "c0");
  expect([
    LC.replayableCase(src),
    LC.replayableCase({ ...src, activity: "build" }),
    LC.replayableCase({ ...src, evidence: src.evidence.filter((e) => e.kind !== "artifact") }),
    LC.replayableCase({ ...src, evidence: src.evidence.map((e) => ({ ...e, truncated: true })) }),
  ]).toEqual([true, false, false, false]);
  expect(() =>
    LC.validateReplayAnswers(
      { answers: [ans.answers[0], ans.answers[0], ans.answers[2]] },
      ex.cases,
    ),
  ).toThrow("once");
});
