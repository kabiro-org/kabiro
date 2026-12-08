import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/workspace/workspace";
import { deriveWorkspaceID } from "./client";
import {
  applyEditorObservedReady,
  editorFrameOverlayMessage,
  editorPlaceholderMessage,
  initialEditorPhase,
  markEditorFailed,
  markEditorReadyMessage,
  markEditorWorkspaceSelected,
  resetEditorForScopeChange,
  resumeEditorFromFailure,
  setEditorSlowPhase,
} from "./developer-ide-model";
import { developerIDEOrigin } from "./developer-ide-origin";
import {
  createDeveloperIDESession,
  createWaitTimers,
  postWorkspaceSelection,
} from "./developer-ide-session";
import {
  applySourceChecked,
  applySourceObserved,
  beginSourceCheck,
  beginSourceObservation,
  initialSourcePhase,
  sourceWaitDetailMessage,
} from "./developer-ide-source-model";
import { boundedSourceBody } from "./source-body";
import { type InitialSourceSeed, materializeInitialSource } from "./source-initialization";
import { createWorkspaceSourceProtocol } from "./source-protocol";
import {
  classifySourceLease,
  isFrozenLease,
  isLiveServiceLease,
  type SubstrateSourceLeaseRow,
} from "./substrate-source-state";

describe("substrate source lease state", () => {
  const workspaceID = "11111111-1111-4111-8111-111111111111";
  const projectID = "22222222-2222-4222-8222-222222222222";
  const actorUID = "33333333-3333-4333-8333-333333333333";
  const seedID = "44444444-4444-4444-8444-444444444444";
  const checkpointID = "55555555-5555-4555-8555-555555555555";
  const otherCheckpointID = "66666666-6666-4666-8666-666666666666";
  const digest = "a".repeat(64);
  const seed = {
    version: 1 as const,
    id: seedID,
    workspaceID,
    projectID,
    repositoryURL: "https://example.invalid/repo.git",
    revision: "b".repeat(40),
    branch: "main",
  };
  const checkpoint = {
    id: checkpointID,
    workspaceID,
    actorUID,
    writerEpoch: 2,
    generation: 1,
    bundle: { version: 1 as const, bytes: 128, sha256: digest, chunks: [digest] },
  };
  const baseRow = (overrides: Partial<SubstrateSourceLeaseRow> = {}): SubstrateSourceLeaseRow => ({
    workspaceID,
    actorUID,
    owner: "actor",
    writerEpoch: 1,
    writable: true,
    generation: 0,
    checkpointID: null,
    checkpoint: null,
    serviceBase: null,
    seed: null,
    seedConfirmedAt: null,
    ...overrides,
  });

  test("classifies all 8 source lease phases and rejects inconsistent invariants", () => {
    const confirmedAt = new Date("2026-01-01T00:00:00Z");
    for (const [overrides, phase, live, frozen] of [
      [
        {
          owner: "service",
          actorUID: null,
          writable: true,
          serviceBase: seedID,
          seed,
          seedConfirmedAt: null,
        },
        "seed-pending",
        true,
        false,
      ],
      [
        {
          owner: "service",
          actorUID: null,
          writable: true,
          serviceBase: seedID,
          seed,
          seedConfirmedAt: confirmedAt,
        },
        "seed-ready",
        true,
        false,
      ],
      [
        {
          owner: "service",
          actorUID,
          writable: true,
          generation: 1,
          checkpoint,
          serviceBase: checkpointID,
        },
        "service-live",
        true,
        false,
      ],
      [
        {
          owner: "service",
          actorUID,
          writable: false,
          generation: 1,
          checkpointID: otherCheckpointID,
          checkpoint,
          serviceBase: checkpointID,
        },
        "service-freezing",
        false,
        false,
      ],
      [
        {
          owner: "service",
          actorUID,
          writable: false,
          generation: 1,
          checkpointID,
          checkpoint,
          serviceBase: seedID,
        },
        "service-frozen",
        false,
        true,
      ],
      [{ owner: "actor", writable: true }, "actor-live", false, false],
      [
        { owner: "actor", writable: false, checkpointID: otherCheckpointID, checkpoint: null },
        "actor-freezing",
        false,
        false,
      ],
      [
        { owner: "actor", writable: false, generation: 1, checkpointID, checkpoint },
        "actor-frozen",
        false,
        true,
      ],
    ] as const) {
      const classified = classifySourceLease(baseRow(overrides));
      expect(classified.phase).toBe(phase);
      expect(isLiveServiceLease(classified)).toBe(live);
      expect(isFrozenLease(classified)).toBe(frozen);
    }

    for (const [overrides, msg] of [
      [{ owner: "service", serviceBase: null }, "Independent Source owner is unconfirmed"],
      [{ owner: "actor", actorUID: null }, "Source owner changed"],
      [{ owner: "actor", writable: false, checkpointID: null }, "Source freeze is unconfirmed"],
      [
        { owner: "service", serviceBase: seedID, writable: true, checkpointID },
        "Source freeze is unconfirmed",
      ],
    ] as const)
      expect(() => classifySourceLease(baseRow(overrides))).toThrow(msg);
  });
});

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
    const failed = markEditorFailed(ready, "Connection dropped");
    expect(failed.kind === "failed" && failed.wasReady).toBe(true);
    const resumed = resumeEditorFromFailure(failed);
    expect(resumed.kind === "ready" && resumed.selectedWorkspaceID).toBe("ws-1");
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

