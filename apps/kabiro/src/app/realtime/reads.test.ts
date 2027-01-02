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
    "an explicit held refresh stays alive while SSE publishes a newer background read",
    `
    let context, query, calls = 0, releaseAck, releaseBackground, ackSignal;
    const timers = new Map(); let nextTimer = 0;
    globalThis.setTimeout = fn => { const id = ++nextTimer; timers.set(id, fn); return id; };
    globalThis.clearTimeout = id => timers.delete(id);
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        query = createAsyncRead({ scope: () => "A", dedupeKey: id => id, readSource: scope,
          fetch: (_id, signal) => {
            if (++calls === 1) return Promise.resolve({ version: 1 });
            if (calls === 2) { ackSignal = signal; return new Promise(resolve => releaseAck = resolve); }
            return new Promise(resolve => releaseBackground = resolve);
          }, fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); const ack = query.reload(); await settle(); assert.equal(calls, 2);
    streams.at(-1).dispatchEvent(new MessageEvent("invalidate", { data: JSON.stringify(scope("A")) }));
    for (const [id, fn] of timers) { timers.delete(id); fn(); } await settle();
    assert.equal(calls, 3); assert.equal(ackSignal.aborted, false);
    releaseBackground({ version: 3 }); await settle(); releaseAck({ version: 2 }); await ack; await settle();
    assert.deepEqual(query.data(), { version: 3 }); assert.deepEqual(context.settled("A").value, { version: 3 }); dispose();
    `,
  ],
  [
    "a previous identity's delayed 401 cannot disable the new session",
    `
    let context, query, setUser, reject;
    const dispose = createRoot(end => {
      const [user, set] = createSignal("first"); setUser = set;
      context = createKabiroReadsContext({ userId: user });
      createMemo(KabiroReads({ value: context, get children() {
        query = createAsyncRead({ scope: () => "A", dedupeKey: id => id,
          fetch: () => user() === "first" ? new Promise((_resolve, fail) => reject = fail) : Promise.resolve("private-second"), fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); setUser("second"); flush(); await settle(); assert.equal(query.data(), "private-second");
    reject({ status: 401 }); await settle(); assert.notEqual(context.connection().name, "needs-auth");
    assert.equal(query.data(), "private-second"); dispose();
    `,
  ],
  [
    "a newer settled mutation ACK cannot be replaced by an older shared request",
    `
    let context, release;
    const dispose = createRoot(end => { context = createKabiroReadsContext(); return end; });
    const pending = context.fetchShared("A", new AbortController().signal, () => new Promise(resolve => release = resolve));
    await settle(); context.mutateSettled("A", { version: 2 }, scope("A"));
    release({ version: 1 }); await pending; await settle();
    assert.deepEqual(context.settled("A"), { value: { version: 2 }, stale: false }); dispose();
    `,
  ],
  [
    "Wiki root revisits reuse the last valid page and do not repeat outline RPCs",
    `
    const { createKnowledgeState } = await import(${JSON.stringify(new URL("../../planning/knowledge/state.ts", import.meta.url).pathname)});
    let context, knowledge, navigate, project; const calls = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body); calls.push([url, body]);
      return Response.json({ result: url.endsWith("getPlanningKnowledgePage") ? { id: body.id, title: body.id, body: "text" } : { pages: [{ id: "first", parentId: null }, { id: "last", parentId: null }] } });
    };
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        const [id, set] = createSignal("last"), [p, sp] = createSignal("project"); navigate = set; project = sp;
        knowledge = createKnowledgeState({ projectID: p, pageID: id, canDevelop: () => true, mutate: run => run(), onError() {} });
        createMemo(knowledge.page); return "mounted";
      }})); return end;
    });
    await settle(); assert.equal(knowledge.page().id, "last");
    project(undefined); navigate(undefined); flush(); await settle();
    project("project"); flush(); assert.equal(knowledge.page().id, "last"); assert.equal(knowledge.loading(), false);
    await settle(); assert.equal(calls.filter(([url]) => url.endsWith("getPlanningKnowledgeOutline")).length, 1);
    assert.equal(calls.filter(([url]) => url.endsWith("getPlanningKnowledgePage")).length, 1); dispose();
    `,
  ],
  [
    "Wiki remembered page starts before an evicted outline settles and rejects removed pages",
    `
    const { createKnowledgeState } = await import(${JSON.stringify(new URL("../../planning/knowledge/state.ts", import.meta.url).pathname)});
    let context, knowledge, navigate, project, outlineRelease, pageRelease; let outlineCalls = 0, pageCalls = 0;
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("getPlanningKnowledgePage")) {
        pageCalls++; if (pageCalls === 1) return Response.json({ result: { id: body.id } });
        return new Promise(resolve => pageRelease = () => resolve(Response.json({ result: { id: body.id } })));
      }
      outlineCalls++; if (outlineCalls === 1) return Response.json({ result: { pages: [{ id: "last", parentId: null }] } });
      return new Promise(resolve => outlineRelease = () => resolve(Response.json({ result: { pages: [{ id: "first", parentId: null }] } })));
    };
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        const [id, set] = createSignal("last"), [p, sp] = createSignal("project"); navigate = set; project = sp;
        knowledge = createKnowledgeState({ projectID: p, pageID: id, canDevelop: () => true, mutate: run => run(), onError() {} });
        createMemo(knowledge.page); return "mounted";
      }})); return end;
    });
    await settle(); project(undefined); navigate(undefined); flush(); await settle();
    for (let i = 0; i < 64; i++) await context.fetchShared("evict:" + i, new AbortController().signal, async () => i);
    project("project"); flush(); await settle();
    assert.equal(outlineCalls, 2); assert.equal(pageCalls, 2);
    outlineRelease(); await settle(); assert.equal(pageCalls, 3);
    pageRelease(); await settle(); assert.equal(knowledge.page().id, "first"); dispose();
    `,
  ],
  [
    "settled keyed revisits are ready without another RPC",
    `
    let query, context, navigate, calls = 0;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext({ userId: "user" });
      createMemo(KabiroReads({ value: context, get children() {
        const [id, set] = createSignal("A"); navigate = set;
        query = createAsyncRead({ scope: id, dedupeKey: id => id, readSource: scope,
          fetch: async id => { calls++; return id; }, fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); navigate("B"); flush(); await settle(); assert.equal(calls, 2);
    navigate("A"); flush(); assert.equal(query.loading(), false); assert.equal(query.data(), "A");
    await settle(); assert.equal(calls, 2); dispose();
    `,
  ],
  [
    "non-SSE keyed revisits paint from cache while revalidating in the background",
    `
    let query, context, navigate, calls = 0, release;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext({ userId: "user" });
      createMemo(KabiroReads({ value: context, get children() {
        const [id, set] = createSignal("A"); navigate = set;
        query = createAsyncRead({ scope: id, dedupeKey: id => id,
          fetch: id => { calls++; return calls < 3 ? Promise.resolve(id + "-v1") : new Promise(resolve => release = resolve); }, fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); navigate("B"); flush(); await settle(); assert.equal(calls, 2);
    navigate("A"); flush(); assert.equal(query.loading(), false); assert.equal(query.data(), "A-v1");
    await settle(); assert.equal(calls, 3); release("A-v2"); await settle(); assert.equal(query.data(), "A-v2"); dispose();
    `,
  ],
  [
    "inactive cached scopes become stale and paint while revalidating",
    `
    let query, context, navigate, calls = 0, release;
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        const [id, set] = createSignal("A"); navigate = set;
        query = createAsyncRead({ scope: id, dedupeKey: id => id, readSource: scope,
          fetch: id => { calls++; return calls < 3 ? Promise.resolve(id) : new Promise(resolve => release = resolve); }, fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); navigate("B"); flush(); await settle();
    streams.at(-1).dispatchEvent(new MessageEvent("invalidate", { data: JSON.stringify(scope("A")) }));
    navigate("A"); flush(); assert.equal(query.data(), "A"); assert.equal(query.loading(), false);
    await settle(); assert.equal(calls, 3); release("fresh-A"); await settle(); assert.equal(query.data(), "fresh-A"); dispose();
    `,
  ],
  [
    "settled cache is bounded LRU and cleared across identity epochs",
    `
    let context, setUser;
    const dispose = createRoot(end => {
      const [user, set] = createSignal("first"); setUser = set;
      context = createKabiroReadsContext({ userId: user }); return end;
    });
    await settle();
    for (let i = 0; i < 64; i++) await context.fetchShared(String(i), new AbortController().signal, async () => i);
    assert.equal(context.settled("0", true).value, 0);
    await context.fetchShared("64", new AbortController().signal, async () => 64);
    assert.equal(context.settled("1"), undefined); assert.equal(context.settled("0").value, 0);
    const epoch = context.sessionEpoch(); setUser("second"); flush(); await settle();
    assert.ok(context.sessionEpoch() > epoch); assert.equal(context.settled("0"), undefined);
    await context.fetchShared("private", new AbortController().signal, async () => "second");
    context.markNeedsAuth(); assert.equal(context.settled("private"), undefined); dispose();
    `,
  ],
  [
    "identity changes hide same-scope settled data until the new read settles",
    `
    let context, query, setUser, release, calls = 0;
    const dispose = createRoot(end => {
      const [user, set] = createSignal("first"); setUser = set;
      context = createKabiroReadsContext({ userId: user });
      createMemo(KabiroReads({ value: context, get children() {
        query = createAsyncRead({ scope: () => "A", dedupeKey: id => id,
          fetch: () => ++calls === 1 ? Promise.resolve("private-first") : new Promise(resolve => release = resolve), fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); assert.equal(query.data(), "private-first"); setUser("second"); flush(); await settle();
    assert.equal(query.data(), undefined); assert.equal(query.loading(), true);
    release("private-second"); await settle(); assert.equal(query.data(), "private-second"); dispose();
    `,
  ],
  [
    "reconnect groups duplicate keys and updates every consumer once",
    `
    let context, calls = 0; const queries = [];
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        for (let i = 0; i < 12; i++) {
          const query = createAsyncRead({ scope: () => String(i % 2), dedupeKey: id => id,
            readSource: scope, fetch: async id => id + ":" + ++calls, fallbackError: "failed" });
          queries.push(query); createMemo(query.data);
        } return "mounted";
      }})); return end;
    });
    await settle(); assert.equal(calls, 2); context.retry(); await settle(); assert.equal(calls, 4);
    for (let i = 0; i < queries.length; i++) assert.equal(queries[i].data(), queries[i % 2].data()); dispose();
    `,
  ],
  [
    "in-flight invalidations preserve the request and collapse into one trailing refresh",
    `
    let context, query, calls = 0, signal; const releases = [], timers = new Map(); let nextTimer = 0;
    globalThis.setTimeout = fn => { const id = ++nextTimer; timers.set(id, fn); return id; };
    globalThis.clearTimeout = id => timers.delete(id);
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        query = createAsyncRead({ scope: () => "A", dedupeKey: id => id, readSource: scope,
          fetch: (_id, s) => { signal = s; calls++; return new Promise(resolve => releases.push(resolve)); }, fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle();
    for (let i = 0; i < 5; i++) {
      streams.at(-1).dispatchEvent(new MessageEvent("invalidate", { data: JSON.stringify(scope("A")) }));
      for (const [id, fn] of timers) { timers.delete(id); fn(); }
    }
    assert.equal(calls, 1); assert.equal(signal.aborted, false);
    releases.shift()("before"); await settle(); assert.equal(calls, 2);
    releases.shift()("after"); await settle(); assert.equal(query.data(), "after"); assert.equal(context.settled("A").stale, false); dispose();
    `,
  ],
  [
    "cache seeding cannot overwrite a newer local mutation or fire a stale success callback",
    `
    let context, query, navigate; const successes = [];
    const dispose = createRoot(end => {
      context = createKabiroReadsContext();
      createMemo(KabiroReads({ value: context, get children() {
        const [id, set] = createSignal("A"); navigate = set;
        query = createAsyncRead({ scope: id, dedupeKey: id => id, readSource: scope, fetch: async id => id,
          onSuccess: value => successes.push(value), fallbackError: "failed" });
        createMemo(query.data); return "mounted";
      }})); return end;
    });
    await settle(); navigate("B"); flush(); await settle(); successes.length = 0;
    navigate("A"); flush(); query.mutate("newer-local"); flush(); await settle();
    assert.equal(query.data(), "newer-local"); assert.deepEqual(successes, []);
    navigate("B"); flush(); await settle(); navigate("A"); flush(); await settle();
    assert.equal(query.data(), "newer-local"); dispose();
    `,
  ],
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
