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
  wrongCommit?: boolean;
  pending?: boolean;
  extraJobs?: boolean;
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
      calls.push(p);
      if (p.endsWith("/runs/7"))
        return Response.json({
          id: 7,
          commit_sha: o.wrongCommit ? "b".repeat(40) : sha,
          workflow_id: "kabiro-verification.yml",
          event: "pull_request",
          status: o.status ?? "failure",
        });
      if (p.endsWith("/runs/7/jobs"))
        return Response.json(
          o.extraJobs ? Array.from({ length: 9 }, (_, i) => ({ ...job, id: i + 8 })) : [job],
        );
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
  return { client, calls };
}

test("receipts, diagnosis, log tailing, paging, sanitization, and 2 MiB stream cap", async () => {
  const ok = fx({ status: "success", jobStatus: "success" });
  const rec = await ok.client.observeVerification(repo, 7, sha);
  expect([
    rec.complete,
    rec.status,
    rec.jobs[0]?.attempt,
    ok.calls.some((p) => p.endsWith("/logs")),
  ]).toEqual([true, "success", 2, false]);

  for (const o of [
    { wrongCommit: true },
    { noSteps: true },
    { extraJobs: true },
    { pending: true },
    { status: "success", jobStatus: "failure" },
  ] satisfies Opts[])
    expect((await fx(o).client.observeVerification(repo, 7, sha)).complete).toBe(false);

  const basic = await fx().client.diagnoseVerification(repo, 7, sha);
  expect([
    basic.kind,
    basic.jobs[0]?.stepName,
    basic.jobs[0]?.output?.includes("Expected 200"),
    JSON.stringify(basic).includes(sec),
  ]).toEqual(["check-failed", "bun run test", true, false]);

  const longLog = `${"2026-10-31T02:25:24Z ✔ ok Größe\n".repeat(400)}AssertionError: snapshot missing\nAPI_KEY=${sec}\n`;
  const long = await fx({ log: longLog }).client.diagnoseVerification(repo, 7, sha);
  const lo = long.jobs[0]?.output ?? "";
  expect([
    long.kind,
    lo.includes("snapshot missing"),
    lo.length <= 2400,
    JSON.stringify(long).includes(sec),
  ]).toEqual(["check-failed", true, true, false]);

  for (const [o, kind] of [
    [{ status: "cancelled" }, "cancelled"],
    [{ status: "skipped" }, "skipped"],
    [{ step: 0 }, "execution-failed"],
    [{ logMissing: true }, "unavailable"],
    [{ wrongCommit: true }, "unavailable"],
    [{ pending: true }, "pending"],
  ] as const)
    expect((await fx(o).client.diagnoseVerification(repo, 7, sha)).kind).toBe(kind);

  const req = { runID: 7, commit: sha, jobID: 8, attempt: 2, step: 1, offset: 0 };
  expect(
    await fx({
      pageRange: { body: "next", range: "bytes 4096-4099/9000" },
    }).client.readVerificationLog(repo, { ...req, offset: 4096 }),
  ).toEqual({ output: "next", nextOffset: 4100 });

  const sanBody =
    '\u001b[31mfail\u001b[0m\nAuthorization: Bearer opq\nhttps://u:p@h/p\n{"client_secret":"priv"}\nPASSWORD=hid\n-----BEGIN PRIVATE KEY-----\npk\n-----END PRIVATE KEY-----';
  const san = await fx({
    pageRange: {
      body: sanBody,
      range: `bytes 0-${Buffer.byteLength(sanBody) - 1}/${Buffer.byteLength(sanBody)}`,
    },
  }).client.readVerificationLog(repo, req);
  expect([san.output.includes("fail"), san.nextOffset]).toEqual([true, null]);
  for (const bad of ["opq", "u:p", '"priv"', "=hid", "\u001b", "pk"])
    expect(san.output).not.toContain(bad);

  const errRes = new Response(
    new ReadableStream({
      start(c) {
        c.error(new Error("boom"));
      },
    }),
  );
  expect((await fx({ logResponse: errRes }).client.diagnoseVerification(repo, 7, sha)).kind).toBe(
    "unavailable",
  );

  const chunk = Buffer.from("2026-10-31T02:34:14Z ✔ ok\n".repeat(1024));
  let [emitted, cancelled, i] = [0, false, 0];
  const big = new ReadableStream<Uint8Array>({
    pull(c) {
      if (++i > 120) return c.close();
      emitted += chunk.length;
      c.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const capped = await fx({ logResponse: new Response(big) }).client.diagnoseVerification(
    repo,
    7,
    sha,
  );
  const out = capped.jobs[0]?.output ?? "";
  expect([
    capped.kind,
    out.includes("Output truncated after 2097152 bytes"),
    out.length <= 2400,
    cancelled,
    emitted < chunk.length * 120,
  ]).toEqual(["check-failed", true, true, true, true]);
});
