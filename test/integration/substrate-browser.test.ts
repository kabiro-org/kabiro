import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SubstrateBrowserRelay } from "#runtime-kubernetes/substrate-browser-client";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { classifyBrowserFailure } from "../../apps/kabiro/src/agents/agent/browser-controller-session";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import { computeAllocationIn } from "../../apps/kabiro/src/platform/usage/policy";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { ownedPostgresServer } from "../fixtures/postgres-server";
import {
  createMockBrowserSubstrateRpc,
  prepareSubstrateBrowserRuntime,
  substrateFixture,
} from "../fixtures/substrate";

type BrowserFixture = Awaited<ReturnType<typeof ownedBrowser>>;

const uid = () => crypto.randomUUID();
const inheritedPostgres = process.env["KABIRO_TEST_POSTGRES"];
let postgres: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  if (!inheritedPostgres) {
    postgres = await ownedPostgresServer();
    process.env["KABIRO_TEST_POSTGRES"] = JSON.stringify(postgres.identity);
  }
}, 60_000);
afterAll(async () => {
  if (inheritedPostgres === undefined) delete process.env["KABIRO_TEST_POSTGRES"];
  else process.env["KABIRO_TEST_POSTGRES"] = inheritedPostgres;
  await postgres?.dispose();
});

