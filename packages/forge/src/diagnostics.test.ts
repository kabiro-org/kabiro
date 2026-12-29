import { expect, test } from "bun:test";
import { createForgejoClient } from "./forge";

const repo = { owner: "owned", name: "app" };
const sha = "a".repeat(40);
const sec = "owned-private-credential-123456789012345";
type Opts = {
  status?: string;
  jobStatus?: string;
  log?: string;
  logMissing?: boolean;
  pending?: boolean;
  noSteps?: boolean;
  step?: number;
  pageRange?: { body: string; range: string };
  logResponse?: Response;
};

function fx(o: Opts = {}) {
  const calls: string[] = [];
  const js = o.jobStatus ?? "failure";
  const job = {
    id: 8,
    run_id: 7,
    attempt: 2,
    name: "Checks",
    status: o.pending ? "running" : js,
    steps: o.noSteps
      ? []
      : [
          { number: 0, name: "Setup", status: o.step === 0 ? "failure" : "success" },
          { number: 1, name: "bun run test", status: o.step === 0 ? "skipped" : js },
          { number: 2, name: "Done", status: "success" },
        ],
  };
  const client = createForgejoClient({
    apiURL: "https://forge.invalid/api/v1/",
    token: sec,
    fetch: async (input) => {
      const url = new URL(String(input));
      const p = url.pathname;
      calls.push(p + url.search);
      if (p.endsWith("/runs/7"))
        return Response.json({
          id: 7,
          commit_sha: sha,
          workflow_id: "kabiro-verification.yml",
          event: "pull_request",
          status: o.status ?? "failure",
        });
      if (p.endsWith("/runs/7/jobs")) return Response.json([job]);
      if (p.endsWith("/jobs/8")) return Response.json(job);
      if (o.logResponse) return o.logResponse;
      if (o.pageRange)
        return new Response(o.pageRange.body, {
          status: 206,
          headers: { "content-range": o.pageRange.range },
        });
      if (o.log !== undefined) return new Response(o.log);
      return o.logMissing
        ? new Response(null, { status: 404 })
        : new Response(`Run bun run test\nExpected 200, received 500\nAPI_KEY=${sec}\n`);
    },
  });
  const evidence = async () => {
    const run = await client.getActionRun(repo, 7);
    if (!run) throw new Error("Missing fixture run");
    return client.readVerificationEvidence(repo, run, sha);
  };
  return { client, calls, evidence };
}

test("receipts, diagnosis, log tailing, paging, and sanitization", async () => {
  const ok = fx({ status: "success", jobStatus: "success" });
  const { receipt: rec } = await ok.evidence();
  expect([
    rec.complete,
    rec.status,
    rec.jobs[0]?.attempt,
    ok.calls.some((p) => p.endsWith("/logs")),
  ]).toEqual([true, "success", 2, false]);

  for (const o of [
    { noSteps: true },
    { pending: true },
    { status: "success", jobStatus: "failure" },
  ] satisfies Opts[])
    expect((await fx(o).evidence()).receipt.complete).toBe(false);

  const failed = fx();
  const { diagnosis: basic } = await failed.evidence();
  expect(failed.calls).toEqual([
    "/api/v1/repos/owned/app/actions/runs/7",
    "/api/v1/repos/owned/app/actions/runs/7/jobs",
    "/api/v1/repos/owned/app/actions/jobs/8",
    "/api/v1/repos/owned/app/actions/jobs/8/logs?attempt=2&step=1",
  ]);
  expect([
    basic?.kind,
    basic?.jobs[0]?.stepName,
    basic?.jobs[0]?.output?.includes("Expected 200"),
    JSON.stringify(basic).includes(sec),
  ]).toEqual(["check-failed", "bun run test", true, false]);

  const longLog = `${"2026-10-31T02:25:24Z ✔ ok Größe\n".repeat(400)}AssertionError: snapshot missing\nAPI_KEY=${sec}\n`;
  const { diagnosis: long } = await fx({ log: longLog }).evidence();
  const lo = long?.jobs[0]?.output ?? "";
  expect([
    long?.kind,
    lo.includes("snapshot missing"),
    lo.length <= 2400,
    JSON.stringify(long).includes(sec),
  ]).toEqual(["check-failed", true, true, false]);

  for (const [o, kind] of [
    [{ status: "cancelled" }, "cancelled"],
    [{ status: "skipped" }, "skipped"],
    [{ step: 0 }, "execution-failed"],
    [{ logMissing: true }, "unavailable"],
    [{ pending: true }, "pending"],
  ] as const)
    expect((await fx(o).evidence()).diagnosis?.kind).toBe(kind);

  const req = { jobID: 8, attempt: 2, step: 1, offset: 0 };
  expect(
    await fx({
      pageRange: { body: "next", range: "bytes 4096-4099/9000" },
    }).client.readVerificationLog(repo, { ...req, offset: 4096 }),
  ).toEqual({ output: "next", nextOffset: 4100 });

  const sanBody =
    '\u001b[31mfail\u001b[0m\nAuthorization: Bearer secret-bearer-tok\nhttps://u:pass1234@h/p\n{"secret":"private-val"}\nPASSWORD=hidden-pass\n';
  const san = await fx({
    pageRange: {
      body: sanBody,
      range: `bytes 0-${Buffer.byteLength(sanBody) - 1}/${Buffer.byteLength(sanBody)}`,
    },
  }).client.readVerificationLog(repo, req);
  expect([san.output.includes("fail"), san.nextOffset]).toEqual([true, null]);
  for (const bad of ["secret-bearer-tok", "u:pass1234", "private-val", "hidden-pass", "\u001b"])
    expect(san.output).not.toContain(bad);

  const errRes = new Response(
    new ReadableStream({
      start(c) {
        c.error(new Error("boom"));
      },
    }),
  );
  expect((await fx({ logResponse: errRes }).evidence()).diagnosis?.kind).toBe("unavailable");
});

test.each([
  { status: "success", jobStatus: "success" },
  { status: "cancelled" },
  { status: "skipped" },
  { step: 0 },
  { pending: true },
] satisfies Opts[])("non-failed-check evidence never fetches logs %#", async (options) => {
  const fixture = fx(options);
  await fixture.evidence();
  expect(fixture.calls.some((p) => p.includes("/logs"))).toBe(false);
  expect(fixture.calls).toHaveLength(3);
});

test.each(["commit", "workflow", "event"] as const)(
  "mismatched %s evidence performs no job or log reads",
  async (field) => {
    const fixture = fx();
    const run = await fixture.client.getActionRun(repo, 7);
    if (!run) throw new Error("Missing fixture run");
    const observed = await fixture.client.readVerificationEvidence(
      repo,
      {
        ...run,
        ...(field === "commit"
          ? { commitSha: "b".repeat(40) }
          : field === "workflow"
            ? { workflowID: "other.yml" }
            : { event: "push" }),
      },
      sha,
    );
    expect(observed.receipt).toMatchObject({ status: "unknown", complete: false, jobs: [] });
    expect(fixture.calls).toHaveLength(1);
  },
);
