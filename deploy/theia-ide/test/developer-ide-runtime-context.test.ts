import { expect, test } from "bun:test";
import { fixtureValue } from "../../../test/fixtures/value";
import {
  applyProcessDelta,
  KabiroRuntimeContext,
  kabiroProcessActionPath,
  kabiroTerminalClosePath,
  kabiroTerminalPath,
  runtimePreparationCopy,
} from "../kabiro-ide-extension/src/browser/kabiro-runtime-context";

const base =
  "http://developer.1.h3000.editor.runtime.localhost:3000/editor/11111111-1111-4111-8111-111111111111/1/";
const runtime = {
  workspaceID: "22222222-2222-4222-8222-222222222222",
  attemptID: "33333333-3333-4333-8333-333333333333",
};
const other = "44444444-4444-4444-8444-444444444444";
const rtJson = (overrides: Record<string, unknown>, status = 200) =>
  Response.json(
    { ...runtime, failure: null, writerState: "human", canWrite: true, ...overrides },
    { status },
  );
const makeCtx = (fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
  new KabiroRuntimeContext(() => base, fn);

test("paths, selection fencing, explicit preparation, and no polling loop", async () => {
  const prefix = `/editor/11111111-1111-4111-8111-111111111111/1/__kabiro/workspaces/${runtime.workspaceID}/runtime/${runtime.attemptID}`;
  expect(kabiroTerminalPath(runtime, "terminal-a", base)).toBe(`${prefix}/terminal/terminal-a`);
  expect(kabiroTerminalClosePath(runtime, "terminal-a", base)).toBe(
    `${prefix}/terminals/terminal-a`,
  );
  expect(kabiroProcessActionPath(runtime, "app-web", "restart", base)).toBe(
    `${prefix}/processes/app-web/restart`,
  );

  // Selection reads passively & discards stale Workspace responses.
  const first = Promise.withResolvers<Response>();
  const calls: Array<{ path: string; method: string }> = [];
  const ctx = makeCtx(async (input, init) => {
    calls.push({ path: String(input), method: init?.method ?? "GET" });
    return String(input).includes(runtime.workspaceID)
      ? first.promise
      : rtJson({ workspaceID: other, attemptID: null, state: "stopped" });
  });
  ctx.select(runtime.workspaceID);
  ctx.select(other);
  await Bun.sleep(0);
  expect(ctx.value).toMatchObject({ workspaceID: other, state: "stopped" });
  first.resolve(rtJson({ state: "ready" }));
  await Bun.sleep(0);
  expect(ctx.value?.workspaceID).toBe(other);
  expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  expect(calls.every((c) => !c.path.endsWith("/ensure"))).toBe(true);

  // Explicit preparation deduplicates and fences Workspace switches.
  const preparing = Promise.withResolvers<Response>();
  const pCalls: string[] = [];
  const pCtx = makeCtx(async (input, init) => {
    pCalls.push(init?.method ?? "GET");
    if (init?.method === "POST") return preparing.promise;
    return rtJson({
      workspaceID: String(input).includes(other) ? other : runtime.workspaceID,
      attemptID: null,
      state: "stopped",
    });
  });
  pCtx.select(runtime.workspaceID);
  await Bun.sleep(0);
  const req = pCtx.prepare();
  expect(pCtx.value?.state).toBe("starting");
  await pCtx.prepare();
  expect(pCalls).toEqual(["GET", "POST"]);
  pCtx.select(other);
  await Bun.sleep(0);
  preparing.resolve(rtJson({ state: "ready" }));
  await req;
  expect(pCtx.value).toMatchObject({ workspaceID: other, state: "stopped" });
  expect(pCalls).toEqual(["GET", "POST", "GET"]);

  // Purely event-driven (no background polling) and native failures settle in one fetch.
  let pollCalls = 0;
  const noPoll = makeCtx(async () => {
    pollCalls++;
    return rtJson({ state: "starting" });
  });
  noPoll.select(runtime.workspaceID);
  await Bun.sleep(40);
  expect(noPoll.value?.state).toBe("starting");
  expect(pollCalls).toBe(1);
  noPoll.dispose();

  const failCalls: string[] = [];
  const nativeFail = makeCtx(async (_i, init) => {
    failCalls.push(init?.method ?? "GET");
    return rtJson({
      state: "failed",
      failure: "Native execution crashed; the original Actor was retained",
    });
  });
  nativeFail.select(runtime.workspaceID);
  await Bun.sleep(25);
  expect(failCalls).toEqual(["GET"]);
  expect(runtimePreparationCopy(nativeFail.value)).toContain("original Actor was retained");
  expect(runtimePreparationCopy(nativeFail.value)).not.toContain("Start fresh");
  expect("startFresh" in nativeFail).toBe(false);
});

test("quiet observation, 409 activity refresh, and failed preparation retention", async () => {
  let state = "stopped";
  const calls: string[] = [];
  const ctx = makeCtx(async (_i, init) => {
    calls.push(init?.method ?? "GET");
    if (init?.method === "POST") state = "ready";
    return rtJson({ attemptID: state === "ready" ? runtime.attemptID : null, state });
  });
  const states: string[] = [];
  ctx.subscribe((v) => v && states.push(v.state));
  ctx.select(runtime.workspaceID);
  expect(ctx.allowsWrite(other)).toBe(false);
  expect(ctx.allowsWrite(runtime.workspaceID)).toBe(false);
  await Bun.sleep(0);
  expect(ctx.allowsWrite(runtime.workspaceID)).toBe(true);
  ctx.select(runtime.workspaceID);
  expect(ctx.allowsWrite(runtime.workspaceID)).toBe(true);
  await Bun.sleep(0);
  await ctx.observe();
  await ctx.use();
  expect(states).toEqual(["loading", "stopped"]);
  state = "ready";
  await ctx.observe();
  await ctx.observe();
  expect(states).toEqual(["loading", "stopped", "ready"]);
  state = "stopped";
  await ctx.observe();
  await ctx.use();
  expect(ctx.value?.state).toBe("stopped");
  expect(calls.filter((m) => m === "POST")).toHaveLength(0);
  await ctx.prepare();
  expect(ctx.value?.state).toBe("ready");
  expect(calls.filter((m) => m === "POST")).toHaveLength(1);

  // Activity never wakes paused compute; 409 triggers observe().
  let aState = "ready";
  const aCalls: string[] = [];
  const aCtx = makeCtx(async (input, init) => {
    const action = fixtureValue(String(input).split("/").at(-1), "action");
    aCalls.push(`${init?.method ?? "GET"}:${action}`);
    if (action === "activity") return new Response(null, { status: 409 });
    if (init?.method === "POST") aState = "ready";
    return rtJson({ state: aState });
  });
  aCtx.select(runtime.workspaceID);
  await Bun.sleep(0);
  aState = "paused";
  await aCtx.observe();
  await aCtx.use();
  expect(aCtx.value?.state).toBe("paused");
  expect(aCalls.filter((c) => c === "POST:ensure")).toHaveLength(0);
  await aCtx.prepare();
  expect(aCtx.value).toMatchObject({ attemptID: runtime.attemptID, state: "ready" });
  aState = "paused";
  await aCtx.use();
  expect(aCtx.value?.state).toBe("paused");
  expect(aCalls.filter((c) => c === "POST:ensure")).toHaveLength(1);

  // Failed explicit preparation & capacity-wait 503 stay visible across observations until retried.
  const fCalls: string[] = [];
  const fCtx = makeCtx(async (_i, init) => {
    fCalls.push(init?.method ?? "GET");
    if (init?.method === "POST") throw new Error("Original Start outcome is unconfirmed");
    return rtJson({ state: "stopped" });
  });
  fCtx.select(runtime.workspaceID);
  await Bun.sleep(0);
  await fCtx.prepare();
  expect(fCtx.value?.state).toBe("failed");
  expect(fCtx.value?.failure).toContain("unconfirmed");
  await fCtx.observe();
  await fCtx.use();
  expect(fCalls.filter((m) => m === "POST")).toHaveLength(1);

  const capErr =
    "Waiting for available compute capacity — no worker has room for this Workspace yet. Your files are safe; retry shortly.";
  let [serverState, capReady] = ["stopped", false];
  const capCalls: string[] = [];
  const capCtx = makeCtx(async (_i, init) => {
    const m = init?.method ?? "GET";
    capCalls.push(m);
    if (m === "POST") {
      serverState = capReady ? "ready" : "starting";
      return capReady
        ? rtJson({ state: "ready" }, 202)
        : Response.json({ error: capErr }, { status: 503 });
    }
    return rtJson({ state: serverState });
  });
  capCtx.select(runtime.workspaceID);
  await Bun.sleep(0);
  await capCtx.prepare();
  expect(capCtx.value).toMatchObject({ state: "failed", failure: capErr });
  await capCtx.observe();
  expect(capCtx.value).toMatchObject({
    attemptID: runtime.attemptID,
    state: "failed",
    failure: capErr,
  });
  expect(capCalls).toEqual(["GET", "POST", "GET"]);
  capReady = true;
  await capCtx.prepare();
  expect(capCtx.value).toMatchObject({
    attemptID: runtime.attemptID,
    state: "ready",
    failure: null,
  });
  serverState = "paused";
  await capCtx.observe();
  expect(capCtx.value).toMatchObject({
    attemptID: runtime.attemptID,
    state: "paused",
    failure: null,
  });
});

test.each([
  [undefined, "Select a Workspace to use its environment."],
  [
    { ...runtime, state: "stopped", failure: null },
    "Environment stopped. Start it when you need a terminal or preview.",
  ],
  [
    { ...runtime, state: "paused", failure: null },
    "Environment paused. Resume to use terminals or previews — you can still browse files.",
  ],
  [
    { ...runtime, state: "starting", failure: null },
    "Starting environment… Your open files stay intact.",
  ],
  [
    { ...runtime, state: "failed", failure: "Dev Container build failed" },
    "Dev Container build failed",
  ],
] as const)("runtimePreparationCopy describes state %o honestly", (input, expected) => {
  expect(runtimePreparationCopy(input)).toBe(expected);
  expect(
    runtimePreparationCopy({
      ...runtime,
      state: "failed",
      failure: `restore failed ${"criu log line ".repeat(60)}`,
    }).length,
  ).toBeLessThanOrEqual(241);
});

test("applyProcessDelta appends output, updates metadata, clears nullable fields, and removes processes", () => {
  const initial = [
    { name: "setup", label: "Project setup", state: "running" as const, output: "init\n" },
    { name: "app", label: "Web", state: "running" as const, output: "boot\n", exitCode: 1 },
  ];
  const afterAppend = applyProcessDelta(initial, {
    updated: [{ name: "app", outputAppend: "ready\n", exitCode: null }],
  });
  expect(afterAppend).toEqual([
    { name: "setup", label: "Project setup", state: "running", output: "init\n" },
    { name: "app", label: "Web", state: "running", output: "boot\nready\n" },
  ]);
  const afterRemove = applyProcessDelta(afterAppend, {
    removed: ["setup"],
    updated: [{ name: "app-api", label: "API", state: "starting", output: "starting\n" }],
  });
  expect(afterRemove.map((p) => p.name)).toEqual(["app", "app-api"]);
});

test("Pause recovers from lost response, deduplicates retries, and fences Workspace switches", async () => {
  const pending = Promise.withResolvers<Response>();
  const calls: Array<{ path: string; method: string }> = [];
  let [state, canWrite, failPause] = ["ready", false, false];
  const ctx = makeCtx(async (input, init) => {
    const path = String(input);
    calls.push({ path, method: init?.method ?? "GET" });
    if (path.endsWith("/pause")) {
      if (failPause) throw new Error("Owned lost Pause response");
      return pending.promise;
    }
    if (path.endsWith("/ensure")) state = "ready";
    return rtJson({
      workspaceID: path.includes(other) ? other : runtime.workspaceID,
      state,
      canWrite,
    });
  });
  ctx.select(runtime.workspaceID);
  await Bun.sleep(0);
  await ctx.pause();
  expect(calls.filter((c) => c.path.endsWith("/pause"))).toHaveLength(0);
  canWrite = true;
  await ctx.observe();
  failPause = true;
  await ctx.pause();
  expect(ctx.value).toMatchObject({ ...runtime, state: "failed" });
  expect(ctx.value?.failure).toContain("Pause status could not be confirmed");
  failPause = false;
  const paused = ctx.pause();
  await ctx.pause();
  expect(calls.filter((c) => c.path.endsWith("/pause"))).toHaveLength(2);
  state = "paused";
  pending.resolve(Response.json({ id: runtime.attemptID, state }));
  await paused;
  expect(ctx.value).toMatchObject({ ...runtime, state: "paused" });
  await ctx.prepare();
  expect(ctx.value).toMatchObject({ ...runtime, state: "ready" });

  const slowPause = Promise.withResolvers<Response>();
  const racer = makeCtx(async (input, init) =>
    init?.method === "POST"
      ? slowPause.promise
      : rtJson({
          workspaceID: String(input).includes(other) ? other : runtime.workspaceID,
          state: "ready",
        }),
  );
  racer.select(runtime.workspaceID);
  await Bun.sleep(0);
  const inFlight = racer.pause();
  racer.select(other);
  await Bun.sleep(0);
  slowPause.resolve(Response.json({ id: runtime.attemptID, state: "paused" }));
  await inFlight;
  expect(racer.value).toMatchObject({ workspaceID: other, state: "ready" });
});
