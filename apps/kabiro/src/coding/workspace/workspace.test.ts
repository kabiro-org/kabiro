import { describe, expect, test } from "bun:test";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { APIRequestError } from "../../shared/api-client";
import { CommandError } from "../../shared/command-error";
import { deriveWorkspaceID } from "./client";
import { developerIDEOrigin } from "./developer-ide-origin";
import {
  createWaitTimers,
  retryPersonalWorkspaceStart,
  scheduleWorkspaceSelectionHandshake,
  WORKSPACE_SELECTION_RETRY_DELAYS_MS,
} from "./ide-handshake";
import {
  applyEditorObservedReady,
  applySourceChecked,
  applySourceObserved,
  beginSourceCheck,
  beginSourceObservation,
  createDeveloperIDESession,
  editorFrameOverlayMessage,
  editorPlaceholderMessage,
  initialEditorPhase,
  initialSourcePhase,
  markEditorFailed,
  markEditorReadyMessage,
  markEditorWorkspaceSelected,
  postWorkspaceSelection,
  resetEditorForScopeChange,
  resetEditorToLoadingFrame,
  resumeEditorFromFailure,
  setEditorSlowPhase,
  sourceWaitDetailMessage,
} from "./ide-messages";
import { selectWorkspaceState } from "./personal-coding";
import { boundedSourceBody } from "./source-controller";
import { createWorkspaceSourceProtocol } from "./source-protocol";

