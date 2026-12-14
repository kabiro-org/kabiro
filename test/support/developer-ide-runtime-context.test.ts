import { expect, test } from "bun:test";
import {
  KabiroRuntimeContext,
  kabiroProcessActionPath,
  kabiroTerminalClosePath,
  kabiroTerminalPath,
  runtimePreparationCopy,
} from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-runtime-context";
import { fixtureValue } from "../fixtures/value";

const base =
  "http://developer.1.h3000.editor.runtime.localhost:3000/editor/11111111-1111-4111-8111-111111111111/1/";
const runtime = {
  workspaceID: "22222222-2222-4222-8222-222222222222",
  attemptID: "33333333-3333-4333-8333-333333333333",
};
const other = "44444444-4444-4444-8444-444444444444";

test("terminal and process paths capture their original Workspace and Runtime Attempt", () => {
  const prefix = `/editor/11111111-1111-4111-8111-111111111111/1/__kabiro/workspaces/${runtime.workspaceID}/runtime/${runtime.attemptID}`;
  expect(kabiroTerminalPath(runtime, "terminal-a", base)).toBe(`${prefix}/terminal/terminal-a`);
  expect(kabiroTerminalClosePath(runtime, "terminal-a", base)).toBe(
    `${prefix}/terminals/terminal-a`,
  );
  expect(kabiroProcessActionPath(runtime, "app-web", "restart", base)).toBe(
    `${prefix}/processes/app-web/restart`,
  );
});

test("source selection only reads compute state and discards a delayed answer from an old Workspace", async () => {
  const first = Promise.withResolvers<Response>();
  const calls: Array<{ path: string; method: string }> = [];
  const context = new KabiroRuntimeContext(
    () => base,
    async (input, init) => {
      calls.push({ path: String(input), method: init?.method ?? "GET" });
      if (String(input).includes(runtime.workspaceID)) return first.promise;
      return Response.json({
        workspaceID: other,
        attemptID: null,
        state: "stopped",
        failure: null,
      });
    },
  );
  context.select(runtime.workspaceID);
  context.select(other);
  await Bun.sleep(0);
  expect(context.value).toMatchObject({ workspaceID: other, state: "stopped" });
  first.resolve(Response.json({ ...runtime, state: "ready", failure: null }));
  await Bun.sleep(0);
  expect(context.value?.workspaceID).toBe(other);
  expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  expect(calls.every((c) => !c.path.endsWith("/ensure"))).toBe(true);
});

test("only explicit preparation starts compute and its lost response cannot affect another selected Workspace", async () => {
  const preparing = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const context = new KabiroRuntimeContext(
    () => base,
    async (input, init) => {
      calls.push(init?.method ?? "GET");
      if (init?.method === "POST") return preparing.promise;
      return Response.json({
        workspaceID: String(input).includes(other) ? other : runtime.workspaceID,
        attemptID: null,
        state: "stopped",
        failure: null,
      });
    },
  );
  context.select(runtime.workspaceID);
  await Bun.sleep(0);
  const requested = context.prepare();
  expect(context.value?.state).toBe("starting");
  await context.prepare();
  expect(calls).toEqual(["GET", "POST"]);
  context.select(other);
  await Bun.sleep(0);
  preparing.resolve(Response.json({ ...runtime, state: "ready", failure: null }));
  await requested;
  expect(context.value).toMatchObject({ workspaceID: other, state: "stopped" });
  expect(calls).toEqual(["GET", "POST", "GET"]);
});

test("quiet observation follows external compute transitions without waking compute on authority or activity", async () => {
  let state = "stopped";
  const calls: string[] = [];
  const context = new KabiroRuntimeContext(
    () => base,
    async (_input, init) => {
      calls.push(init?.method ?? "GET");
      if (init?.method === "POST") state = "ready";
      return Response.json({
        workspaceID: runtime.workspaceID,
        attemptID: state === "ready" ? runtime.attemptID : null,
        state,
        failure: null,
      });
    },
  );
  const states: string[] = [];
  context.subscribe((v) => {
    if (v) states.push(v.state);
  });
  context.select(runtime.workspaceID);
  context.setWritable(other, true);
  context.setWritable(runtime.workspaceID, false);
  await Bun.sleep(0);
  context.setWritable(runtime.workspaceID, true);
  await context.observe();
  await context.use();
  expect(states).toEqual(["loading", "stopped"]);
  expect(calls.filter((m) => m === "POST")).toHaveLength(0);
  state = "ready";
  await context.observe();
  await context.observe();
  expect(states).toEqual(["loading", "stopped", "ready"]);
  // After external stop, authority changes and typing never auto-start compute.
  state = "stopped";
  await context.observe();
  context.setWritable(runtime.workspaceID, true);
  await context.use();
  expect(context.value?.state).toBe("stopped");
  expect(calls.filter((m) => m === "POST")).toHaveLength(0);
  await context.prepare();
  expect(context.value?.state).toBe("ready");
  expect(calls.filter((m) => m === "POST")).toHaveLength(1);
});

