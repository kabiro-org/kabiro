import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SubstrateBrowserRelay } from "#runtime-kubernetes/substrate-browser-client";
import { createSubstrateControl } from "#runtime-kubernetes/substrate-control";
import {
  classifyBrowserFailure,
  createBuildBrowserController,
} from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import { activeSandboxesIn } from "../../apps/kabiro/src/platform/usage/policy";
import { applyEnv, sha, withOwnedResource } from "../fixtures/integration-helpers";
import { ownedPostgresServer } from "../fixtures/postgres-server";
import {
  createMockBrowserSubstrateRpc,
  prepareSubstrateBrowserRuntime,
  substrateFixture,
} from "../fixtures/substrate";

let restorePgEnv: (() => void) | undefined;
let postgres: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  if (!process.env["KABIRO_TEST_POSTGRES"]) {
    postgres = await ownedPostgresServer();
    restorePgEnv = applyEnv({ KABIRO_TEST_POSTGRES: JSON.stringify(postgres.identity) });
  }
}, 60_000);
afterAll(async () => {
  restorePgEnv?.();
  await postgres?.dispose();
});

async function ownedBrowser() {
  const f = await substrateFixture(sha("a"), "ticket");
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
    const native = createSubstrateBrowsers(
      f.database,
      f.hub,
      "owned-browser-secret",
      installation,
      {
        call: createSubstrateControl(rpc),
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
              return {
                data: JSON.stringify({
                  content: [{ type: "text", text: "Native App inspected" }],
                  page: "/",
                }),
              };
            },
            openRecordingStream: async () => ({
              body: new ReadableStream<Uint8Array<ArrayBuffer>>({
                start(c) {
                  c.enqueue(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]));
                  c.close();
                },
              }),
              contentLength: 8,
            }),
            downloadRecording: async () => Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]),
            close: () => void emitted.push("disconnect"),
          };
        },
      },
    );
    const controller = createBuildBrowserController(f.database, "owned-browser-secret", native);
    const grant = await controller.prepare(turn.id);
    const auth = await controller.authorizeRuntime(
      grant.attemptID,
      turn.id,
      `Bearer ${grant.runtimeBearer}`,
    );
    if (!auth) throw new Error("Browser auth unavailable");
    calls.length = 0;
    const isBrowser = (name: string) => /^browser-/.test(name);
    return {
      ...f,
      sql,
      controller,
      grant,
      turn,
      calls,
      tweaks,
      emitted,
      relay: () => {
        if (!relay) throw new Error("Relay missing");
        return relay;
      },
      actor: () => [...actors.values()].find((a) => isBrowser(a.metadata.name)),
      template: () => [...templates.values()].find((t) => isBrowser(t.metadata.name)),
      count: (method: string) => calls.filter((c) => c.method === method).length,
      open: (signal?: AbortSignal) =>
        controller.call(auth.session, { name: "browser_open", arguments: { app: "app" } }, signal),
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

const run = (name: string, fn: (f: Awaited<ReturnType<typeof ownedBrowser>>) => Promise<void>) =>
  test(name, () => withOwnedResource(ownedBrowser, fn), 30_000);

run(
  "native Browser provisions once, relays HTTP/WS channels, tracks compute, and cleans up on closeTurn",
  async (f) => {
    expect(f.calls).toEqual([]);
    const before = await activeSandboxesIn(f.database.db, f.projectID);
    expect((await f.open()).structuredContent?.headCommit).toBe(sha("a"));
    expect(f.calls.filter((c) => c.method.startsWith("Create")).map((c) => c.method)).toEqual([
      "CreateActorTemplate",
      "CreateActor",
    ]);
    const [binding] = await f.sql<{ actor_name: string; connected: boolean }[]>`
    SELECT actor_name, connected FROM kabiro.browser_session WHERE runtime_attempt_id=${f.attemptID} AND id=${f.grant.sessionID}`;
    expect([
      binding?.actor_name,
      binding?.connected,
      await activeSandboxesIn(f.database.db, f.projectID),
    ]).toEqual([f.actor()?.metadata.name, true, before + 1]);

    let [appCalls, opens, sends] = [0, 0, 0];
    f.hub.requestBrowserApp = async (_a, app, req, path) => {
      appCalls++;
      expect([app, path, req.headers.get("authorization")]).toEqual([
        "app",
        "/api/state",
        "Bearer App-only",
      ]);
      return new Response("owned App");
    };
    f.hub.openBrowserAppSocket = async () => {
      opens++;
      return {
        protocol: "owned-hmr",
        messages: new ReadableStream(),
        send: async () => {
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

    await f.controller.closeTurn(f.turn.id);
    expect([f.actor(), f.template(), await activeSandboxesIn(f.database.db, f.projectID)]).toEqual([
      undefined,
      undefined,
      before,
    ]);
    expect(f.calls.filter((c) => c.method.startsWith("Delete")).map((c) => c.method)).toEqual([
      "DeleteActor",
      "DeleteActorTemplate",
    ]);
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
    expect([
      f.count("CreateActorTemplate"),
      f.count("CreateActor"),
      f.count("DeleteActorTemplate"),
    ]).toEqual([1, 0, 1]);
    expect(f.emitted).not.toContain("connect");
  } finally {
    release.resolve();
  }
});

run(
  "closeSession persists closed state before native close and fences concurrent operations",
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
      expect(
        (
          await f.sql<
            { state: string }[]
          >`SELECT state FROM kabiro.browser_session WHERE id=${f.grant.sessionID}`
        )[0]?.state,
      ).toBe("closed");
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
    expect(
      (
        await f.sql<
          { state: string }[]
        >`SELECT state FROM kabiro.browser_session WHERE id=${f.grant.sessionID}`
      )[0]?.state,
    ).toBe("closed");
  },
);

test.each([
  "Native Browser identity changed",
  "Native Browser running identity is unconfirmed",
  "Native Browser identity was not confirmed",
] as const)("classifyBrowserFailure extracts safe message for %s", (message) => {
  expect(classifyBrowserFailure(new Error(message))).toBe(message);
});
