import { expect, test } from "bun:test";
import { fixtureValue } from "../../../../test/fixtures/value";
import { verificationReceipt } from "../../../../test/fixtures/verification";
import * as B from "./browser-tools";
import * as D from "./desktop-tools";
import * as TR from "./terminal-replay";
import * as VE from "./verification";
import * as VR from "./visual-review";

const uid = () => crypto.randomUUID();
const aOk = (v: unknown) => VR.annotationInput.safeParse(v).success;
const bOk = (name: string, a: unknown) =>
  B.buildBrowserCallInput.safeParse({ name, arguments: a }).success;
const dOk = (name: string, a: unknown) =>
  D.desktopCallInput.safeParse({ name, arguments: a }).success;

test("visual review, asciicast v2 replay, browser/desktop tools, and verification scope", () => {
  const anc = {
    source: "preview" as const,
    attemptId: uid(),
    documentId: uid(),
    page: "/p",
    selector: "#n",
    element: "input",
    region: { x: 0.2, y: 0.3, width: 0.3, height: 0.04 },
  };
  expect(VR.annotationInput.parse(anc)).toEqual(anc);
  expect([
    aOk({ source: "preview", page: "/p" }),
    aOk({ ...anc, region: { x: 0.9, y: 0, width: 0.5, height: 0.1 } }),
    aOk({ ...anc, selector: "x".repeat(1001) }),
    aOk({ source: "recording", page: "/f", timestampMs: 1000 }),
    aOk({ source: "recording", page: "/f", mediaId: uid() }),
    aOk({ source: "recording", page: "/f", mediaId: uid(), timestampMs: 1000 }),
    aOk({
      source: "terminal",
      page: "T",
      recordingId: uid(),
      timestampMs: 2400,
      excerpt: "400",
      scenarioId: "s",
    }),
    aOk({ source: "terminal", page: "T", timestampMs: 1000 }),
    aOk({ source: "terminal", page: "T", recordingId: uid(), timestampMs: -5 }),
  ]).toEqual([false, false, false, false, false, true, true, false, false]);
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

  for (const [format, vnc] of [
    ["video", uid()],
    ["terminal", null],
    [undefined, undefined],
  ] as const) {
    const rec = {
      id: uid(),
      state: "complete" as const,
      commitSha: "a".repeat(40),
      durationMs: 4200,
      reason: null,
      ...(format !== undefined ? { format } : {}),
      ...(vnc !== undefined ? { liveVncSessionId: vnc } : {}),
    };
    const p = VR.visualReviewSchema.parse({ feedback: [], recording: rec, scenarios: [] });
    expect([p.recording?.format, p.recording?.liveVncSessionId]).toEqual([format, vnc]);
  }

  const raw = TR.encodeTerminalCast({ version: 2, width: 100, height: 30, title: "API QA" }, [
    { timeMs: 0, kind: "o", data: "$ curl -i /api/health\r\n" },
    { timeMs: 650, kind: "o", data: "\x1b[1;32mHTTP/1.1 200 OK\x1b[0m\r\n" },
    { timeMs: 1200, kind: "o", data: '{"ok":true}\r\n' },
  ]);
  const parsed = TR.validateTerminalCastBytes(new TextEncoder().encode(raw));
  expect([parsed.durationMs, parsed.events.length]).toEqual([1200, 3]);
  const mid = TR.terminalLinesAt(parsed, 700);
  expect(mid.map((l) => l.plain)).toEqual(["$ curl -i /api/health", "HTTP/1.1 200 OK", ""]);
  expect(mid[1]?.spans[0]).toEqual({ text: "HTTP/1.1 200 OK", fg: "green", bold: true });
  expect(TR.terminalExcerptAt(parsed, 1200, 2)).toBe('HTTP/1.1 200 OK\n{"ok":true}');
  const h = '{"version":2,"width":80,"height":24}\n';
  for (const bad of [
    "",
    "{x",
    '{"version":1,"width":80,"height":24}\n',
    `${h}[0.1,"z","x"]\n`,
    `${h}[-1,"o","x"]\n`,
  ])
    expect(() => TR.parseTerminalCast(bad)).toThrow();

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
  ]).toEqual([false, false]);

  const dk: [string, unknown, boolean][] = [
    ["desktop_snapshot", {}, true],
    ["desktop_click", { ref: "@s1a2b3:e8" }, true],
    ["desktop_click", { x: 120, y: 240 }, true],
    ["desktop_click", {}, false],
    ["desktop_click", { ref: "@e8" }, false],
    ["desktop_shell", { command: "bun test" }, true],
    ["desktop_shell", { command: "   " }, false],
    ["desktop_shell", { command: "ls", timeoutMs: 999999 }, false],
  ];
  for (const [n, a, ok] of dk) expect(dOk(n, a)).toBe(ok);
  expect<string[]>(D.desktopToolCatalogue.map((t) => t.name)).toEqual(
    "snapshot click type press_key scroll screenshot launch shell"
      .split(" ")
      .map((s) => `desktop_${s}`),
  );
  const dIns = D.desktopQaInstructions("t1");
  for (const s of ["agent-desktop", "visible X11 cursor", "desktop_shell"])
    expect(dIns).toContain(s);

  const sha = "b".repeat(40);
  expect(VE.verificationReviewReasons(verificationReceipt(sha), sha)).toEqual([]);
  for (const r of [null, {}, verificationReceipt("c".repeat(40))])
    expect(VE.verificationReviewReasons(r, sha)).toEqual(["missing-verification-evidence"]);
  const rec = verificationReceipt(sha);
  rec.complete = false;
  const job = fixtureValue(rec.jobs[0], "job");
  job.attempt = 2;
  fixtureValue(job.steps[0], "step").status = "skipped";
  Object.assign(fixtureValue(rec.changes, "ch"), { tests: true, ci: true });
  expect(VE.verificationReviewReasons(rec, sha)).toEqual(
    "incomplete-verification-evidence skipped-checks retried-checks test-changes ci-changes".split(
      " ",
    ),
  );
  expect(VE.verificationReviewReasons({ ...rec, changes: null }, sha)).toContain(
    "incomplete-verification-evidence",
  );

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
});
