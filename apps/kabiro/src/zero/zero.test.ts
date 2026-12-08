import { expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import { handleZeroMutate, zeroDatabase } from "./http";
import { createInvalidatedRead } from "./invalidated-read";

test("invalidated-read coalesces in-flight refreshes, respects visibility, reports failures once, and aborts on stop", async () => {
  let reads = 0;
  const gate = Promise.withResolvers<void>();
  const obs1 = createInvalidatedRead({
    visible: () => true,
    async read() {
      reads++;
      if (reads === 1) await gate.promise;
    },
  });
  const pending = obs1.refresh();
  void obs1.refresh();
  void obs1.refresh();
  expect(reads).toBe(1);
  gate.resolve();
  await pending;
  expect(reads).toBe(2);
  await Bun.sleep(20);
  expect(reads).toBe(2);
  obs1.stop();

  let visible = false;
  let visReads = 0;
  let lastSig: AbortSignal | undefined;
  const obs2 = createInvalidatedRead({
    visible: () => visible,
    async read(s) {
      visReads++;
      lastSig = s;
    },
  });
  await obs2.refresh();
  expect(visReads).toBe(0);
  visible = true;
  await obs2.refresh();
  expect(visReads).toBe(1);
  obs2.stop();
  await obs2.refresh();
  expect(visReads).toBe(1);
  expect(lastSig).toBeDefined();

  const errors: unknown[] = [];
  let failReads = 0;
  const obs3 = createInvalidatedRead({
    visible: () => true,
    async read() {
      failReads++;
      throw new Error("unavailable");
    },
    onError: (c) => errors.push(c),
  });
  await obs3.refresh();
  await Bun.sleep(20);
  expect({ failReads, errs: errors.length }).toEqual({ failReads: 1, errs: 1 });
  await obs3.refresh();
  expect(failReads).toBe(2);
  obs3.stop();

  const stopGate = Promise.withResolvers<void>();
  let stopSig: AbortSignal | undefined;
  let lateErrors = 0;
  const obs4 = createInvalidatedRead({
    visible: () => true,
    async read(s) {
      stopSig = s;
      await stopGate.promise;
      throw new Error("late");
    },
    onError: () => void lateErrors++,
  });
  const p4 = obs4.refresh();
  obs4.stop();
  expect(stopSig?.aborted).toBe(true);
  stopGate.resolve();
  await p4;
  expect(lateErrors).toBe(0);
});

test("Zero retains its schema provider per database and rejects unauthenticated mutations", async () => {
  const first = createDatabase(1);
  const second = createDatabase(1);
  try {
    expect(zeroDatabase(first)).toBe(zeroDatabase(first));
    expect(zeroDatabase(first)).not.toBe(zeroDatabase(second));
    expect(
      (
        await handleZeroMutate(
          new Request("http://localhost/api/zero/mutate", { method: "POST" }),
          first,
          null,
        )
      ).status,
    ).toBe(401);
  } finally {
    await Promise.all([first.client.end(), second.client.end()]);
  }
});
