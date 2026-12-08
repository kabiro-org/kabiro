import { expect, test } from "bun:test";
import { readVerificationDiagnostic, sanitizeVerificationOutput } from "./diagnostic-output";
import { createForgejoClient } from "./forge";

const repo = { owner: "owned", name: "app" };
const sha = "a".repeat(40);
const sec = "owned-private-credential-123456789012345";
type BKey =
  | "logMissing"
  | "wrongCommit"
  | "wrongJob"
  | "pending"
  | "extraJobs"
  | "noSteps"
  | "nextPage"
  | "changedAttempt"
  | "lateAttempt";
type Opts = Partial<Record<"status" | "jobStatus" | "log", string>> &
  Partial<Record<BKey, boolean>> & {
    step?: number;
    pageRange?: { body: string; range: string };
  };

function fx(o: Opts = {}) {
  const calls: string[] = [];
  let lists = 0;
  const js = o.jobStatus ?? "failure";
  const job = {
    id: 8,
    run_id: o.wrongJob ? 99 : 7,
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
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const p = url.pathname;
      calls.push(p);
      if (p.endsWith("/runs/7")) {
        const c = o.wrongCommit ? "b".repeat(40) : sha;
        return Response.json({
          id: 7,
          commit_sha: c,
          workflow_id: "kabiro-verification.yml",
          event: "pull_request",
          status: o.status ?? "failure",
        });
      }
      if (p.endsWith("/runs/7/jobs")) {
        lists++;
        const body = o.extraJobs
          ? Array.from({ length: 9 }, (_, i) => ({ ...job, id: i + 8 }))
          : [{ ...job, ...(o.lateAttempt && lists > 1 ? { attempt: 3 } : {}) }];
        const headers: Record<string, string> = o.nextPage
          ? { link: '<https://forge.invalid/next>; rel="next"' }
          : {};
        return Response.json(body, { headers });
      }
      if (p.endsWith("/jobs/8"))
        return Response.json({ ...job, ...(o.changedAttempt ? { attempt: 3 } : {}) });
      expect([url.searchParams.get("attempt"), url.searchParams.get("step")]).toEqual(["2", "1"]);
      if (o.pageRange)
        return new Response(o.pageRange.body, {
          status: 206,
          headers: { "content-range": o.pageRange.range },
        });
      const range = new Headers(init?.headers).get("range") ?? "";
      expect(range).toMatch(/^bytes=/);
      if (o.log !== undefined) {
        const b = Buffer.from(o.log);
        const m = range.match(/^bytes=-(\d+)$/);
        const st = m ? Math.max(0, b.length - Number(m[1])) : 0;
        return new Response(b.subarray(st), {
          status: 206,
          headers: { "content-range": `bytes ${st}-${b.length - 1}/${b.length}` },
        });
      }
      return o.logMissing
        ? new Response(null, { status: 404 })
        : new Response(`Run bun run test\nExpected 200, received 500\nAPI_KEY=${sec}\n`, {
            headers: { "content-type": "text/plain" },
          });
    },
  });
  return { client, calls };
}

function streamed(text: string) {
  const b = Buffer.from(text);
  let off = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (off >= b.length) return c.close();
      c.enqueue(b.subarray(off, off + 13));
      off += 13;
    },
  });
  return new Response(body, {
    status: 206,
    headers: { "content-range": `bytes 0-${b.length - 1}/${b.length}` },
  });
}

