import { expect, test } from "bun:test";
import * as C from "./candidate-review";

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
const proposal = C.candidateReviewResultInput.parse({
  ...baseRes,
  verdict: "changes-requested",
  findings: [
    { severity: "blocking", title: "Defect", explanation: "Claim.", reproduction: "Input." },
    { severity: "advisory", title: "Naming", explanation: "Pref.", reproduction: "Read." },
  ],
});
const mkChk = (status: "confirmed" | "dismissed" | "unresolved") =>
  C.findingCheckResultInput.parse({
    summary: `Claim ${status}.`,
    checks: [{ finding: 1, status, evidence: "Guard.", evidenceIds: ["source:string:guard"] }],
  });

test("candidate review instructions, tools, calls, refs, and verdict invariants", () => {
  const vid = crypto.randomUUID();
  const base = { commitSHA: "d".repeat(40), baseSHA: "a".repeat(40), verificationID: vid };
  has(C.candidateReviewInstructions({ ...base, specification: "Run checks." }), [
    `Successful protected Forgejo Verification ${vid}`,
    "Inspect the immutable protected workflow",
    "do not claim you ran those commands",
    "CI alone",
    "exercise the declared App",
    "no shell",
    "Group duplicate symptoms under their shared cause",
    "Do not repeat the full specification",
  ]);
  const tool = (n: string) => C.candidateReviewToolCatalogue.find((t) => t.name === n);
  has(tool("review_finding_report")?.description ?? "", [
    "Do not cite review_files inventory IDs",
    "even beside valid references",
  ]);
  expect(tool("review_read")?.inputSchema.required).toEqual(["path"]);
  has(C.findingCheckInstructions({ ...base, specification: "Approved.", proposal }), [
    "Do not cite review_files inventory IDs",
    "already observed App actions need not be repeated",
    "rechecked criterion",
    "Try to disprove",
    "Do not repeat the full review",
    "original one-based position",
    "source-level argument",
    "own evidence",
  ]);
  expect(C.candidateReviewPermissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
  expect(
    C.candidateReviewPermissions.slice(1).every((r) => r.action.startsWith("kabiro_browser_")),
  ).toBe(true);
  expect(C.reviewNeedsBrowser(["src/server.ts", "test/server.test.ts"])).toBe(false);
  for (const p of "src/app.tsx styles/main.css index.html App.vue".split(" "))
    expect(C.reviewNeedsBrowser([p])).toBe(true);

  expect(
    C.candidateReviewCallInput.parse({ name: "review_execution", arguments: {} }),
  ).toMatchObject({
    arguments: { section: "receipts", session: 0, offset: 0, inputOffset: 0 },
  });
  expect(
    cOk("review_execution", {
      section: "actions",
      session: 1,
      cursor: "x",
      action: 2,
      inputOffset: 8000,
    }),
  ).toBe(true);
  expect(cOk("review_execution", { section: "inventory", session: 1, cursor: "x" })).toBe(true);
  const badEx = [
    { sessionID: "x" },
    { runtimeID: crypto.randomUUID() },
    { section: "actions", session: -1 },
    { section: "actions", cursor: "" },
    { section: "actions", offset: 1.5 },
    { section: "actions", inputOffset: 8000 },
    { section: "actions", action: 1, offset: 12 },
    { section: "receipts", cursor: "c" },
    { section: "receipts", action: 1 },
    { section: "receipts", session: 1 },
    { section: "inventory", action: 1 },
    { section: "inventory", offset: 12 },
    { section: "inventory", inputOffset: 8000 },
  ];
  for (const a of badEx) expect(cOk("review_execution", a)).toBe(false);
  for (const n of "shell subagent edit write eval".split(" ")) expect(cOk(n, {})).toBe(false);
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

  expect(C.checkedReviewResult(proposal, mkChk("confirmed")).verdict).toBe("changes-requested");
  const dis = C.checkedReviewResult(proposal, mkChk("dismissed"));
  expect([dis.verdict, dis.findings.map((f) => f.title)]).toEqual(["passed", ["Naming"]]);
  expect([
    C.checkedReviewResult(proposal, mkChk("unresolved")).verdict,
    proposal.findings[0]?.explanation,
  ]).toEqual(["incomplete", "Claim."]);

  const c = mkChk("dismissed");
  const badC = [
    { checks: [] },
    { checks: [...c.checks, ...c.checks] },
    { checks: c.checks.map((i) => ({ ...i, finding: 2 })) },
    { checks: c.checks.map((i) => ({ ...i, finding: 3 })) },
    { criteria: [{ criterion: 1, status: "passed" as const, evidence: "x", evidenceIds: [] }] },
  ];
  for (const ch of badC) expect(() => C.checkedReviewResult(proposal, { ...c, ...ch })).toThrow();

  const failP = {
    ...proposal,
    criteria: [{ criterion: 1, status: "failed" as const, evidence: "x" }],
  };
  expect(C.checkedReviewResult(failP, c).verdict).toBe("incomplete");
  const rech = C.findingCheckResultInput.parse({
    ...c,
    criteria: [
      { criterion: 1, status: "passed", evidence: "ok", evidenceIds: ["source:string:g"] },
    ],
  });
  expect(C.checkedReviewResult(failP, rech).verdict).toBe("passed");
  expect(C.checkedReviewResult({ ...failP, ui: "unverified" }, rech).verdict).toBe("incomplete");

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
