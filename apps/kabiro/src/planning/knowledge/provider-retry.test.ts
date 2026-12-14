import { expect, test } from "bun:test";
import { knownModelRejection } from "../../agents/models/execution-policy";
import { type RetryOptions, retryRateLimited } from "./generation-support";

const refusal = (headers: Record<string, string> = {}, statusCode = 429) =>
  Object.assign(new Error("Provider refused"), { statusCode, responseHeaders: headers });

function fakeModel(failures: unknown[]) {
  const calls: unknown[] = [];
  const model = {
    specificationVersion: "v3",
    modelId: "fake",
    get provider() {
      return "fake-provider";
    },
    async doGenerate(options: unknown) {
      calls.push(options);
      const failure = failures.shift();
      if (failure) throw failure;
      return { text: "ok" };
    },
    async doStream(options: unknown) {
      return model.doGenerate(options);
    },
  };
  return { model, calls };
}

const wrap = <T>(model: T, opts: Partial<RetryOptions> = {}) =>
  retryRateLimited(model, { signal: new AbortController().signal, state: { until: 0 }, ...opts });

test("retryRateLimited parses Retry-After seconds, ms, HTTP dates and ignores non-429s", async () => {
  const now = Date.parse("2026-11-04T12:00:00Z");
  const measureWait = async (err: unknown): Promise<number | undefined> => {
    const state = { until: 0 };
    const ac = new AbortController();
    const model = {
      async doGenerate() {
        ac.abort(new Error("measured"));
        throw err;
      },
    };
    await wrap(model, { signal: ac.signal, state, now: () => now })
      .doGenerate()
      .catch(() => {});
    return state.until === 0 ? undefined : state.until - now;
  };
  expect(await measureWait(refusal({ "Retry-After": "7" }))).toBe(7000);
  expect(await measureWait(refusal({ "retry-after-ms": "250" }))).toBe(250);
  expect(await measureWait(refusal({ "retry-after": "Wed, 04 Nov 2026 12:00:03 GMT" }))).toBe(3000);
  expect(await measureWait(refusal())).toBeUndefined();
  expect(await measureWait({ cause: refusal({ "retry-after": "1" }) })).toBe(1000);
  expect(await measureWait(refusal({ "retry-after": "1" }, 503))).toBeUndefined();
  expect(await measureWait(new Error("socket closed"))).toBeUndefined();
});

test("retryRateLimited repeats bounded 429s, spends budget, and skips non-retryable failures", async () => {
  const ok = fakeModel([refusal({ "retry-after-ms": "1" })]);
  const budget = { remaining: 3 };
  const wrapped = wrap(ok.model, { requests: budget });
  const opts = { prompt: "same step" };
  expect(await wrapped.doGenerate(opts)).toEqual({ text: "ok" });
  expect([ok.calls, budget.remaining, wrapped.modelId, wrapped.provider]).toEqual([
    [opts, opts],
    2,
    "fake",
    "fake-provider",
  ]);

  const limited = fakeModel(Array.from({ length: 10 }, () => refusal({ "retry-after": "0" })));
  const limBudget = { remaining: 20 };
  const cause = await wrap(limited.model, { requests: limBudget, retries: 2 })
    .doGenerate({})
    .catch((e: unknown) => e);
  expect([limited.calls.length, limBudget.remaining, knownModelRejection(cause)]).toEqual([
    3,
    18,
    true,
  ]);

  const nonRetryable: Array<[unknown, Partial<RetryOptions>]> = [
    [refusal({}, 503), {}],
    [refusal({}), {}],
    [new Error("socket closed"), {}],
    [refusal({ "retry-after": "600" }), {}],
    [refusal({ "retry-after": "0" }), { requests: { remaining: 0 } }],
  ];
  for (const [failure, options] of nonRetryable) {
    const mock = fakeModel([failure]);
    await expect(wrap(mock.model, options).doGenerate({})).rejects.toBe(failure);
    expect(mock.calls).toHaveLength(1);
  }
});

test("retryRateLimited respects abort, shares pause state, and reports waits", async () => {
  const ac = new AbortController();
  const aborted = fakeModel([refusal({ "retry-after": "30" })]);
  const waiting = wrap(aborted.model, { signal: ac.signal, maximumWaitMs: 60_000 }).doGenerate({});
  setTimeout(() => ac.abort(new Error("Stopped")), 10);
  await expect(waiting).rejects.toThrow("Stopped");
  expect(aborted.calls).toHaveLength(1);

  const state = { until: 0 };
  const waits: number[] = [];
  const signal = new AbortController().signal;
  const onWait = (ms: number) => waits.push(ms);
  const first = fakeModel([refusal({ "retry-after-ms": "50" })]);
  const second = fakeModel([]);
  const started = Date.now();
  const pending = wrap(first.model, { signal, state, onWait }).doGenerate({});
  await Bun.sleep(10);
  await wrap(second.model, { signal, state, onWait }).doGenerate({});
  await pending;
  expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  expect([second.calls.length, waits.length]).toEqual([1, 2]);
  expect(waits.every((ms) => ms >= 25) && Math.max(...waits) >= 40).toBe(true);
});