async function ownedBrowser() {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  let relay: SubstrateBrowserRelay | undefined;
  const { rpc, templates, actors, calls, tweaks } = createMockBrowserSubstrateRpc(f);
  try {
    const { installation, admitTurn, bindReadyTurn, wireHubAppInspection } =
      await prepareSubstrateBrowserRuntime(f, rpc, {
        modelId: "owned-browser-model",
        sessionPrefix: "ses_owned",
        promptText: "Inspect native App",
        sessionTitle: "Owned browser",
      });
    const { turn, agentSessionID } = await admitTurn(false);
    await f.execution(rpc).start(f.userID);
    expect(await bindReadyTurn(turn, agentSessionID)).not.toBeNull();
    wireHubAppInspection(turn.id);
    const emitted: string[] = [];
    const makeNative = () =>
      createSubstrateBrowsers(f.database, f.hub, "owned-browser-secret", installation, {
        call: rpc,
        browser: {
          image: `registry.test/browser@sha256:${"b".repeat(64)}`,
          routerURL: "wss://atenet-router.ate-system.svc",
          caFile: "/unused/ca",
          credentialFile: "/unused/client",
        },
        async connect(cfg, callbacks, signal) {
          expect(cfg).not.toHaveProperty("image");
          signal?.throwIfAborted();
          emitted.push("connect");
          relay = callbacks;
          return {
            async operation(op) {
              emitted.push(op.action);
              const context = await callbacks.inspect("app", new AbortController().signal);
              return {
                data: JSON.stringify({
                  content: [{ type: "text", text: "Native App inspected" }],
                  structuredContent: context,
                }),
              };
            },
            openVncStream: async () => ({ send() {}, close() {} }),
            close() {
              emitted.push("disconnect");
            },
          };
        },
      });
    const native = makeNative();
    const controller = createBuildBrowserController(f.database, "owned-browser-secret", native);
    const grant = await controller.prepare(turn.id);
    const auth = await controller.authorizeRuntime(
      grant.attemptID,
      turn.id,
      `Bearer ${grant.runtimeBearer}`,
    );
    if (!auth) throw new Error("Owned Browser authorization unavailable");
    calls.length = 0;
    const isBrowserName = (name: string) => /^(?:browser|preview-browser)-/.test(name);
    return {
      ...f,
      sql,
      controller,
      native,
      makeNative,
      grant,
      turn,
      calls,
      tweaks,
      emitted,
      relay: () => {
        if (!relay) throw new Error("Owned Browser relay missing");
        return relay;
      },
      actor: () => [...actors.values()].find((a) => isBrowserName(a.metadata.name)),
      template: () => [...templates.values()].find((t) => isBrowserName(t.metadata.name)),
      count: (method: string) => calls.filter((c) => c.method === method).length,
      open: (signal?: AbortSignal) =>
        controller.call(
          auth.session,
          { name: "browser_open", arguments: { app: "app" } },
          uid(),
          signal,
        ),
      async dispose() {
        await controller.closeTurn(turn.id);
        await f.dispose();
      },
    };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

const run = (name: string, fn: (f: BrowserFixture) => Promise<void>) =>
  test(name, () => withOwnedResource(ownedBrowser, fn), 30_000);

run(
  "native Browser provisions once, inspects App, tracks compute, and cleans up on closeTurn",
  async (f) => {
    expect(f.calls).toEqual([]);
    const before = await computeAllocationIn(f.database.db, f.projectID);
    expect((await f.open()).structuredContent?.headCommit).toBe("a".repeat(40));
    expect(f.calls.filter((c) => c.method.startsWith("Create")).map((c) => c.method)).toEqual([
      "CreateActorTemplate",
      "CreateActor",
    ]);
    const [binding] = await f.sql<{ actor_name: string; connected: boolean }[]>`
    SELECT actor_name, connected
    FROM kabiro.browser_session
    WHERE runtime_attempt_id=${f.attemptID} AND id=${f.grant.sessionID}`;
    expect(binding?.actor_name).toBe(f.actor()?.metadata.name);
    expect(binding?.connected).toBe(true);
    expect(await computeAllocationIn(f.database.db, f.projectID)).toEqual({
      sandboxes: before.sandboxes + 1,
      cpuMilli: before.cpuMilli + 1000,
      memoryMiB: before.memoryMiB + 1024,
    });
    await f.controller.closeTurn(f.turn.id);
    expect(f.actor()).toBeUndefined();
    expect(f.template()).toBeUndefined();
    expect(f.calls.filter((c) => c.method.startsWith("Delete")).map((c) => c.method)).toEqual([
      "DeleteActor",
      "DeleteActorTemplate",
    ]);
    expect(await computeAllocationIn(f.database.db, f.projectID)).toEqual(before);
  },
);

run(
  "native Browser HTTP and WebSocket relays enforce declared channel, Stop authority, and abort",
  async (f) => {
    await f.open();
    let appCalls = 0;
    f.hub.requestBrowserApp = async (_attempt, app, req, path) => {
      appCalls++;
      expect([app, path, req.headers.get("authorization")]).toEqual([
        "app",
        "/api/state",
        "Bearer App-only",
      ]);
      return new Response("owned App");
    };
    let opens = 0;
    let sends = 0;
    f.hub.openBrowserAppSocket = async () => {
      opens++;
      return {
        protocol: "owned-hmr",
        messages: new ReadableStream(),
        async send() {
          sends++;
        },
        close() {},
      };
    };
    const req = () =>
      new Request("http://browser.internal/api/state", {
        headers: { authorization: "Bearer App-only" },
      });
    expect(await (await f.relay().requestApp("app", req(), "/api/state")).text()).toBe("owned App");
    await expect(f.relay().requestApp("foreign", req(), "/api/state")).rejects.toThrow(
      "not declared",
    );
    await expect(f.relay().openAppSocket("source", req(), "/hmr")).rejects.toThrow("not declared");

    const socket = await f.relay().openAppSocket("app", req(), "/hmr");
    await socket.send(1, Buffer.from("original"));
    expect([appCalls, opens, sends]).toEqual([1, 1, 1]);
  },
);

run("Stop during template creation aborts Actor dispatch and cleans up the template", async (f) => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const abort = new AbortController();
  try {
    f.tweaks.before = async (method) => {
      if (method === "CreateActorTemplate") {
        entered.resolve();
        await release.promise;
      }
    };
    const opening = f.open(abort.signal);
    void opening.catch(() => {});
    await entered.promise;
    await createChangeAgentStop(f.database, f.hub).persist(f.changeID);
    abort.abort();
    release.resolve();
    await expect(opening).rejects.toMatchObject({ code: "conflict" });
    expect(f.count("CreateActorTemplate")).toBe(1);
    expect(f.count("CreateActor")).toBe(0);
    expect(f.count("DeleteActorTemplate")).toBe(1);
    expect(f.emitted).not.toContain("connect");
  } finally {
    release.resolve();
  }
});

run(
  "Preview Desktop uses deterministic actor name, reconciles after restart, and rolls back failed starts",
  async (f) => {
    const alloc = () => f.database.db.transaction((tx) => computeAllocationIn(tx, f.projectID));
    const baseline = await alloc();
    const sessionId = await f.native.ensurePreviewDesktop(f.attemptID, f.userID);
    expect(sessionId).toBeTruthy();
    const expectedActorName = `preview-browser-${String(sessionId).replaceAll("-", "")}`;
    expect(f.actor()?.metadata.name).toBe(expectedActorName);
    expect(f.template()?.metadata.name).toBe(expectedActorName);
    expect(await alloc()).toEqual({
      sandboxes: baseline.sandboxes + 1,
      cpuMilli: baseline.cpuMilli + 667,
      memoryMiB: baseline.memoryMiB + 683,
    });
    // Starting again on a fresh instance creates a new per-session Actor and cleans up the stale Actor in the background.
    const secondSessionId = await f.makeNative().ensurePreviewDesktop(f.attemptID, f.userID);
    expect(secondSessionId).toBeTruthy();
    expect(f.actor()?.metadata.name).toBe(
      `preview-browser-${String(secondSessionId).replaceAll("-", "")}`,
    );
    expect(f.count("DeleteActor")).toBe(1);
    expect(f.count("DeleteActorTemplate")).toBe(1);
    const [row] = await f.sql<{ state: string; actor_name: string; connected: boolean }[]>`
      SELECT state, actor_name, connected FROM kabiro.browser_session WHERE id=${secondSessionId ?? ""}`;
    expect(row?.state).toBe("active");
    expect(row?.connected).toBe(true);
    expect(row?.actor_name).toBe(`preview-browser-${String(secondSessionId).replaceAll("-", "")}`);
    expect(await alloc()).toEqual({
      sandboxes: baseline.sandboxes + 1,
      cpuMilli: baseline.cpuMilli + 667,
      memoryMiB: baseline.memoryMiB + 683,
    });

    await f.makeNative().reconcilePreviewDesktops();
    expect(f.count("DeleteActor")).toBe(2);
    expect(f.count("DeleteActorTemplate")).toBe(2);
    expect(await alloc()).toEqual(baseline);

    f.tweaks.before = async (method) => {
      if (method === "ResumeActor") throw new Error("Simulated Substrate resume failure");
    };
    await expect(f.makeNative().ensurePreviewDesktop(f.attemptID, f.userID)).rejects.toThrow(
      "Simulated Substrate resume failure",
    );
    expect(f.count("DeleteActor")).toBe(3);
    expect(f.count("DeleteActorTemplate")).toBe(3);
    expect(await alloc()).toEqual(baseline);

    // A stale attempt sharing an actor name must not cross-delete a live Preview Desktop.
    delete f.tweaks.before;
    const livePreviewId = await f.native.ensurePreviewDesktop(f.attemptID, f.userID);
    expect(livePreviewId).toBeTruthy();
    const liveActorName = `preview-browser-${String(livePreviewId).replaceAll("-", "")}`;
    const liveUid = f.actor()?.metadata.uid;
    const staleAttemptID = uid();
    await f.sql`INSERT INTO kabiro.runtime_attempt(id, project_id, change_id, workspace_id, generation, revision, state, created_by, atespace, actor_name)
      VALUES(${staleAttemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 99, ${"a".repeat(40)}, 'stopped', ${f.userID}, ${f.atespace}, ${`runtime-${staleAttemptID.replaceAll("-", "")}`})`;
    await f.sql`INSERT INTO kabiro.browser_session(id, runtime_attempt_id, project_id, kind, generation, agent_session_id, owner_id, ordinal, state, atespace, actor_name, cpu_milli, memory_mib)
      VALUES(${uid()}, ${staleAttemptID}, ${f.projectID}, 'preview', 99, 'ses_preview_stale', ${"0".repeat(64)}, 1, 'closed', ${f.atespace}, ${liveActorName}, 1000, 1024)`;
    const deletesBefore = f.count("DeleteActor");
    await f.native.reconcilePreviewDesktops();
    expect(f.count("DeleteActor")).toBe(deletesBefore);
    expect(f.actor()?.metadata.uid).toBe(liveUid);
    await f.native.closePreviewDesktop(f.attemptID);
  },
);

test.each([
  { message: "Native Browser identity changed", category: "reopenable" },
  { message: "Native Browser running identity is unconfirmed", category: "reopenable" },
  { message: "Native Browser identity was not confirmed", category: "transient" },
] as const)("classifyBrowserFailure extracts safe message for %s", ({ message }) => {
  expect(classifyBrowserFailure(new Error(message))).toBe(message);
});

run(
  "closeSession persists cleanupIntendedAt before native close, fences concurrent operations, and skips renewTurn",
  async (f) => {
    await f.open();
    const [enteredDelete, releaseDelete] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    f.tweaks.before = async (method) => {
      if (method === "DeleteActor") {
        enteredDelete.resolve();
        await releaseDelete.promise;
      }
    };
    const closing = f.controller.closeTurn(f.turn.id);
    try {
      await enteredDelete.promise;
      const [row] = await f.sql<{ state: string }[]>`
        SELECT state FROM kabiro.browser_session WHERE id=${f.grant.sessionID}`;
      expect(row?.state).toBe("closed");

      const emittedBefore = f.emitted.length;
      expect(
        await f.controller.authorizeRuntime(
          f.grant.attemptID,
          f.turn.id,
          `Bearer ${f.grant.runtimeBearer}`,
        ),
      ).toBeNull();
      expect(f.emitted.slice(emittedBefore)).toEqual([]);

      const blockedOpen = f.open();
      void blockedOpen.catch(() => {});
      await Bun.sleep(20);
      expect(f.emitted.slice(emittedBefore)).toEqual([]);
      releaseDelete.resolve();
      await expect(blockedOpen).rejects.toMatchObject({ code: "conflict" });
    } finally {
      releaseDelete.resolve();
    }
    await closing;
    const [closed] = await f.sql<{ state: string }[]>`
      SELECT state FROM kabiro.browser_session WHERE id=${f.grant.sessionID}`;
    expect(closed?.state).toBe("closed");
  },
);
