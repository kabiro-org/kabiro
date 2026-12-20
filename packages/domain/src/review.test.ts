import { expect, test } from "bun:test";
import * as B from "./agent-execution";
import * as VE from "./agent-execution";
import * as C from "./review";
import * as VR from "./review";

const cOk = (name: string, a: unknown) =>
  C.candidateReviewCallInput.safeParse({ name, arguments: a }).success;

const rOk = (v: unknown) => C.candidateReviewResultInput.safeParse(v).success;

const has = (t: string, ps: string[]) => {
  for (const s of ps) expect(t).toContain(s);
};

const baseRes = {
  verdict: "passed",
  summary: "Works.",
  criteria: [{ criterion: 1, status: "passed", evidence: "Observed." }],
  findings: [],
  ui: "not-applicable",
};

test("candidate review instructions, tools, calls, refs, and verdict invariants", () => {
  const vid = crypto.randomUUID();
  const base = { commitSHA: "d".repeat(40), baseSHA: "a".repeat(40), verificationID: vid };
  const instructions = C.candidateReviewInstructions({ ...base, specification: "Run checks." });
  has(instructions, [
    `Successful protected Forgejo Verification ${vid}`,
    "Inspect the immutable protected workflow",
    "rather than claiming you ran commands",
    "CI alone",
    "exercise the declared App",
    "review_scenario and review_scenario_result",
    "no shell",
    "Group duplicate symptoms under their shared cause",
    "no repeated specification",
  ]);
  expect(instructions.split(/\s+/).length).toBeLessThan(500);
  const tool = (n: string) => C.candidateReviewToolCatalogue.find((t) => t.name === n);
  expect(tool("review_execution")).toBeUndefined();
  expect(tool("review_finding_report")).toBeUndefined();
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
  expect(C.candidateReviewPermissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
  expect(
    C.candidateReviewPermissions.slice(1).every((r) => r.action.startsWith("kabiro_browser_")),
  ).toBe(true);
  expect(
    C.candidateReviewPermissions.some((r) => r.action === "kabiro_browser_review_scenario"),
  ).toBe(true);
  expect(
    C.candidateReviewPermissions.some((r) => r.action === "kabiro_browser_review_scenario_result"),
  ).toBe(true);
  expect(
    cOk("review_scenario", {
      id: "empty-form",
      title: "Empty form shows validation error",
      category: "error",
      criterion: 1,
      expected: "Shows inline validation message",
    }),
  ).toBe(true);
  expect(
    cOk("review_scenario", {
      id: "Bad ID!",
      title: "Invalid",
      category: "error",
      criterion: 1,
      expected: "Fails schema",
    }),
  ).toBe(false);
  expect(
    cOk("review_scenario_result", {
      id: "empty-form",
      status: "passed",
      observed: "Validation message rendered.",
    }),
  ).toBe(true);
  expect(C.reviewNeedsBrowser(["src/server.ts", "test/server.test.ts"])).toBe(false);
  for (const p of "src/app.tsx styles/main.css index.html App.vue".split(" "))
    expect(C.reviewNeedsBrowser([p])).toBe(true);

  for (const n of "review_execution review_finding_report shell subagent edit write eval".split(
    " ",
  ))
    expect(cOk(n, {})).toBe(false);
  for (const path of ["../secrets", "/etc/passwd", "src/../s", "src\\s", "src/\0"])
    expect(cOk("review_read", { path })).toBe(false);

  const sha = "9b2bfe41945557d6e0a260d91090579d7504e3f5";
  const refs = [
    ["review_read", "revision"],
    ["review_search", "revision"],
    ["review_diff", "comparison"],
    ["review_files", "comparison"],
  ] as const;
  for (const [n, f] of refs) {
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

  expect(rOk(baseRes)).toBe(true);
  const badR = [
    { criteria: [{ criterion: 1, status: "unverified", evidence: "x" }] },
    { criteria: [...baseRes.criteria, ...baseRes.criteria] },
    { ui: "unverified" },
    { findings: [{ severity: "blocking", title: "B", explanation: "x", reproduction: "y" }] },
    { verdict: "changes-requested" },
  ];
  for (const ch of badR) expect(rOk({ ...baseRes, ...ch })).toBe(false);
});

const uid = () => crypto.randomUUID();

const aOk = (annotation: unknown) =>
  VR.feedbackCreateInput.safeParse({ commandId: uid(), kind: "comment", body: "x", annotation })
    .success;

const bOk = (name: string, a: unknown) =>
  B.buildBrowserCallInput.safeParse({ name, arguments: a }).success;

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
    VR.feedbackCreateInput.parse({ commandId: uid(), kind: "comment", body: "x", annotation: anc })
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
  expect(
    VR.feedbackCreateInput.parse({ commandId: uid(), kind: "comment", body: "x" }).annotation,
  ).toBeUndefined();

  const th: VR.ReviewFeedback = {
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
  const pend = { ...th, id: uid(), correctionState: "pending" as const };
  const ret = { ...th, id: uid(), correctionState: "retry" as const };
  const all: VR.ReviewFeedback[] = [
    th,
    pend,
    ret,
    { ...th, kind: "comment" },
    { ...th, state: "resolved" },
    { ...th, state: "implemented" },
    { ...th, correctionState: "running" },
    { ...th, correctionState: "sent" },
  ];
  expect(VR.pendingReviewThreads(all)).toEqual([th, pend, ret]);

  const ins = B.buildBrowserInstructions("turn");
  for (const s of [
    "primaryApp is always the browser channel app",
    "other declared Apps use app-<App ID>",
    "primaryApp web must be opened as app, not web",
    "kabiro_browser_browser_open",
    "Inspect the image directly",
    "Never repeat an unconfirmed UI mutation",
    "browser_http_observations",
    "browser_resize {width,height}",
    "browser_press_key {key}",
  ])
    expect(ins).toContain(s);
  expect(ins).not.toMatch(/browser-client|270000/);

  expect([
    bOk("browser_http_observations", {}),
    bOk("browser_http_observations", { after: 12 }),
  ]).toEqual([true, true]);
  for (const a of [
    { after: -1 },
    { after: 1.5 },
    { after: Number.MAX_SAFE_INTEGER + 1 },
    { url: "http://x/" },
    { app: "x" },
    { headers: { a: "s" } },
    { method: "POST" },
  ])
    expect(bOk("browser_http_observations", a)).toBe(false);
  expect(bOk("browser_resize", { width: 390, height: 720 })).toBe(true);
  for (const key of ["Tab", "Shift+Tab", "Enter"])
    expect(bOk("browser_press_key", { key })).toBe(true);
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
    bOk("browser_press_key", { key: "Control+L" }),
    bOk("browser_press_key", { key: "Enter", text: "x" }),
    bOk("browser_click", { uid: "@e1" }),
    bOk("browser_click", { uid: "e12" }),
    bOk("browser_click", { uid: "1_12" }),
  ]).toEqual([false, false, true, true, false]);

  const sha = "b".repeat(40);
  const bf = [
    { path: "test/p.test.ts", sha: "1" },
    { path: "src/u.test.ts", sha: "2" },
    { path: "package.json", sha: "3" },
    { path: "src/a.ts", sha: "4" },
  ];
  expect(VE.verificationChangeScope(sha, bf, bf)).toEqual({
    baseCommit: sha,
    tests: false,
    ci: false,
    removedTests: false,
  });
  const af = bf.slice(1).map((f) => (f.path === "package.json" ? { ...f, sha: "n" } : f));
  expect(VE.verificationChangeScope(sha, bf, af)).toEqual({
    baseCommit: sha,
    tests: true,
    ci: true,
    removedTests: true,
  });
  for (const path of ".forgejo/workflows/t.yml scripts/testing/l.ts playwright.config.ts tsconfig.app.json services/rc/go.mod".split(
    " ",
  ))
    expect(VE.verificationChangeScope(sha, [], [{ path, sha: "n" }]).ci).toBe(true);
  expect([
    VE.verificationChangeScope(sha, [], [{ path: "services/rc/main_test.go", sha: "n" }]).tests,
    VE.verificationChangeScope(sha, [], [{ path: "src/contest.ts", sha: "n" }]).tests,
  ]).toEqual([true, false]);
  expect(
    VE.verificationChangeScopeFromFiles(sha, [
      { path: "src/u.test.ts", status: "deleted" },
      { path: "package.json", status: "modified" },
    ]),
  ).toEqual({ baseCommit: sha, tests: true, ci: true, removedTests: true });
});