describe("developer IDE state, session, origin, and workspace ID derivation", () => {
  test("editor/source phase machines, session slots, wait timers, selection messages, origin, and workspace IDs", async () => {
    const preparing = initialEditorPhase();
    expect(editorPlaceholderMessage(preparing)).toBe("Preparing your editor…");
    const loaded = applyEditorObservedReady(preparing, 7, "ready");
    expect({ changedEpoch: loaded.changedEpoch, kind: loaded.phase.kind }).toEqual({
      changedEpoch: true,
      kind: "loading-frame",
    });
    expect(editorFrameOverlayMessage(loaded.phase)).toBe("Opening your editor…");
    const slow = setEditorSlowPhase(loaded.phase, true);
    expect(editorFrameOverlayMessage(slow)).toContain("still opening");
    const ready = markEditorWorkspaceSelected(markEditorReadyMessage(slow), "ws-1");
    expect(ready.kind === "ready" && ready.selectedWorkspaceID).toBe("ws-1");
    const failed = markEditorFailed({ ...ready, state: "failed" }, "Connection dropped");
    expect(failed.kind === "failed" && failed.wasReady).toBe(true);
    const resumed = resumeEditorFromFailure(failed);
    expect(resumed.kind === "ready" && resumed.selectedWorkspaceID).toBe("ws-1");
    expect(resumed.state).toBeUndefined();
    const preparingFailed = markEditorFailed({ ...preparing, state: "failed" }, "Pod failed");
    const preparingResumed = resumeEditorFromFailure(preparingFailed);
    expect(preparingResumed.kind).toBe("preparing");
    expect(preparingResumed.state).toBeUndefined();
    expect(resetEditorForScopeChange(resumed).kind).toBe("ready");

    const obs = beginSourceObservation(initialSourcePhase(), "ws-1", true);
    expect(obs.kind).toBe("observing");
    const paused = applySourceObserved(obs, "ws-1", {
      workspaceID: "ws-1",
      serviceID: "src-1",
      epoch: 1,
      state: "paused",
      failure: null,
    });
    expect({ done: paused.done, kind: paused.phase.kind }).toEqual({
      done: true,
      kind: "available",
    });
    expect(sourceWaitDetailMessage("paused")).toContain("resume compute");
    const checking = beginSourceCheck(obs, "ws-1", 1);
    expect(checking.kind).toBe("checking");
    expect(checking.checkMessage).toContain("check 1");
    const checked = applySourceChecked(
      "ws-1",
      { workspaceID: "ws-1", serviceID: "src-1", epoch: 1, state: "preparing", failure: null },
      1,
    );
    expect({ retry: checked.retryObservation, kind: checked.phase.kind }).toEqual({
      retry: true,
      kind: "observing",
    });
    const stopped = applySourceObserved(obs, "ws-1", {
      workspaceID: "ws-1",
      serviceID: "src-1",
      epoch: 1,
      state: "stopped",
      failure: null,
    });
    expect({ done: stopped.done, kind: stopped.phase.kind }).toEqual({
      done: true,
      kind: "unavailable",
    });

    const session = createDeveloperIDESession();
    expect(session.syncEditorScope("p1", true)).toBe(true);
    expect(session.syncEditorScope("p1", true)).toBe(false);
    expect(session.syncEditorScope("p2", true)).toBe(true);
    expect(session.consumeEditorAdmission(0)).toBe(true);
    expect(session.consumeEditorAdmission(0)).toBe(false);
    expect(session.consumeEditorAdmission(1)).toBe(true);
    expect(session.markNavigationSent("nav-1")).toBe(true);
    expect(session.markNavigationSent("nav-1")).toBe(false);
    session.resetNavigation();
    expect(session.markNavigationSent("nav-1")).toBe(true);
    const f1 = session.start("frameReload");
    const f2 = session.start("frameReload");
    expect(session.clearIfCurrent("frameReload", f1)).toBe(false);
    expect(session.clearIfCurrent("frameReload", f2)).toBe(true);
    const active = session.start("sourceObservation");
    session.abortAll();
    expect(active.signal.aborted).toBe(true);

    const timers = createWaitTimers({
      setTimeout(this: unknown, cb) {
        if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
        queueMicrotask(cb);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout(this: unknown) {
        if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      },
    });
    await expect(timers.pause(new AbortController().signal)).resolves.toBeUndefined();

    const posted: Array<{ message: unknown; origin: string }> = [];
    const frame = {
      contentWindow: {
        postMessage: (message: unknown, origin: string) => posted.push({ message, origin }),
      },
    } as unknown as HTMLIFrameElement;
    postWorkspaceSelection(frame, "https://editor.example", true, true, true, "ws-1", "ws-1");
    postWorkspaceSelection(
      frame,
      "https://editor.example",
      true,
      true,
      true,
      "ws-1",
      "ws-1",
      "ws-1",
    );
    postWorkspaceSelection(
      frame,
      "https://editor.example",
      true,
      true,
      true,
      "ws-2",
      "ws-2",
      "ws-1",
    );
    expect(posted).toEqual([
      {
        message: { type: "kabiro:select-workspace", workspaceID: "ws-1" },
        origin: "https://editor.example",
      },
      {
        message: { type: "kabiro:select-workspace", workspaceID: "ws-2" },
        origin: "https://editor.example",
      },
    ]);

    const owner = "01994a7d-0000-7000-8000-000000000001";
    expect(developerIDEOrigin("http://127.0.0.1:3000", owner, 1)).toBe(
      "http://01994a7d000070008000000000000001-1-h3000-editor.runtime.localhost:3000",
    );
    expect(developerIDEOrigin("http://127.0.0.1", owner, 1)).toBe(
      developerIDEOrigin("http://127.0.0.1:80", owner, 1),
    );
    expect(developerIDEOrigin("https://127.0.0.1", owner, 1)).toBe(
      developerIDEOrigin("https://127.0.0.1:443", owner, 1),
    );
    expect(new URL(developerIDEOrigin("http://127.0.0.1:443", owner, 1)).hostname).not.toBe(
      new URL(developerIDEOrigin("https://127.0.0.1:443", owner, 1)).hostname,
    );

    const projectID = "11111111-2222-3333-4444-555555555555";
    const userID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const changeID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    expect(await deriveWorkspaceID("personal", `${projectID}:${userID}`)).toBe(
      personalWorkspaceIdentity(projectID, userID).workspaceID,
    );
    expect(await deriveWorkspaceID("ticket", changeID)).toBe(
      ticketWorkspaceIdentity(changeID).workspaceID,
    );
  });
});

describe("source protocol routing and body bounds", () => {
  test("source protocol routes only file/watch ops and boundedSourceBody enforces 4MiB limit and cancellation", async () => {
    const workspace = crypto.randomUUID();
    const actor = crypto.randomUUID();
    const calls: unknown[][] = [];
    const response = new Response(new Uint8Array([1, 2, 3]));
    const protocol = createWorkspaceSourceProtocol({
      forward: async (...args) => {
        calls.push(args);
        return response;
      },
    });
    for (const op of ["", "/ensure", "/stop", "/unknown"])
      expect(
        await protocol(
          new Request(`https://kabiro.test/api/workspaces/${workspace}/source${op}`),
          actor,
        ),
      ).toBeUndefined();
    for (const path of [
      `/api/projects/${crypto.randomUUID()}/source-workspace/ensure`,
      `/api/changes/${crypto.randomUUID()}/source-workspace/ensure`,
      "/api/developer-ide",
      "/api/developer-ide/stop",
    ])
      expect(
        await protocol(new Request(`https://kabiro.test${path}`, { method: "POST" }), actor),
      ).toBeUndefined();
    expect(calls).toEqual([]);
    for (const op of [
      "stat",
      "list",
      "read",
      "write",
      "mkdir",
      "rename",
      "delete",
      "search",
      "events",
    ]) {
      const req = new Request(`https://kabiro.test/api/workspaces/${workspace}/source/${op}`, {
        method: op === "events" ? "GET" : "POST",
        ...(op === "events" ? {} : { body: new Uint8Array([4, 5, 6]) }),
      });
      expect(await protocol(req, actor)).toBe(response);
      expect(calls.at(-1)).toEqual([workspace, actor, op, req]);
    }

    let canceledOver = false;
    await expect(
      boundedSourceBody(
        new Request("http://kabiro.invalid/write", {
          method: "POST",
          headers: { "Content-Length": "1" },
          body: new ReadableStream<Uint8Array>({
            start: (c) => c.enqueue(new Uint8Array((4 << 20) + 1)),
            cancel: () => {
              canceledOver = true;
            },
          }),
        }),
      ),
    ).rejects.toThrow("4 MiB");
    expect(canceledOver).toBe(true);
    expect(
      await boundedSourceBody(
        new Request("http://kabiro.invalid/read", { method: "POST", body: '{"path":"app.ts"}' }),
      ),
    ).toEqual(new TextEncoder().encode('{"path":"app.ts"}'));

    let canceledAbort = false;
    const ctrl = new AbortController();
    const pending = boundedSourceBody(
      new Request("http://kabiro.invalid/write", {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          cancel: () => {
            canceledAbort = true;
          },
        }),
      }),
      ctrl.signal,
    );
    ctrl.abort(new Error("Source upload canceled"));
    await expect(pending).rejects.toThrow("Source upload canceled");
    expect(canceledAbort).toBe(true);
  });
});