test("receipts, diagnosis, log paging, sanitization, and streamed diagnostic output", async () => {
  const ok = fx({ status: "success", jobStatus: "success" });
  const rec = await ok.client.observeVerification(repo, 7, sha);
  expect(rec).toMatchObject({
    commit: sha,
    runId: 7,
    complete: true,
    status: "success",
    changes: null,
  });
  expect([
    rec.jobs[0]?.attempt,
    ok.calls.some((p) => p.endsWith("/logs")),
    "passed" in rec,
  ]).toEqual([2, false, false]);

  const flags =
    "wrongCommit wrongJob noSteps extraJobs nextPage pending changedAttempt lateAttempt".split(
      " ",
    ) as BKey[];
  for (const o of [
    ...flags.map((k) => ({ [k]: true })),
    { status: "success", jobStatus: "failure" },
  ]) {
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
    `2026-10-31T02:25:23Z Run checks\n2026-10-31T02:25:24Z RequestError: 401\n${"2026-10-31T02:25:24Z ✔ ok\n".repeat(100)}` +
    `2026-10-31T02:27:01Z AssertionError: required snapshot missing\n2026-10-31T02:27:01Z API_KEY=${sec}\n` +
    `2026-10-31T02:27:01Z expected true, received false\n2026-10-31T02:27:01Z pnpm test exit code: 1\n` +
    `${"2026-10-31T02:34:14Z ✔ ok\n".repeat(2000)}2026-10-31T02:34:14Z runner: RUN exit status 1\n`;
  const long = await fx({ log: longLog }).client.diagnoseVerification(repo, 7, sha);
  const lo = long.jobs[0]?.output ?? "";
  expect([
    long.kind,
    lo.includes("required snapshot missing"),
    lo.includes("expected true, received false"),
    lo.includes("byte"),
    lo.length <= 2400,
    JSON.stringify(long).includes(sec),
  ]).toEqual(["check-failed", true, true, true, true, false]);

  for (const status of ["cancelled", "skipped"] as const) {
    const f = fx({ status });
    expect([(await f.client.diagnoseVerification(repo, 7, sha)).kind, f.calls.length]).toEqual([
      status,
      1,
    ]);
  }
  const safe = [
    [{ step: 0 }, "execution-failed"],
    [{ logMissing: true }, "unavailable"],
    [{ wrongCommit: true }, "unavailable"],
    [{ wrongJob: true }, "unavailable"],
    [{ pending: true }, "pending"],
  ] as const;
  for (const [o, kind] of safe)
    expect((await fx(o).client.diagnoseVerification(repo, 7, sha)).kind).toBe(kind);

  const req = { runID: 7, commit: sha, jobID: 8, attempt: 2, step: 1, offset: 0 };
  const bad = fx({ wrongJob: true });
  await expect(bad.client.readVerificationLog(repo, req)).rejects.toThrow("changed");
  expect(bad.calls.some((p) => p.endsWith("/logs"))).toBe(false);
  const paged = fx({ pageRange: { body: "next page", range: "bytes 4096-4104/9000" } });
  expect(await paged.client.readVerificationLog(repo, { ...req, offset: 4096 })).toEqual({
    output: "next page",
    nextOffset: 4105,
  });

  const san = sanitizeVerificationOutput(
    '\u001b[31mfail\u001b[0m\nAuthorization: Bearer opaque\nhttps://user:pass@host/p\n{"client_secret":"priv"}\nPASSWORD=hid\n-----BEGIN PRIVATE KEY-----\npk\n-----END PRIVATE KEY-----',
    sec,
  );
  expect(san).toContain("fail");
  for (const v of ["opaque", "user:pass", '"priv"', "=hid", "\u001b"]) expect(san).not.toContain(v);

  const raw =
    `${`2026-10-31T02:25:23Z ✔ Größe API_KEY=${sec}\n`.repeat(100)}2026-10-31T02:27:01Z AssertionError: actual 502\n` +
    `2026-10-31T02:27:01Z -----BEGIN PRIVATE KEY-----\npriv-key\n-----END PRIVATE KEY-----\n` +
    `2026-10-31T02:27:01Z Authorization: Bearer ${sec}\n${"✔ ok\n".repeat(500)}`;
  const out = await readVerificationDiagnostic(streamed(raw), sec);
  const off = Number(out.match(/native byte (\d+)/)?.[1]);
  expect([
    out.includes("actual 502"),
    off > 0,
    Buffer.from(raw)
      .subarray(off, off + 4096)
      .toString()
      .includes("AssertionError"),
    out.length <= 2400,
    new RegExp(`${sec}|priv-key`).test(out),
  ]).toEqual([true, true, true, true, false]);

  const over = await readVerificationDiagnostic(
    streamed(
      `API_KEY=${sec}${"x".repeat(70_000)}\nAssertionError: missing\n${"✔ ok\n".repeat(500)}`,
    ),
    sec,
  );
  expect([
    over.includes("missing"),
    over.includes("[Overlong native log line omitted]"),
    over.includes(sec),
    over.includes("x".repeat(100)),
  ]).toEqual([true, true, false, false]);

  const unk = await readVerificationDiagnostic(streamed("ordinary progress\n".repeat(2000)), sec);
  expect([unk.includes("No failure marker found"), unk.length <= 2400]).toEqual([true, true]);

  for (const range of ["bytes 0-499/1000", "bytes 500-999/1000", "invalid"]) {
    let cancelled = false;
    const rs = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readVerificationDiagnostic(
        new Response(rs, { status: 206, headers: { "content-range": range } }),
        sec,
      ),
    ).rejects.toThrow("complete native stream");
    expect(cancelled).toBe(true);
  }
  const tRes = new Response("AssertionError: inc", {
    status: 206,
    headers: { "content-range": "bytes 0-999/1000" },
  });
  await expect(readVerificationDiagnostic(tRes, sec)).rejects.toThrow("incomplete");
  const eRes = new Response(
    new ReadableStream({
      start(c) {
        c.error(new Error("transport interrupted"));
      },
    }),
  );
  await expect(readVerificationDiagnostic(eRes, sec)).rejects.toThrow("transport interrupted");
});
