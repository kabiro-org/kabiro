import { expect, test } from "bun:test";
import { createForgejoClient } from "./forge";

const repo = { owner: "owned", name: "app" };
const sha = "a".repeat(40);
const sec = "owned-private-credential-123456789012345";
type BKey = "logMissing" | "wrongCommit" | "pending" | "extraJobs" | "noSteps";
type Opts = Partial<Record<"status" | "jobStatus" | "log", string>> &
  Partial<Record<BKey, boolean>> & {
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
      if (p.endsWith("/runs/7")) {
        return Response.json({
          id: 7,
          commit_sha: o.wrongCommit ? "b".repeat(40) : sha,
          workflow_id: "kabiro-verification.yml",
          event: "pull_request",
          status: o.status ?? "failure",
        });
      }
      if (p.endsWith("/runs/7/jobs")) {
        const body = o.extraJobs
          ? Array.from({ length: 9 }, (_, i) => ({ ...job, id: i + 8 }))
          : [{ ...job }];
        return Response.json(body);
      }
      if (p.endsWith("/jobs/8")) return Response.json(job);
      expect([url.searchParams.get("attempt"), url.searchParams.get("step")]).toEqual(["2", "1"]);
      if (o.logResponse) return o.logResponse;
      if (o.pageRange)
        return new Response(o.pageRange.body, {
          status: 206,
          headers: { "content-range": o.pageRange.range },
        });
      if (o.log !== undefined) return new Response(o.log, { status: 200 });
      return o.logMissing
        ? new Response(null, { status: 404 })
        : new Response(`Run bun run test\nExpected 200, received 500\nAPI_KEY=${sec}\n`, {
            headers: { "content-type": "text/plain" },
          });
    },
  });
  return { client, calls };
}

test("receipts, diagnosis, bounded log tailing, paging, and sanitization", async () => {
  const ok = fx({ status: "success", jobStatus: "success" });
  const rec = await ok.client.observeVerification(repo, 7, sha);
  expect(rec).toMatchObject({
    commit: sha,
    runId: 7,
    complete: true,
    status: "success",
    changes: null,
  });
  expect([rec.jobs[0]?.attempt, ok.calls.some((p) => p.endsWith("/logs"))]).toEqual([2, false]);

  for (const o of [
    { wrongCommit: true },
    { noSteps: true },
    { extraJobs: true },
    { pending: true },
    { status: "success", jobStatus: "failure" },
  ] satisfies Opts[]) {
    const f = fx(o);
    expect([
      (await f.client.observeVerification(repo, 7, sha)).complete,
      f.calls.some((p) => p.endsWith("/logs")),
    ]).toEqual([false, false]);
  }

  const basic = await fx().client.diagnoseVerification(repo, 7, sha);
  expect([
    basic.kind,
    basic.jobs[0]?.stepName,
    basic.jobs[0]?.output?.includes("Expected 200, received 500"),
    JSON.stringify(basic).includes(sec),
  ]).toEqual(["check-failed", "bun run test", true, false]);

  const longLog =
    `${"2026-10-31T02:25:24Z ✔ ok Größe\n".repeat(400)}` +
    `2026-10-31T02:27:01Z AssertionError: required snapshot missing\nAPI_KEY=${sec}\n` +
    `2026-10-31T02:27:01Z expected true, received false\n`;
  const long = await fx({ log: longLog }).client.diagnoseVerification(repo, 7, sha);
  const lo = long.jobs[0]?.output ?? "";
  expect([
    long.kind,
    lo.includes("required snapshot missing"),
    lo.includes("expected true, received false"),
    lo.length <= 2400,
    JSON.stringify(long).includes(sec),
  ]).toEqual(["check-failed", true, true, true, false]);

  for (const status of ["cancelled", "skipped"] as const) {
    const f = fx({ status });
    expect([(await f.client.diagnoseVerification(repo, 7, sha)).kind, f.calls.length]).toEqual([
      status,
      1,
    ]);
  }
  for (const [o, kind] of [
    [{ step: 0 }, "execution-failed"],
    [{ logMissing: true }, "unavailable"],
    [{ wrongCommit: true }, "unavailable"],
    [{ pending: true }, "pending"],
  ] as const)
    expect((await fx(o).client.diagnoseVerification(repo, 7, sha)).kind).toBe(kind);

  const req = { runID: 7, commit: sha, jobID: 8, attempt: 2, step: 1, offset: 0 };
  const paged = fx({ pageRange: { body: "next page", range: "bytes 4096-4104/9000" } });
  expect(await paged.client.readVerificationLog(repo, { ...req, offset: 4096 })).toEqual({
    output: "next page",
    nextOffset: 4105,
  });
  expect(paged.calls).toEqual(["/api/v1/repos/owned/app/actions/jobs/8/logs"]);

  const sanBody =
    '\u001b[31mfail\u001b[0m\nAuthorization: Bearer opaque\nhttps://user:pass@host/p\n{"client_secret":"priv"}\nPASSWORD=hid\n-----BEGIN PRIVATE KEY-----\npk\n-----END PRIVATE KEY-----';
  const sanRes = await fx({
    pageRange: {
      body: sanBody,
      range: `bytes 0-${Buffer.byteLength(sanBody) - 1}/${Buffer.byteLength(sanBody)}`,
    },
  }).client.readVerificationLog(repo, req);
  expect(sanRes.output).toContain("fail");
  expect(sanRes.nextOffset).toBeNull();
  for (const v of ["opaque", "user:pass", '"priv"', "=hid", "\u001b", "pk"])
    expect(sanRes.output).not.toContain(v);

  const errStream = new Response(
    new ReadableStream({
      start(c) {
        c.error(new Error("transport interrupted"));
      },
    }),
  );
  expect(
    (await fx({ logResponse: errStream }).client.diagnoseVerification(repo, 7, sha)).kind,
  ).toBe("unavailable");
});

test("readVerificationDiagnostic caps streamed bytes at 2 MiB and cancels oversized logs", async () => {
  const chunkBytes = Buffer.from("2026-10-31T02:34:14Z ✔ ok\n".repeat(1024)); // ~26 KiB
  const totalSize = chunkBytes.length * 120; // > 3 MiB
  let emitted = 0;
  let cancelled = false;
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= 120) {
        controller.close();
        return;
      }
      index += 1;
      emitted += chunkBytes.length;
      controller.enqueue(chunkBytes);
    },
    cancel() {
      cancelled = true;
    },
  });
  const diagnosis = await fx({ logResponse: new Response(body) }).client.diagnoseVerification(
    repo,
    7,
    sha,
  );
  const output = diagnosis.jobs[0]?.output ?? "";
  expect(diagnosis.kind).toBe("check-failed");
  expect(output).toContain("Output truncated after 2097152 bytes");
  expect(output.length).toBeLessThanOrEqual(2400);
  expect(cancelled).toBe(true);
  expect(emitted).toBeLessThan(totalSize);
});
