import { expect, test } from "bun:test";
import * as AE from "./agent-execution";
import * as R from "./review";

const uid = () => crypto.randomUUID();
const cOk = (name: string, a: unknown) =>
  R.candidateReviewCallInput.safeParse({ name, arguments: a }).success;
const rOk = (v: unknown) => R.candidateReviewResultInput.safeParse(v).success;
const aOk = (annotation: unknown) =>
  R.feedbackCreateInput.safeParse({ kind: "comment", body: "x", annotation }).success;

test("candidate review permission allowlist, path/ref injection rejection, and verdict invariants", () => {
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

  const baseRes = {
    verdict: "passed",
    summary: "Works.",
    criteria: [{ criterion: 1, status: "passed", evidence: "Observed." }],
    findings: [],
    ui: "not-applicable",
  };
  expect(rOk(baseRes)).toBe(true);
  for (const ch of [
    { criteria: [{ criterion: 1, status: "unverified", evidence: "x" }] },
    { criteria: [...baseRes.criteria, ...baseRes.criteria] },
    { ui: "unverified" },
    { findings: [{ severity: "blocking", title: "B", explanation: "x", reproduction: "y" }] },
    { verdict: "changes-requested" },
  ])
    expect(rOk({ ...baseRes, ...ch })).toBe(false);
});

test("visual feedback bounds, pending review threads, and verification CI/test scope", () => {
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
    aOk({ source: "recording", page: "/f", mediaId: uid(), timestampMs: 1000 }),
    aOk({ source: "recording", page: "/f", timestampMs: 1000 }),
    aOk({ source: "code", path: "src/app.ts", line: 42 }),
    aOk({ source: "code", path: "src/app.ts" }),
    aOk({ source: "code", path: "../secrets" }),
  ]).toEqual([true, false, false, true, false, true, true, false]);

  const th: R.ReviewFeedback = {
    id: uid(),
    kind: "thread",
    state: "open",
    authorId: "a",
    author: "M",
    commitSha: "d".repeat(40),
    annotation: null,
    createdAt: new Date().toISOString(),
    messages: [],
  };
  expect(
    R.pendingReviewThreads([th, { ...th, kind: "comment" }, { ...th, state: "resolved" }]),
  ).toEqual([th]);

  const sha = "b".repeat(40);
  expect(
    AE.verificationChangeScopeFromFiles(sha, [
      { path: "src/u.test.ts", status: "deleted" },
      { path: ".forgejo/workflows/t.yml", status: "modified" },
    ]),
  ).toEqual({ baseCommit: sha, tests: true, ci: true, removedTests: true });
  expect(
    AE.verificationChangeScopeFromFiles(sha, [{ path: "src/contest.ts", status: "added" }]),
  ).toEqual({
    baseCommit: sha,
    tests: false,
    ci: false,
    removedTests: false,
  });
});