describe("workspace self-healing startup transitions", () => {
  test.each([
    [true, "ready", "ready"],
    [true, "starting", "ready"],
    [false, "create-intended", "waking"],
    [false, "starting", "waking"],
    [false, "resuming", "waking"],
    [false, "ready", "waking"],
    [false, "paused", "stopped"],
    [false, "stopped", "stopped"],
    [false, "failed", "failed"],
    [false, null, "stopped"],
  ] as const)(
    "selectWorkspaceState(connected=%s, attemptState=%s) -> %s",
    (connected, attemptState, expected) => {
      expect(selectWorkspaceState(connected, attemptState)).toBe(expected);
    },
  );

  test.each([
    {
      name: "cancels immediately once workspace is selected",
      cancelAfterSends: 2,
      expectedSends: 2,
      expectedStalled: 0,
      expectedDelays: [500],
    },
    {
      name: "retries with bounded backoff and fires onStalled once when handshake hangs",
      cancelAfterSends: null,
      expectedSends: 1 + WORKSPACE_SELECTION_RETRY_DELAYS_MS.length,
      expectedStalled: 1,
      expectedDelays: [...WORKSPACE_SELECTION_RETRY_DELAYS_MS, 5_000],
    },
  ])(
    "scheduleWorkspaceSelectionHandshake: $name",
    ({ cancelAfterSends, expectedSends, expectedStalled, expectedDelays }) => {
      let sends = 0;
      let stalled = 0;
      const recordedDelays: number[] = [];
      const queue: Array<() => void> = [];
      let cancel!: () => void;
      cancel = scheduleWorkspaceSelectionHandshake({
        send: () => {
          sends++;
          if (cancelAfterSends !== null && sends >= cancelAfterSends) cancel();
        },
        onStalled: () => {
          stalled++;
        },
        timers: {
          setTimeout: (cb, ms) => {
            recordedDelays.push(ms);
            queue.push(cb);
            return queue.length as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: () => {},
        },
      });
      while (queue.length > 0) queue.shift()?.();
      expect({ sends, stalled, recordedDelays }).toEqual({
        sends: expectedSends,
        stalled: expectedStalled,
        recordedDelays: [...expectedDelays],
      });

      const ready = markEditorWorkspaceSelected(
        markEditorReadyMessage(applyEditorObservedReady(initialEditorPhase(), 3, "ready").phase),
        "ws-1",
      );
      const reloaded = resetEditorToLoadingFrame(ready);
      expect(reloaded).toMatchObject({
        kind: "loading-frame",
        attachment: { epoch: 3 },
        slow: false,
        reconnecting: false,
      });
    },
  );

  test.each([
    {
      name: "succeeds on first attempt",
      failuresBeforeSuccess: 0,
      abortOnCall: null,
      expectedCalls: 1,
      expectedWorkspaceID: "ws-ready",
    },
    {
      name: "recovers silently after two transient failures",
      failuresBeforeSuccess: 2,
      abortOnCall: null,
      expectedCalls: 3,
      expectedWorkspaceID: "ws-ready",
    },
    {
      name: "stops quietly after bounded retries exhaust",
      failuresBeforeSuccess: 10,
      abortOnCall: null,
      expectedCalls: 4,
      expectedWorkspaceID: undefined,
    },
    {
      name: "stops immediately when aborted",
      failuresBeforeSuccess: 10,
      abortOnCall: 1,
      expectedCalls: 1,
      expectedWorkspaceID: undefined,
    },
  ])(
    "retryPersonalWorkspaceStart: $name",
    async ({ failuresBeforeSuccess, abortOnCall, expectedCalls, expectedWorkspaceID }) => {
      let calls = 0;
      const discovered: string[] = [];
      const controller = new AbortController();
      const result = await retryPersonalWorkspaceStart(
        async () => {
          calls++;
          if (abortOnCall === calls) controller.abort();
          if (calls <= failuresBeforeSuccess) throw new Error("transient startup failure");
          return { workspaceId: "ws-ready" };
        },
        {
          signal: controller.signal,
          delaysMS: [1, 1, 1],
          onWorkspaceID: (id) => discovered.push(id),
        },
      );
      expect(calls).toBe(expectedCalls);
      expect(result).toBe(expectedWorkspaceID);
      expect(discovered).toEqual(expectedWorkspaceID ? [expectedWorkspaceID] : []);
    },
  );

  test.each([
    {
      name: "fails fast on 403 CommandError with 0 retries",
      makeError: () => new CommandError("forbidden", "Developers only"),
      failLimit: 10,
      expectedCalls: 1,
      expectedWorkspaceID: undefined,
    },
    {
      name: "fails fast on 400 CommandError with 0 retries",
      makeError: () => new CommandError("invalid", "Bad project ID"),
      failLimit: 10,
      expectedCalls: 1,
      expectedWorkspaceID: undefined,
    },
    {
      name: "fails fast on 401 APIRequestError with 0 retries",
      makeError: () => new APIRequestError(401, "Session expired"),
      failLimit: 10,
      expectedCalls: 1,
      expectedWorkspaceID: undefined,
    },
    {
      name: "fails fast on 403 APIRequestError with 0 retries",
      makeError: () => new APIRequestError(403, "Forbidden"),
      failLimit: 10,
      expectedCalls: 1,
      expectedWorkspaceID: undefined,
    },
    {
      name: "fails fast on 400 APIRequestError with 0 retries",
      makeError: () => new APIRequestError(400, "Bad request"),
      failLimit: 10,
      expectedCalls: 1,
      expectedWorkspaceID: undefined,
    },
    {
      name: "retries 503 CommandError unavailable with backoff",
      makeError: () => new CommandError("unavailable", "Substrate warming"),
      failLimit: 2,
      expectedCalls: 3,
      expectedWorkspaceID: "ws-recovered",
    },
    {
      name: "retries 503 APIRequestError with backoff",
      makeError: () => new APIRequestError(503, "Service unavailable"),
      failLimit: 2,
      expectedCalls: 3,
      expectedWorkspaceID: "ws-recovered",
    },
    {
      name: "retries network TypeError with backoff",
      makeError: () => new TypeError("Failed to fetch"),
      failLimit: 2,
      expectedCalls: 3,
      expectedWorkspaceID: "ws-recovered",
    },
  ])(
    "retryPersonalWorkspaceStart error classification: $name",
    async ({ makeError, failLimit, expectedCalls, expectedWorkspaceID }) => {
      let calls = 0;
      const result = await retryPersonalWorkspaceStart(
        async () => {
          calls++;
          if (calls <= failLimit) throw makeError();
          return { workspaceId: "ws-recovered" };
        },
        { delaysMS: [1, 1, 1] },
      );
      expect(calls).toBe(expectedCalls);
      expect(result).toBe(expectedWorkspaceID);
    },
  );
});
