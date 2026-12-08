import { expect, test } from "bun:test";
import { agentActivityStream } from "./activity-stream";

function mkStream(coalesceMS = 0) {
  let notify = () => {};
  let reads = 0;
  let version = 0;
  let detached = false;
  const reader = agentActivityStream({
    signal: new AbortController().signal,
    authorize: async () => {},
    read: async () => {
      reads++;
      return { version };
    },
    subscribe: async (fn) => {
      notify = fn;
      return () => {
        detached = true;
      };
    },
    reconcileMS: 60_000,
    coalesceMS,
  }).getReader();
  return {
    reader,
    setVersion: (v: number) => {
      version = v;
    },
    notify: () => notify(),
    reads: () => reads,
    detached: () => detached,
  };
}

test("initial snapshot, event replacement, cancellation, and post-read auth recheck", async () => {
  const s = mkStream(0);
  s.setVersion(1);
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 1 } });
  await Bun.sleep(50);
  expect(s.reads()).toBe(1);
  s.setVersion(2);
  s.notify();
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 2 } });
  await s.reader.cancel();
  for (let i = 0; i < 20 && !s.detached(); i++) await Bun.sleep(5);
  expect(s.detached()).toBe(true);

  let authorized = true;
  const blocked = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const reader = agentActivityStream({
    signal: new AbortController().signal,
    authorize: async () => {
      if (!authorized) throw new Error("revoked");
    },
    read: async () => {
      reading.resolve();
      await blocked.promise;
      return { source: "must-not-leak" };
    },
    subscribe: async () => () => {},
  }).getReader();
  const res = reader.read();
  await reading.promise;
  authorized = false;
  blocked.resolve();
  await expect(res).rejects.toThrow("Build activity disconnected");
});

test.each([0, 20])("slow reader keeps only newest snapshot (%dms coalescing)", async (ms) => {
  const s = mkStream(ms);
  try {
    while (s.reads() < 1) await Bun.sleep(1);
    for (let i = 1; i <= 5; i++) {
      s.setVersion(i);
      s.notify();
      while (s.reads() < i + 1) await Bun.sleep(1);
    }
    expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 0 } });
    expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 5 } });
  } finally {
    await s.reader.cancel();
  }
});
