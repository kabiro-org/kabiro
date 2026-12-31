import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { deriveWorkspaceID } from "./client";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { createWorkspaceSSHGateway } from "./ssh-gateway";

test.each(["startup", "restart"])("SSH close awaits %s spawn", async (stage) => {
  await withTempDir("kabiro-ssh-close-", async (root) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const barrier = Bun.serve({
      port: 0,
      fetch: async () => {
        entered.resolve();
        await release.promise;
        return new Response("ready");
      },
    });
    const binary = join(root, "gateway");
    const pids = join(root, "pids");
    await writeFile(pids, "");
    await writeFile(
      binary,
      `#!${process.execPath}\nimport { appendFile, readFile } from "node:fs/promises";
const file = ${JSON.stringify(pids)};
await appendFile(file, process.pid + "\\n");
const first = (await readFile(file, "utf8")).trim().split("\\n").length === 1;
if (${JSON.stringify(stage)} === "startup" || !first) await fetch(${JSON.stringify(barrier.url.href)});
console.log(JSON.stringify({ listenAddr: "127.0.0.1:2222", hostKeyFingerprint: "test" }));
if (${JSON.stringify(stage)} === "restart" && first) process.exit(0);
await Bun.sleep(60_000);
`,
    );
    await chmod(binary, 0o755);
    const gateway = createWorkspaceSSHGateway({
      database: {} as never,
      sshKeys: {} as never,
      runtimeHub: {} as never,
      runtimeController: {} as never,
      runtimeAccess: { revokeOwner() {} } as never,
      kabiroOrigin: "http://localhost",
      env: {},
    });
    const start = gateway.startProcess({
      httpPort: 1234,
      listenPort: 2222,
      binaryPath: binary,
      restartBackoffBaseMs: 10,
    });
    try {
      if (stage === "restart") await start;
      await entered.promise;
      let settled = false;
      const close = gateway.close();
      expect(gateway.close()).toBe(close);
      void close.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      release.resolve();
      await Promise.all([start, close]);
      const children = (await readFile(pids, "utf8")).trim().split("\n").map(Number);
      expect(children.length).toBe(stage === "startup" ? 1 : 2);
      for (const pid of children) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      release.resolve();
      await gateway.close();
      await barrier.stop(true);
    }
  });
});
import {
  boundedSourceBody,
  createWorkspaceSourceController,
  createWorkspaceSourceProtocol,
} from "./source-controller";

test.each([
  "send",
  "new",
  "delete",
  "stop",
  "undo",
  "discard",
  "rename",
  "compact",
  "send-failure",
])("Personal Coding %s completion stays with Session A after selecting B", async (operation) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=development",
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
    import assert from "node:assert/strict";
    import { createRoot, flush } from "solid-js";
    import { createPersonalCodingController } from ${JSON.stringify(new URL("./personal-coding-state.ts", import.meta.url).pathname)};
    const gate = Promise.withResolvers(); let controller, failed = 0;
    const drafts = new Map(); globalThis.localStorage = { getItem: key => drafts.get(key) ?? null, setItem: (key, value) => drafts.set(key, value), removeItem: key => drafts.delete(key) };
    const view = sessionId => ({ workspaceID: "workspace", availableModels: [], sessionId, sessionTitle: sessionId, available: true, state: "idle", sessions: [], messages: [], dirtyFiles: [] });
    globalThis.fetch = async (url, init) => {
      if (url.endsWith("getPersonalCodingView")) return Response.json({ result: view(JSON.parse(init.body).options.sessionId ?? "default") });
      return gate.promise;
    };
    const turn = async () => { await new Promise(setImmediate); flush(); };
    const dispose = createRoot(end => {
      controller = createPersonalCodingController({ projectID: () => "project", workspaceID: () => "workspace", enabled: () => true }, () => true); return end;
    }); flush(); await turn();
    controller.selectSession("A"); flush(); await turn(); controller.setDraft("draft A"); flush();
    const pending = ${{ send: 'controller.sendPrompt({ text: "Build A", mode: "build" }, () => failed++)', new: "controller.newSession()", delete: 'controller.deleteSession("A")', stop: "controller.stop()", undo: "controller.undoLast()", discard: "controller.discard()", rename: 'controller.renameSession("A", "Renamed")', compact: "controller.compactSession()", "send-failure": 'controller.sendPrompt({ text: "Build A", mode: "build" }, () => failed++)' }[operation]};
    controller.selectSession("B"); flush(); await turn(); controller.setDraft("draft B"); flush();
    ${operation === "send-failure" ? 'gate.reject(new Error("A failed late"));' : 'gate.resolve(Response.json({ result: view("A") }));'}
    await pending; flush(); await turn();
    assert.equal(controller.sessionKey(), "workspace:B"); assert.equal(controller.view()?.sessionId, "B");
    assert.equal(controller.draft(), "draft B"); assert.equal(controller.lastError(), ""); assert.equal(failed, 0);
    controller.selectSession("A"); flush(); await turn(); assert.equal(controller.draft(), "draft A"); dispose();
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
});