describe("source initialization, protocol routing, and body bounds", () => {
  test("materializeInitialSource preserves edited files and refuses missing/foreign/symlink trees", async () => {
    const root = await mkdtemp(join(tmpdir(), "kabiro-initial-source-"));
    try {
      const seed: InitialSourceSeed = {
        version: 1,
        id: crypto.randomUUID(),
        workspaceID: crypto.randomUUID(),
        projectID: crypto.randomUUID(),
        repositoryURL: "https://forge.test/owned/repository.git",
        revision: "a".repeat(40),
        branch: "main",
      };
      const base = join(root, seed.workspaceID, seed.id);
      await mkdir(join(base, "project"), { recursive: true });
      await writeFile(join(base, "initial-source.json"), JSON.stringify(seed));
      await writeFile(join(base, "project", "edited.txt"), "saved before first compute\n");
      for (const confirmed of [true, false]) {
        await materializeInitialSource("/must-not-execute", root, seed, confirmed);
        expect(await readFile(join(base, "project", "edited.txt"), "utf8")).toBe(
          "saved before first compute\n",
        );
      }

      for (const failure of [
        "missing-tree",
        "missing-marker",
        "foreign-marker",
        "symlink-project",
      ] as const) {
        const badSeed: InitialSourceSeed = {
          ...seed,
          id: crypto.randomUUID(),
          revision: "b".repeat(40),
        };
        const badBase = join(root, badSeed.workspaceID, badSeed.id);
        if (failure !== "missing-tree") {
          await mkdir(badBase, { recursive: true });
          if (failure === "symlink-project") await symlink(root, join(badBase, "project"));
          else await mkdir(join(badBase, "project"));
          if (failure !== "missing-marker")
            await writeFile(
              join(badBase, "initial-source.json"),
              JSON.stringify({
                ...badSeed,
                ...(failure === "foreign-marker" ? { projectID: crypto.randomUUID() } : {}),
              }),
            );
        }
        await expect(
          materializeInitialSource("/must-not-execute", root, badSeed, true),
        ).rejects.toThrow();
        if (failure === "missing-marker")
          await expect(
            materializeInitialSource("/must-not-execute", root, badSeed, false),
          ).rejects.toThrow("Unconfirmed existing Source was preserved");
      }
    } finally {
      await rm(root, { recursive: true });
    }
  });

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