test("Source activity never wakes paused compute; 409 refreshes and explicit preparation resumes the original Attempt", async () => {
  let state = "ready";
  const calls: string[] = [];
  const context = new KabiroRuntimeContext(
    () => base,
    async (input, init) => {
      const action = fixtureValue(String(input).split("/").at(-1), "action");
      calls.push(`${init?.method ?? "GET"}:${action}`);
      if (action === "activity") return new Response(null, { status: 409 });
      if (init?.method === "POST") state = "ready";
      return Response.json({ ...runtime, state, failure: null });
    },
  );
  context.select(runtime.workspaceID);
  context.setWritable(runtime.workspaceID, true);
  await Bun.sleep(0);
  state = "paused";
  await context.observe();
  await context.use();
  expect(context.value?.state).toBe("paused");
  expect(calls.filter((c) => c === "POST:ensure")).toHaveLength(0);
  await context.prepare();
  expect(context.value).toMatchObject({ attemptID: runtime.attemptID, state: "ready" });
  expect(calls.filter((c) => c === "POST:ensure")).toHaveLength(1);
  // 409 from activity when server just paused triggers observe() to refresh state.
  state = "paused";
  await context.use();
  expect(context.value?.state).toBe("paused");
  expect(calls.filter((c) => c === "POST:ensure")).toHaveLength(1);
});

