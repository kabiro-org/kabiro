import { expect, spyOn, test } from "bun:test";
import { createBackgroundJobs } from "./background-jobs";

test("observations never overlap and shutdown drains admitted work without replaying skipped ticks", async () => {
  const jobs = createBackgroundJobs();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  jobs.every(
    "unexpected failure",
    async () => {
      calls++;
      entered.resolve();
      await finish.promise;
    },
    1,
    true,
  );
  await entered.promise;
  await Bun.sleep(15);
  expect(calls).toBe(1);
  let closed = false;
  const closing = jobs.close().then(() => {
    closed = true;
  });
  expect(jobs.close()).toBe(jobs.close());
  await Bun.sleep(5);
  expect(closed).toBe(false);
  finish.resolve();
  await closing;
  expect(closed).toBe(true);
  await Bun.sleep(5);
  expect(calls).toBe(1);
});

test("a failed observation logs its redacted cause and does not prevent the next tick", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const jobs = createBackgroundJobs();
  const recovered = Promise.withResolvers<void>();
  let calls = 0;
  try {
    jobs.every(
      "Owned observation failed",
      async () => {
        if (++calls === 1) throw new Error("provider refused token=sk-secret-value");
        recovered.resolve();
      },
      1,
      true,
    );
    await recovered.promise;
    await jobs.close();
    expect(calls).toBeGreaterThanOrEqual(2);
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain("Owned observation failed");
    expect(logged).toContain("provider refused");
    expect(logged).not.toContain("sk-secret-value");
  } finally {
    await jobs.close();
    log.mockRestore();
  }
});

test("lane executes tasks sequentially with isolated error handling and per-task cadence", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const jobs = createBackgroundJobs();
  const order: string[] = [];
  let slowRuns = 0;
  let fastRuns = 0;
  const done = Promise.withResolvers<void>();
  try {
    jobs.lane(
      5,
      [
        {
          failure: "task-a failed",
          run: async () => {
            order.push("a");
            throw new Error("boom");
          },
        },
        {
          failure: "task-b failed",
          run: async () => {
            fastRuns++;
            order.push("b");
            if (fastRuns >= 3) done.resolve();
          },
        },
        {
          failure: "task-slow failed",
          everyMs: 60_000,
          run: async () => {
            slowRuns++;
            order.push("slow");
          },
        },
      ],
      true,
    );
    await done.promise;
    await jobs.close();
    expect(slowRuns).toBe(1);
    expect(fastRuns).toBeGreaterThanOrEqual(3);
    expect(order.slice(0, 3)).toEqual(["a", "b", "slow"]);
  } finally {
    await jobs.close();
    log.mockRestore();
  }
});