test.each(["send", "stop", "undo", "compact", "discard"])(
  "default Personal Coding %s dispatches the loaded Session A identity",
  async (operation) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { createRoot, flush } from "solid-js";
    import { createPersonalCodingController } from ${JSON.stringify(new URL("./personal-coding-state.ts", import.meta.url).pathname)};
    let controller; const calls = [];
    const view = { workspaceID: "workspace", availableModels: [], sessionId: "A", available: true, state: "idle", sessions: [], messages: [], dirtyFiles: [] };
    globalThis.fetch = async (url, init) => { if (!url.endsWith("getPersonalCodingView")) calls.push(JSON.parse(init.body)); return Response.json({ result: view }); };
    const turn = async () => { await new Promise(setImmediate); flush(); };
    const dispose = createRoot(end => { controller = createPersonalCodingController({ projectID: () => "project", workspaceID: () => "workspace", enabled: () => true }, () => true); return end; });
    flush(); await turn(); assert.equal(controller.view()?.sessionId, "A");
    await ${{ send: 'controller.sendPrompt({ text: "Build A", mode: "build" })', stop: "controller.stop()", undo: "controller.undoLast()", compact: "controller.compactSession()", discard: "controller.discard()" }[operation]};
    assert.equal((calls[0].input ?? calls[0].options).sessionId, "A"); dispose();
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

test.each(["new", "delete", "rename-other"])(
  "Personal Coding %s has an explicit selected-session outcome",
  async (operation) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { createRoot, flush } from "solid-js";
    import { createPersonalCodingController } from ${JSON.stringify(new URL("./personal-coding-state.ts", import.meta.url).pathname)};
    let controller;
    const view = sessionId => ({ workspaceID: "workspace", availableModels: [], sessionId, sessionTitle: sessionId, available: true, state: "idle", sessions: [], messages: [], dirtyFiles: [] });
    globalThis.fetch = async (url, init) => Response.json({ result: view(url.endsWith("getPersonalCodingView") ? JSON.parse(init.body).options.sessionId ?? "default" : "C") });
    const turn = async () => { await new Promise(setImmediate); flush(); };
    const dispose = createRoot(end => { controller = createPersonalCodingController({ projectID: () => "project", workspaceID: () => "workspace", enabled: () => true }, () => true); return end; });
    flush(); await turn(); controller.selectSession("A"); flush(); await turn();
    await ${operation === "new" ? "controller.newSession()" : operation === "delete" ? 'controller.deleteSession("A")' : 'controller.renameSession("C", "Other")'};
    flush(); await turn();
    assert.equal(controller.sessionKey(), ${JSON.stringify(operation === "rename-other" ? "workspace:A" : "workspace:C")});
    assert.equal(controller.view()?.sessionId, ${JSON.stringify(operation === "rename-other" ? "A" : "C")}); dispose();
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

test.each(["success", "failure", "workspace-switch"])(
  "Personal Coding file diff A cannot overwrite B on %s",
  async (outcome) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { createPersonalCodingController } from ${JSON.stringify(new URL("./personal-coding-state.ts", import.meta.url).pathname)};
    const gates = new Map(); let controller, setWorkspace;
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("getPersonalCodingView")) return Response.json({ result: { workspaceID: body.workspaceId, availableModels: [], available: true, state: "idle", sessions: [], messages: [], dirtyFiles: [] } });
      const gate = Promise.withResolvers(); gates.set(body.id + ":" + body.input, gate); return gate.promise;
    };
    const turn = async () => { await new Promise(setImmediate); flush(); };
    const dispose = createRoot(end => {
      const [workspace, select] = createSignal("workspace"); setWorkspace = select;
      controller = createPersonalCodingController({ projectID: () => "project", workspaceID: workspace, enabled: () => true }, () => true); return end;
    }); flush(); await turn();
    const a = controller.openFileDiff("A.ts"); flush(); await turn();
    ${outcome === "workspace-switch" ? 'setWorkspace("workspace-B"); flush(); await turn();' : ""}
    const b = controller.openFileDiff("B.ts"); flush(); await turn();
    gates.get(${JSON.stringify(`${outcome === "workspace-switch" ? "workspace-B" : "workspace"}:B.ts`)}).resolve(Response.json({ result: { path: "B.ts", diff: "diff B" } })); await b; await turn();
    ${outcome === "failure" ? 'gates.get("workspace:A.ts").reject(new Error("late diff A"));' : 'gates.get("workspace:A.ts").resolve(Response.json({ result: { path: "A.ts", diff: "diff A" } }));'}
    await a; await turn();
    assert.deepEqual(controller.ui.activeDiff, { path: "B.ts", diff: "diff B" }); assert.equal(controller.ui.diffLoading, false); assert.equal(controller.lastError(), ""); dispose();
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

test("unstarted Workspace Source is paused, not permanently preparing", async () => {
  const row = {
    workspaceID: "workspace",
    projectID: "project",
    projectName: "Project",
    kind: "personal",
    ownerID: "user",
    accountID: "user",
    disabledAt: null,
    administratorSince: null,
    role: "developer",
    manageProject: false,
    actorUid: null,
  };
  const q = {
    from: () => q,
    innerJoin: () => q,
    leftJoin: () => q,
    where: () => q,
    limit: async () => [row],
  };
  const source = createWorkspaceSourceController(
    { db: { select: () => q } } as unknown as ReturnType<typeof createDatabase>,
    {
      sourceConnected: () => false,
      ready: () => false,
      request: async () => {
        throw new Error("Passive Source does not start compute");
      },
    },
  );
  expect((await source.ensure("workspace", "user")).state).toBe("paused");
  await source.close();
});

describe("workspace ID derivation", () => {
  test("derives deterministic personal and ticket workspace IDs", async () => {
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
      "files",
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
        new Request("http://kabiro.invalid/stat", { method: "POST", body: '{"path":"app.ts"}' }),
      ),
    ).toEqual(new TextEncoder().encode('{"path":"app.ts"}'));

    let canceledAbort = false;
    const ctrl = new AbortController();
    const pending = boundedSourceBody(
      new Request("http://kabiro.invalid/search", {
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