test("failed explicit preparation stays visible and is never repeated by observations or typing", async () => {
  const calls: string[] = [];
  const context = new KabiroRuntimeContext(
    () => base,
    async (_input, init) => {
      calls.push(init?.method ?? "GET");
      if (init?.method === "POST") throw new Error("Original Start outcome is unconfirmed");
      return Response.json({ ...runtime, state: "stopped", failure: null });
    },
  );
  context.select(runtime.workspaceID);
  context.setWritable(runtime.workspaceID, true);
  await Bun.sleep(0);
  await context.prepare();
  expect(context.value?.state).toBe("failed");
  expect(context.value?.failure).toContain("unconfirmed");
  await context.observe();
  await context.use();
  expect(calls.filter((m) => m === "POST")).toHaveLength(1);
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
    { ...runtime, state: "pausing", failure: null },
    "Pausing environment for everyone… Your files are saved.",
  ],
  [
    { ...runtime, state: "starting", failure: null },
    "Starting environment… Your open files stay intact.",
  ],
  [
    { ...runtime, state: "resuming", failure: null },
    "Starting environment… Your open files stay intact.",
  ],
  [
    { ...runtime, state: "stopping", failure: null },
    "Stopping environment… Your open files stay intact.",
  ],
  [
    { ...runtime, state: "failed", failure: "Dev Container build failed" },
    "Dev Container build failed",
  ],
  [
    { ...runtime, state: "resuming", failure: `restore failed ${"criu log line ".repeat(60)}` },
    "Could not confirm environment resume. Your files are safe — check status before retrying.",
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

test("capacity-wait 503 on ensure stays visible across starting observations until retried and ready", async () => {
  const capacityError =
    "Waiting for available compute capacity — no worker has room for this Workspace yet. Your files are safe; retry shortly.";
  let serverState = "stopped";
  let capacityAvailable = false;
  const calls: string[] = [];
  const context = new KabiroRuntimeContext(
    () => base,
    async (_input, init) => {
      const method = init?.method ?? "GET";
      calls.push(method);
      if (method === "POST") {
        serverState = "starting";
        if (!capacityAvailable) return Response.json({ error: capacityError }, { status: 503 });
        serverState = "ready";
        return Response.json({ ...runtime, state: "ready", failure: null }, { status: 202 });
      }
      return Response.json({ ...runtime, state: serverState, failure: null });
    },
  );
  context.select(runtime.workspaceID);
  context.setWritable(runtime.workspaceID, true);
  await Bun.sleep(0);
  await context.prepare();
  expect(context.value).toMatchObject({ state: "failed", failure: capacityError });
  await context.observe();
  expect(context.value).toMatchObject({
    attemptID: runtime.attemptID,
    state: "failed",
    failure: capacityError,
  });
  expect(calls).toEqual(["GET", "POST", "GET"]);
  capacityAvailable = true;
  await context.prepare();
  expect(context.value).toMatchObject({
    attemptID: runtime.attemptID,
    state: "ready",
    failure: null,
  });
  serverState = "paused";
  await context.observe();
  expect(context.value).toMatchObject({
    attemptID: runtime.attemptID,
    state: "paused",
    failure: null,
  });
});

test("native failures and unconfirmed resumes settle in one fetch with no polling or Start fresh", async () => {
  for (const [state, failure, expected] of [
    [
      "failed",
      "Native execution crashed; the original Actor was retained",
      "original Actor was retained",
    ],
    [
      "resuming",
      "Kabirobox resume outcome is unconfirmed: reply lost",
      "Could not confirm environment resume",
    ],
  ] as const) {
    const calls: string[] = [];
    const context = new KabiroRuntimeContext(
      () => base,
      async (_input, init) => {
        calls.push(init?.method ?? "GET");
        return Response.json({ ...runtime, state, failure });
      },
    );
    context.select(runtime.workspaceID);
    await Bun.sleep(25);
    expect(calls).toEqual(["GET"]);
    expect(runtimePreparationCopy(context.value)).toContain(expected);
    expect(runtimePreparationCopy(context.value)).not.toContain("Start fresh");
    expect("startFresh" in context).toBe(false);
  }
});

test("Pause shows pending immediately, recovers after a lost response, and blocks observers or stale Workspaces", async () => {
  const pending = Promise.withResolvers<Response>();
  const calls: Array<{ path: string; method: string }> = [];
  let state = "ready";
  let failPause = false;
  const context = new KabiroRuntimeContext(
    () => base,
    async (input, init) => {
      const path = String(input);
      calls.push({ path, method: init?.method ?? "GET" });
      if (path.endsWith("/pause")) {
        if (failPause) throw new Error("Owned lost Pause response");
        return pending.promise;
      }
      if (path.endsWith("/ensure")) state = "ready";
      return Response.json({
        ...runtime,
        workspaceID: path.includes(other) ? other : runtime.workspaceID,
        state,
        failure: null,
      });
    },
  );
  context.select(runtime.workspaceID);
  await Bun.sleep(0);
  // Observers cannot pause.
  await context.pause();
  expect(calls.filter((c) => c.path.endsWith("/pause"))).toHaveLength(0);
  // Lost Pause surfaces pause-uncertain and allows retry.
  context.setWritable(runtime.workspaceID, true);
  failPause = true;
  await context.pause();
  expect(context.value).toMatchObject({ ...runtime, state: "pause-uncertain" });
  expect(context.value?.failure).toContain("Pause status could not be confirmed");
  // Successful retry shows pending immediately and deduplicates concurrent calls.
  failPause = false;
  const paused = context.pause();
  expect(context.value).toMatchObject({ ...runtime, state: "pausing" });
  await context.pause();
  expect(calls.filter((c) => c.path.endsWith("/pause"))).toHaveLength(2);
  state = "paused";
  pending.resolve(Response.json({ id: runtime.attemptID, state }));
  await paused;
  expect(context.value).toMatchObject({ ...runtime, state: "paused" });
  // Resumes only explicitly, and a delayed Pause cannot overwrite another selected Workspace.
  await context.prepare();
  expect(context.value).toMatchObject({ ...runtime, state: "ready" });
  const slowPause = Promise.withResolvers<Response>();
  const racer = new KabiroRuntimeContext(
    () => base,
    async (input, init) => {
      if (init?.method === "POST") return slowPause.promise;
      return Response.json({
        ...runtime,
        workspaceID: String(input).includes(other) ? other : runtime.workspaceID,
        state: "ready",
        failure: null,
      });
    },
  );
  racer.select(runtime.workspaceID);
  await Bun.sleep(0);
  racer.setWritable(runtime.workspaceID, true);
  const inFlight = racer.pause();
  racer.select(other);
  await Bun.sleep(0);
  slowPause.resolve(Response.json({ id: runtime.attemptID, state: "paused" }));
  await inFlight;
  expect(racer.value).toMatchObject({ workspaceID: other, state: "ready" });
});

test("standalone IDE tabs boundedly refresh preparing states, stop when settled or disposed, and embedded tabs stay event-driven", async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const setWindow = (standalone: boolean) => {
    const win: Record<string, unknown> = {};
    win["parent"] = standalone ? win : {};
    (globalThis as { window?: unknown }).window = win;
  };
  try {
    // Standalone: "starting" -> "resuming" -> "ready" settles automatically and stops.
    setWindow(true);
    const states = ["starting", "resuming", "ready"];
    let idx = 0;
    const standalone = new KabiroRuntimeContext(
      () => base,
      async () =>
        Response.json({
          ...runtime,
          state: states[Math.min(idx++, states.length - 1)],
          failure: null,
        }),
      { baseMs: 5, maxMs: 10, maxAttempts: 10 },
    );
    standalone.select(runtime.workspaceID);
    await Bun.sleep(60);
    expect(standalone.value?.state).toBe("ready");
    expect(idx).toBe(3);
    standalone.dispose();

    // Standalone: dispose cancels pending refresh; failure disables refresh.
    let disposedCalls = 0;
    const disposable = new KabiroRuntimeContext(
      () => base,
      async () => {
        disposedCalls++;
        return Response.json({ ...runtime, state: "starting", failure: null });
      },
      { baseMs: 15, maxMs: 20, maxAttempts: 10 },
    );
    disposable.select(runtime.workspaceID);
    await Bun.sleep(5);
    disposable.dispose();
    await Bun.sleep(40);
    expect(disposedCalls).toBe(1);

    // Embedded (window.parent !== window): stays event-driven with no timer re-fetches.
    setWindow(false);
    let embeddedCalls = 0;
    const embedded = new KabiroRuntimeContext(
      () => base,
      async () => {
        embeddedCalls++;
        return Response.json({ ...runtime, state: "starting", failure: null });
      },
      { baseMs: 5, maxMs: 10, maxAttempts: 10 },
    );
    embedded.select(runtime.workspaceID);
    await Bun.sleep(40);
    expect(embedded.value?.state).toBe("starting");
    expect(embeddedCalls).toBe(1);
    embedded.dispose();
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});
