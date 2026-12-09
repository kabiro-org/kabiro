import { expect, test } from "bun:test";
import { createOpenCodeClient } from "./opencode-adapter";
import { createActivityWake, createOpenCodeEvents } from "./opencode-helpers";

async function until(ok: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (ok()) return;
    await Bun.sleep(10);
  }
  throw new Error("Native observation did not arrive");
}

function controlled() {
  const g = () => Promise.withResolvers<void>();
  const sources: {
    signal: AbortSignal;
    started: ReturnType<typeof g>;
    eventReady: ReturnType<typeof g>;
    delivered: ReturnType<typeof g>;
    cleanupStarted: ReturnType<typeof g>;
    cleanupRelease: ReturnType<typeof g>;
    cleaned: ReturnType<typeof g>;
  }[] = [];
  const native = createOpenCodeClient(
    async () =>
      new Response(
        `data: ${JSON.stringify({ id: "evt_c", type: "server.connected", data: {} })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const client: ReturnType<typeof createOpenCodeClient> = {
    ...native,
    event: {
      ...native.event,
      subscribe(opts) {
        const { signal, ...sel } = opts ?? {};
        if (!signal) throw new Error("Missing AbortSignal");
        const src = {
          signal,
          started: g(),
          eventReady: g(),
          delivered: g(),
          cleanupStarted: g(),
          cleanupRelease: g(),
          cleaned: g(),
        };
        sources.push(src);
        const queued = native.event.subscribe(sel)[Symbol.asyncIterator]();
        return (async function* () {
          const aborted = g();
          const onAbort = () => aborted.resolve();
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            src.started.resolve();
            const ev = await queued.next();
            if (ev.done) throw new Error("Missing queued event");
            await Promise.race([src.eventReady.promise, aborted.promise]);
            yield ev.value;
            src.delivered.resolve();
            await aborted.promise;
          } finally {
            await queued.return?.();
            src.cleanupStarted.resolve();
            await src.cleanupRelease.promise;
            signal.removeEventListener("abort", onAbort);
            src.cleaned.resolve();
          }
        })();
      },
    },
  };
  return { sources, events: createOpenCodeEvents(() => client) };
}

test("shutdown waits for cleanup, suppresses queued events, and stops listener fanout", async () => {
  const c1 = controlled();
  const off1 = c1.events.subscribe("owned", () => {});
  const s1 = c1.sources[0];
  if (!s1) throw new Error("Missing stream");
  await s1.started.promise;
  off1();
  const done: string[] = [];
  const ps = [
    c1.events.shutdown().then(() => done.push("first")),
    c1.events.shutdown().then(() => done.push("second")),
  ];
  try {
    await s1.cleanupStarted.promise;
    await Promise.resolve();
    expect([s1.signal.aborted, done]).toEqual([true, []]);
    s1.cleanupRelease.resolve();
    await Promise.all(ps);
    await s1.cleaned.promise;
    expect(done).toEqual(["first", "second"]);
  } finally {
    s1.cleanupRelease.resolve();
    await c1.events.shutdown();
  }

  const c2 = controlled();
  const n2: string[] = [];
  c2.events.subscribe("owned", (t) => n2.push(t));
  const s2 = c2.sources[0];
  if (!s2) throw new Error("Missing stream");
  await s2.started.promise;
  s2.eventReady.resolve();
  const shut2 = c2.events.shutdown();
  try {
    c2.events.subscribe("owned", (t) => n2.push(t));
    c2.events.subscribe("new", (t) => n2.push(t));
    await s2.cleanupStarted.promise;
    expect([n2, c2.sources.length]).toEqual([[], 1]);
    s2.cleanupRelease.resolve();
    await shut2;
    c2.events.subscribe("new", (t) => n2.push(t));
    expect([c2.sources.length, n2]).toEqual([1, []]);
  } finally {
    s2.cleanupRelease.resolve();
    await shut2;
  }

  const c3 = controlled();
  const n3: string[] = [];
  let shut3: Promise<void> | undefined;
  c3.events.subscribe("owned", () => {
    n3.push("first");
    shut3 = c3.events.shutdown();
  });
  c3.events.subscribe("owned", () => n3.push("second"));
  const s3 = c3.sources[0];
  if (!s3) throw new Error("Missing stream");
  try {
    await s3.started.promise;
    s3.eventReady.resolve();
    await s3.cleanupStarted.promise;
    expect([n3, Boolean(shut3)]).toEqual([["first"], true]);
    s3.cleanupRelease.resolve();
    await shut3;
  } finally {
    s3.cleanupRelease.resolve();
    await c3.events.shutdown();
  }
});

test("resubscription while draining, single connection reconnect, cancel, and activity wake", async () => {
  const { events, sources } = controlled();
  const oldN: string[] = [];
  const repN: string[] = [];
  const shN: string[] = [];
  const offOld = events.subscribe("owned", (t) => oldN.push(t));
  const old = sources[0];
  if (!old) throw new Error("Missing stream");
  await old.started.promise;
  offOld();
  const offRep = events.subscribe("owned", (t) => repN.push(t));
  const rep = sources[1];
  if (!rep) throw new Error("Missing replacement");
  try {
    await Promise.all([old.cleanupStarted.promise, rep.started.promise]);
    old.cleanupRelease.resolve();
    await old.cleaned.promise;
    await Promise.resolve();
    await Promise.resolve();
    offOld();
    const offSh = events.subscribe("owned", (t) => shN.push(t));
    expect([sources.length, rep.signal.aborted]).toEqual([2, false]);
    rep.eventReady.resolve();
    await rep.delivered.promise;
    expect([oldN, repN, shN]).toEqual([[], ["server.connected"], ["server.connected"]]);
    offRep();
    expect(rep.signal.aborted).toBe(false);
    offSh();
    expect(rep.signal.aborted).toBe(true);
  } finally {
    offOld();
    offRep();
    for (const s of sources) s.cleanupRelease.resolve();
    await events.shutdown();
  }

  const paths: string[] = [];
  const canceled: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const live = createOpenCodeEvents((id) =>
    createOpenCodeClient(async (req, path) => {
      paths.push(`${id} ${req.method} ${path}`);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            streams.push(c);
            const ev = { id: `evt_${streams.length}`, type: "server.connected", data: {} };
            c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(ev)}\n\n`));
            req.signal.addEventListener("abort", () => {
              canceled.push(id);
              try {
                c.close();
              } catch {}
            });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }),
  );
  const f1: string[] = [];
  const f2: string[] = [];
  const u1 = live.subscribe("owned", (t) => f1.push(t));
  const u2 = live.subscribe("owned", (t) => f2.push(t));
  try {
    await until(() => f1.includes("server.connected") && f2.includes("server.connected"));
    expect(paths).toEqual(["owned GET /api/event"]);
    streams[0]?.close();
    await until(
      () => paths.length === 2 && f2.filter((v) => v === "server.connected").length === 2,
    );
    expect([
      f1.includes("kabiro.disconnected"),
      paths.every((p) => p === "owned GET /api/event"),
    ]).toEqual([true, true]);
    const done = canceled.length;
    u1();
    expect(canceled).toHaveLength(done);
    u2();
    await until(() => canceled.length === done + 1);
    const n = paths.length;
    await Bun.sleep(300);
    expect(paths).toHaveLength(n);
  } finally {
    u1();
    u2();
    await live.shutdown();
  }

  const ctrl = new AbortController();
  const wake = createActivityWake(ctrl.signal);
  const rev = wake.revision();
  for (let i = 0; i < 1000; i++) wake.notify();
  await Promise.race([
    wake.wait(rev, 60_000),
    Bun.sleep(100).then(() => {
      throw new Error("Lost");
    }),
  ]);
  const wait = wake.wait(wake.revision(), 60_000);
  ctrl.abort();
  await wait;
  wake.dispose();
});
