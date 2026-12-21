import { expect, test } from "bun:test";
import * as AE from "./agent-execution";
import * as R from "./review";

const uid = () => crypto.randomUUID();
const cOk = (name: string, a: unknown) =>
  R.candidateReviewCallInput.safeParse({ name, arguments: a }).success;
const rOk = (v: unknown) => R.candidateReviewResultInput.safeParse(v).success;
const aOk = (annotation: unknown) =>
  R.feedbackCreateInput.safeParse({ commandId: uid(), kind: "comment", body: "x", annotation })
    .success;
const bOk = (name: string, a: unknown) =>
  AE.buildBrowserCallInput.safeParse({ name, arguments: a }).success;

test("candidate review instructions, tools, calls, refs, and verdict invariants", () => {
  const vid = uid();
  const ins = R.candidateReviewInstructions({
    commitSHA: "d".repeat(40),
    baseSHA: "a".repeat(40),
    verificationID: vid,
    specification: "Run checks.",
  });
  for (const s of [
    "CI checks have already passed for this commit",
    "Inspect the workflow file",
    "CI alone",
    "review_scenario and review_scenario_result",
    "no shell",
    "root cause",
    "Never mention internal UUIDs",
  ])
    expect(ins).toContain(s);
  expect(ins).not.toContain(vid);
  expect(ins).not.toContain("Protected Forgejo Verification");
  expect(ins.split(/\s+/).length).toBeLessThan(500);

  const tool = (n: string) => R.candidateReviewToolCatalogue.find((t) => t.name === n);
  expect([tool("review_execution"), tool("review_finding_report")]).toEqual([undefined, undefined]);
  expect(tool("review_scenario")?.inputSchema.required).toEqual([
    "id",
    "title",
    "category",
    "criterion",
    "expected",
  ]);
  expect(tool("review_scenario_result")?.inputSchema.required).toEqual([
    "id",
    "status",
    "observed",
  ]);
  expect(tool("review_read")?.inputSchema.required).toEqual(["path"]);
  expect(R.candidateReviewPermissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
  expect(
    R.candidateReviewPermissions.slice(1).every((r) => r.action.startsWith("kabiro_browser_")),
  ).toBe(true);

  expect([
    cOk("review_scenario", {
      id: "empty-form",
      title: "Empty form",
      category: "error",
      criterion: 1,
      expected: "Error",
    }),
    cOk("review_scenario", {
      id: "Bad ID!",
      title: "X",
      category: "error",
      criterion: 1,
      expected: "X",
    }),
    cOk("review_scenario_result", { id: "empty-form", status: "passed", observed: "Shown." }),
  ]).toEqual([true, false, true]);
  for (const n of "review_execution review_finding_report shell subagent edit write eval".split(
    " ",
  ))
    expect(cOk(n, {})).toBe(false);
  for (const path of ["../secrets", "/etc/passwd", "src/../s", "src\\s", "src/\0"])
    expect(cOk("review_read", { path })).toBe(false);

  const sha = "9b2bfe41945557d6e0a260d91090579d7504e3f5";
  for (const [n, f] of [
    ["review_read", "revision"],
    ["review_search", "revision"],
    ["review_diff", "comparison"],
    ["review_files", "comparison"],
  ] as const) {
    const mk = (v: string) => ({
      ...(n === "review_read" || n === "review_diff" ? { path: "src/sum.ts" } : {}),
      ...(n === "review_search" ? { query: "sum" } : {}),
      [f]: v,
    });
    expect(cOk(n, mk(sha))).toBe(true);
    for (const bad of ["main", "HEAD", sha.slice(0, 7), `${sha}~1`, `${sha}:src`, `../${sha}`])
      expect(cOk(n, mk(bad))).toBe(false);
    expect(cOk(n, { ...mk(sha), repository: "other/repo" })).toBe(false);
  }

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

test("visual review, browser tools, and verification scope", () => {
  const anc = {
    source: "preview" as const,
    attemptId: uid(),
    documentId: uid(),
    page: "/p",
    selector: "#n",
    element: "input",
    region: { x: 0.2, y: 0.3, width: 0.3, height: 0.04 },
  };
  expect(
    R.feedbackCreateInput.parse({ commandId: uid(), kind: "comment", body: "x", annotation: anc })
      .annotation,
  ).toEqual(anc);
  expect([
    aOk({ source: "preview", page: "/p" }),
    aOk({ ...anc, region: { x: 0.9, y: 0, width: 0.5, height: 0.1 } }),
    aOk({ ...anc, selector: "x".repeat(1001) }),
    aOk({ source: "recording", page: "/f", timestampMs: 1000 }),
    aOk({ source: "recording", page: "/f", mediaId: uid() }),
    aOk({ source: "recording", page: "/f", mediaId: uid(), timestampMs: 1000 }),
  ]).toEqual([false, false, false, false, false, true]);

  const th: R.ReviewFeedback = {
    id: uid(),
    kind: "thread",
    state: "open",
    version: 1,
    authorId: "a",
    author: "M",
    commitSha: "d".repeat(40),
    annotation: null,
    createdAt: new Date().toISOString(),
    messages: [],
  };
  const [pend, ret] = [
    { ...th, id: uid(), correctionState: "pending" as const },
    { ...th, id: uid(), correctionState: "retry" as const },
  ];
  expect(
    R.pendingReviewThreads([
      th,
      pend,
      ret,
      { ...th, kind: "comment" },
      { ...th, state: "resolved" },
      { ...th, state: "implemented" },
      { ...th, correctionState: "running" },
      { ...th, correctionState: "sent" },
    ]),
  ).toEqual([th, pend, ret]);

  const ins = AE.buildBrowserInstructions("turn");
  for (const s of [
    "primaryApp is always the browser channel app",
    "kabiro_browser_browser_open",
    "browser_http_observations",
    "browser_resize {width,height}",
    "browser_press_key {key}",
  ])
    expect(ins).toContain(s);
  expect(ins).not.toMatch(/browser-client|270000/);

  expect([
    bOk("browser_http_observations", {}),
    bOk("browser_http_observations", { after: 12 }),
    bOk("browser_resize", { width: 390, height: 720 }),
  ]).toEqual([true, true, true]);
  for (const a of [
    { after: -1 },
    { after: 1.5 },
    { after: Number.MAX_SAFE_INTEGER + 1 },
    { url: "http://x/" },
    { method: "POST" },
  ])
    expect(bOk("browser_http_observations", a)).toBe(false);
  for (const a of [
    { width: 319, height: 720 },
    { width: 1281, height: 720 },
    { width: 390, height: 721 },
    { width: 390, height: 0 },
    { width: 390.5, height: 720 },
    { width: 390, height: 720, pageId: 2 },
  ])
    expect(bOk("browser_resize", a)).toBe(false);
  expect([
    bOk("browser_press_key", { key: "Tab" }),
    bOk("browser_press_key", { key: "Control+L" }),
    bOk("browser_press_key", { key: "Enter", text: "x" }),
    bOk("browser_click", { uid: "@e1" }),
    bOk("browser_click", { uid: "1_12" }),
  ]).toEqual([true, false, false, true, false]);

  const sha = "b".repeat(40);
  for (const path of ".forgejo/workflows/t.yml scripts/testing/l.ts playwright.config.ts tsconfig.app.json services/rc/go.mod".split(
    " ",
  ))
    expect(AE.verificationChangeScopeFromFiles(sha, [{ path, status: "added" }]).ci).toBe(true);
  expect([
    AE.verificationChangeScopeFromFiles(sha, [
      { path: "services/rc/main_test.go", status: "added" },
    ]).tests,
    AE.verificationChangeScopeFromFiles(sha, [{ path: "src/contest.ts", status: "added" }]).tests,
    AE.verificationChangeScopeFromFiles(sha, [
      { path: "src/u.test.ts", status: "deleted" },
      { path: "package.json", status: "modified" },
    ]),
  ]).toEqual([true, false, { baseCommit: sha, tests: true, ci: true, removedTests: true }]);
});
