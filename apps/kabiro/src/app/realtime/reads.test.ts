import { expect, test } from "bun:test";

const setup = `
import assert from "node:assert/strict";
import { createRoot, createMemo, createSignal, flush } from "solid-js";
import { createKabiroReadsContext, createAsyncRead, KabiroReads } from ${JSON.stringify(new URL("./reads.ts", import.meta.url).pathname)};
globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { hidden: false });
const streams = [];
globalThis.EventSource = class extends EventTarget {
  static OPEN = 1; static CLOSED = 2; readyState = 0;
  constructor() { super(); streams.push(this); }
  close() { this.readyState = 2; }
  ready() { this.readyState = 1; this.dispatchEvent(new Event("ready")); }
};
const settle = async () => { for (let i = 0; i < 15; i++) { await Promise.resolve(); flush(); } };
const scope = id => ({ projectId: "project", scope: "planning", resourceId: id });
`;

test.each([
  [
    "AsyncRead consumers share the keyed request across scope cancellation",
    `
    let context, first, second, setFirst, setSecond, calls = 0, signal, complete;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        return createRoot(() => {
          const [a, sa] = createSignal("A"), [b, sb] = createSignal("A"); setFirst = sa; setSecond = sb;
          const options = { dedupeKey: id => "same:" + id, fetch: (_id, shared) => {
            calls++; signal = shared; return new Promise(resolve => complete = resolve);
          }, fallbackError: "failed" };
          first = createAsyncRead({ ...options, scope: a }); second = createAsyncRead({ ...options, scope: b });
          createMemo(first.data); createMemo(second.data); return "mounted";
        });
      }})); return end;
    });
    await settle(); assert.equal(calls, 1);
    setFirst(undefined); flush(); await settle(); assert.equal(signal.aborted, false);
    setSecond(undefined); flush(); await settle(); assert.equal(signal.aborted, true);
    complete("old"); await settle(); assert.equal(first.data(), undefined); assert.equal(second.data(), undefined); dispose();
  `,
  ],
  [
    "keyed consumers share one fetch and one cancellation keeps it alive",
    `
    let context, calls = 0, sharedSignal, complete;
    const dispose = createRoot(end => { context = createKabiroReadsContext(); return end; });
    const a = new AbortController(), b = new AbortController();
    const fetch = signal => { calls++; sharedSignal = signal; return new Promise(resolve => complete = resolve); };
    const first = context.fetchShared("key", a.signal, fetch);
    const second = context.fetchShared("key", b.signal, fetch);
    await settle(); assert.equal(calls, 1);
    a.abort(); assert.equal(sharedSignal.aborted, false);
    complete("value"); assert.deepEqual(await Promise.all([first, second]), ["value", "value"]);
    await context.fetchShared("key", new AbortController().signal, async () => "fresh").then(v => assert.equal(v, "fresh"));
    dispose();
  `,
  ],
  [
    "cancelling both keyed consumers aborts the shared controller",
    `
    let context, sharedSignal;
    const dispose = createRoot(end => { context = createKabiroReadsContext(); return end; });
    const a = new AbortController(), b = new AbortController();
    const fetch = signal => { sharedSignal = signal; return new Promise(() => {}); };
    void context.fetchShared("key", a.signal, fetch); void context.fetchShared("key", b.signal, fetch);
    await settle(); a.abort(); assert.equal(sharedSignal.aborted, false);
    b.abort(); assert.equal(sharedSignal.aborted, true); dispose();
  `,
  ],
  [
    "reconnectNow and ready resynchronize exactly once",
    `
    let context, calls = 0;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext(); context.subscribe(() => scope("board"), () => { calls++; }); return end;
    });
    flush(); streams.at(-1).ready(); await settle(); assert.equal(calls, 0);
    context.reconnectNow(); assert.equal(calls, 0);
    streams.at(-1).ready(); await settle(); assert.equal(calls, 1); dispose();
  `,
  ],
  [
    "manual reconnect before the first ready still resynchronizes once",
    `
    let context, calls = 0;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext(); context.subscribe(() => scope("board"), () => { calls++; }); return end;
    });
    flush(); const initial = streams.at(-1); context.reconnectNow(); initial.ready(); await settle();
    assert.equal(calls, 0); streams.at(-1).ready(); await settle(); assert.equal(calls, 1); dispose();
  `,
  ],
  [
    "visibility reconnect discards dirty flags until ready resynchronizes once",
    `
    let context, calls = 0;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext(); context.subscribe(() => scope("board"), () => { calls++; }); return end;
    });
    flush(); streams.at(-1).ready(); document.hidden = true;
    streams.at(-1).dispatchEvent(new MessageEvent("invalidate", { data: JSON.stringify(scope("board")) }));
    streams.at(-1).close(); document.hidden = false; document.dispatchEvent(new Event("visibilitychange"));
    await settle(); assert.equal(calls, 0); streams.at(-1).ready(); await settle(); assert.equal(calls, 1); dispose();
  `,
  ],
  [
    "resync limits concurrent reads to four and skips inactive observers",
    `
    let context, running = 0, peak = 0, calls = 0;
    const releases = [];
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      for (let i = 0; i < 13; i++) context.subscribe(() => scope(String(i)), () => {}, async () => {
        calls++; running++; peak = Math.max(peak, running);
        await new Promise(resolve => releases.push(resolve)); running--;
      });
      context.subscribe(() => null, () => { throw Error("inactive observer"); });
      return end;
    });
    flush(); context.retry(); context.retry(); await settle(); assert.equal(calls, 4); assert.equal(peak, 4);
    context.retry(); await settle(); assert.equal(calls, 4);
    while (calls < 17 || running) { releases.splice(0).forEach(resolve => resolve()); await settle(); }
    assert.equal(calls, 17); assert.equal(peak, 4); dispose();
  `,
  ],
  [
    "401 still marks needs-auth after a scope change",
    `
    let query, context, setScope, reject;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        return createRoot(() => {
        const [current, set] = createSignal("A"); setScope = set;
        query = createAsyncRead({ scope: current, fetch: id => id === "A" ? new Promise((_resolve, fail) => reject = fail) : Promise.resolve("B"), fallbackError: "failed" });
        createMemo(query.data); return "mounted";
        });
      }})); return end;
    });
    await settle(); setScope("B"); flush(); await settle(); reject({ status: 401 }); await settle();
    assert.equal(context.connection().name, "needs-auth"); dispose();
  `,
  ],
  [
    "resync awaits AsyncRead completion before starting the next worker",
    `
    let context, calls = 0, running = 0, peak = 0;
    const releases = [];
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        return createRoot(() => {
          for (let i = 0; i < 12; i++) {
            const query = createAsyncRead({ scope: () => String(i), readSource: scope, initialData: () => 0,
              fetch: async () => { calls++; running++; peak = Math.max(peak, running);
                await new Promise(resolve => releases.push(resolve)); running--; return 1; }, fallbackError: "failed" });
            createMemo(query.data);
          }
          return "mounted";
        });
      }})); return end;
    });
    await settle(); context.retry(); await settle(); assert.equal(calls, 4); assert.equal(peak, 4);
    while (calls < 12 || running) { releases.splice(0).forEach(resolve => resolve()); await settle(); }
    assert.equal(calls, 12); assert.equal(peak, 4); dispose();
  `,
  ],
  [
    "reload cancels an already queued invalidation refresh",
    `
    let query, context, calls = 0;
    const timers = new Map(); let nextTimer = 0;
    globalThis.setTimeout = fn => { const id = ++nextTimer; timers.set(id, fn); return id; };
    globalThis.clearTimeout = id => timers.delete(id);
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        return createRoot(() => {
        query = createAsyncRead({ scope: () => "board", readSource: scope, fetch: async () => ++calls, fallbackError: "failed" });
        createMemo(query.data); return "mounted";
        });
      }})); return end;
    });
    await settle(); assert.equal(query.realtime, true); assert.equal(calls, 1);
    streams.at(-1).dispatchEvent(new MessageEvent("invalidate", { data: JSON.stringify(scope("board")) }));
    assert.equal(timers.size, 1); await query.reload(); await settle();
    assert.equal(timers.size, 0); assert.equal(calls, 2); dispose();
  `,
  ],
  [
    "refreshing shared consumers starts a fresh read instead of reusing a stale in-flight promise",
    `
    let a, b, context, calls = 0;
    const resolvers = [];
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        return createRoot(() => {
          const make = () => createAsyncRead({
            scope: () => "shared",
            dedupeKey: s => "k:" + s,
            fetch: () => { const n = ++calls; return new Promise(resolve => resolvers.push(() => resolve("v" + n))); },
            fallbackError: "failed",
          });
          a = make(); b = make(); createMemo(a.data); createMemo(b.data); return "mounted";
        });
      }})); return end;
    });
    await settle(); assert.equal(calls, 1);
    const ra = a.reload(); const rb = b.reload();
    await settle(); assert.ok(calls >= 2);
    while (resolvers.length) resolvers.shift()();
    await Promise.all([ra, rb]); await settle();
    assert.notEqual(a.data(), "v1"); assert.notEqual(b.data(), "v1"); dispose();
  `,
  ],
])("%s", async (_name, script) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=development",
      "--conditions=browser",
      "--no-env-file",
      "-e",
      setup + script,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
});
