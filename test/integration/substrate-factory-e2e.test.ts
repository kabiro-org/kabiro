import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { defaultExecutionPolicy } from "#domain/usage";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import {
  createDesktopVncHandler,
  type DesktopVncSocketData,
} from "../../apps/kabiro/src/coding/runtime/desktop-vnc";
import { createIdleCompute } from "../../apps/kabiro/src/coding/runtime/idle";
import { classifyWorkspaceProvisionPhase } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import {
  computeAllocationIn,
  createUsagePolicy,
} from "../../apps/kabiro/src/platform/usage/policy";
import { withOwnedResource } from "../fixtures/integration-helpers";
import {
  createMockBrowserSubstrateRpc,
  type MockBrowserSubstrateResource,
  prepareSubstrateBrowserRuntime,
  substrateFixture,
} from "../fixtures/substrate";

type Harness = Awaited<ReturnType<typeof factoryHarness>>;

const uid = () => crypto.randomUUID();
const mib = (n: number) => String(n * 1024 ** 2);

async function factoryHarness(
  options: {
    preStartPolicy?: () => Record<string, unknown>;
    initialWorkspaceResumeState?: string;
  } = {},
) {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const { rpc, templates, actors, calls, tweaks } = createMockBrowserSubstrateRpc(f, {
    strictDelete: true,
    validateCreateActor: true,
  });
  await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${f.userID}`;
  await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
  const usage = createUsagePolicy(f.database);
  if (options.preStartPolicy) {
    await usage.set(f.userID, null, {
      commandID: uid(),
      version: 0,
      policy: options.preStartPolicy(),
    });
  }
  try {
    const { installation, admitTurn, bindReadyTurn, wireHubAppInspection } =
      await prepareSubstrateBrowserRuntime(f, rpc, {
        modelId: "factory-e2e-model",
        sessionPrefix: "ses_e2e",
        promptText: "Verify Factory App",
        sessionTitle: "Factory E2E",
      });
    const initialTurn = await admitTurn(false);
    if (options.initialWorkspaceResumeState) {
      tweaks.actorStateAfterResume = (name) =>
        name === `runtime-${f.attemptID.replaceAll("-", "")}`
          ? options.initialWorkspaceResumeState
          : undefined;
    }
    await f.execution(rpc).start(f.userID);
    if (!options.initialWorkspaceResumeState) {
      await bindReadyTurn(initialTurn.turn, initialTurn.ownerToken, initialTurn.agentSessionID);
    }
    wireHubAppInspection();
    let usedInitial = false;
    const openTurn = async () => {
      if (!usedInitial) {
        usedInitial = true;
        return { turn: initialTurn.turn, ownerToken: initialTurn.ownerToken };
      }
      await sql`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE change_id=${f.changeID} AND state IN ('pending','dispatching','running')`;
      await sql`UPDATE kabiro.change SET session_state='stopped',session_active_turn_id=NULL WHERE id=${f.changeID}`;
      const next = await admitTurn(true);
      return { turn: next.turn, ownerToken: next.ownerToken };
    };
    const vncFrames: Array<{ sent: Uint8Array[] }> = [];
    const makeBrowsers = () =>
      createSubstrateBrowsers(f.database, f.hub, "factory-e2e-secret", installation, {
        call: rpc,
        browser: {
          image: `registry.test/browser@sha256:${"b".repeat(64)}`,
          routerURL: "wss://atenet-router.ate-system.svc",
          caFile: "/unused/ca",
          credentialFile: "/unused/client",
        },
        async connect(_cfg, callbacks, signal, beforeConnect) {
          await beforeConnect?.(() => {
            signal?.throwIfAborted();
          });
          return {
            async operation(op, beforeSend) {
              await beforeSend(() => {});
              if (op.action === "browser-renew") return {};
              const context = await callbacks.inspect("app", new AbortController().signal);
              return {
                data: JSON.stringify({
                  content: [{ type: "text", text: "Factory QA verified" }],
                  structuredContent: context,
                }),
              };
            },
            async openVncStream(opts) {
              const bucket = { sent: [] as Uint8Array[] };
              vncFrames.push(bucket);
              queueMicrotask(() => opts.onData(new TextEncoder().encode("RFB 003.008\n")));
              return {
                send: (chunk) => {
                  bucket.sent.push(chunk);
                },
                close() {},
              };
            },
            close() {},
          };
        },
      });
    const native = makeBrowsers();
    const browserController = createBuildBrowserController(
      f.database,
      "factory-e2e-secret",
      native,
    );
    const openQaBrowser = async () => {
      const { turn, ownerToken } = await openTurn();
      const grant = await browserController.prepare(turn.id, ownerToken);
      const auth = await browserController.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
      if (!auth) throw new Error("Browser authorization missing");
      const openCall = () =>
        browserController.call(
          auth.session,
          ownerToken,
          { name: "browser_open", arguments: { app: "app", path: "/" } },
          "0".repeat(64),
        );
      return { turn, grant, openCall };
    };
    const templateLimits = (id: string, prefix: "browser" | "preview-browser" = "browser") =>
      (
        calls.find(
          (c) =>
            c.method === "CreateActorTemplate" &&
            (c.input["actorTemplate"] as MockBrowserSubstrateResource).metadata.name ===
              `${prefix}-${id.replaceAll("-", "")}`,
        )?.input["actorTemplate"] as MockBrowserSubstrateResource | undefined
      )?.resources?.limits;
    return {
      ...f,
      sql,
      installation,
      rpc,
      usage,
      native,
      makeBrowsers,
      browserController,
      openQaBrowser,
      templateLimits,
      templates,
      actors,
      calls,
      tweaks,
      vncFrames,
      allocation: () => computeAllocationIn(sql, f.projectID),
      dispose: () => f.dispose(),
    };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

const run = (
  name: string,
  fn: (h: Harness) => Promise<void>,
  opts?: Parameters<typeof factoryHarness>[0],
) => test(name, () => withOwnedResource(() => factoryHarness(opts), fn), 30_000);

run(
  "Pattern 1 E2E: Project compute tier sizes Workspace, QA Browser, and Preview Desktop Actors end-to-end",
  async (h) => {
    const freshPhase = await classifyWorkspaceProvisionPhase({
      database: h.database,
      sql: h.sql,
      desiredConfiguration: { ...h.installation, projectID: h.projectID },
      editor: h.rpc,
      workspaceID: uid(),
      userID: h.userID,
      changeID: undefined,
      recordStart: undefined,
      loadSaved: async () => {
        throw new Error("should not load saved for fresh workspace");
      },
    });
    expect(freshPhase.phase).toBe("fresh-generation");
    expect(freshPhase.config.resources).toEqual({ cpuMilli: 2500, memoryMiB: 6144 });
    await h.usage.set(h.userID, null, {
      commandID: uid(),
      version: 1,
      policy: { ...defaultExecutionPolicy(), computeTier: "medium", cpuMilli: 3000 },
    });
    await expect(
      h.usage.set(h.userID, h.projectID, {
        commandID: uid(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), computeTier: "large" },
      }),
    ).rejects.toThrow("only tighten");
    await h.usage.set(h.userID, null, {
      commandID: uid(),
      version: 2,
      policy: { ...defaultExecutionPolicy(), computeTier: "medium" },
    });
    const qa = await h.openQaBrowser();
    await qa.openCall();
    expect(h.templateLimits(qa.grant.sessionID)).toEqual({
      cpuMillicores: "2000",
      memoryBytes: mib(2560),
    });
    await h.browserController.closeTurn(qa.turn.id);
    const previewId = await h.native.ensurePreviewDesktop(h.attemptID, h.userID);
    if (!previewId) throw new Error("Preview desktop ID missing");
    expect(h.templateLimits(h.workspaceID, "preview-browser")).toEqual({
      cpuMillicores: "1500",
      memoryBytes: mib(1536),
    });
    await h.native.closePreviewDesktop(h.attemptID);
  },
  { preStartPolicy: () => ({ ...defaultExecutionPolicy(), computeTier: "medium" }) },
);

run(
  "Pattern 3 E2E: Host burst overcommit lets burstable desktops reserve soft capacity while enforcing hard caps",
  async (h) => {
    const baseline = await h.allocation();
    await h.usage.set(h.userID, null, {
      commandID: uid(),
      version: 0,
      policy: {
        ...defaultExecutionPolicy(),
        memoryMiB: baseline.memoryMiB + 1024,
        overcommitPercent: 200,
      },
    });
    const qa = await h.openQaBrowser();
    await qa.openCall();
    const withBrowser = await h.allocation();
    expect(withBrowser.memoryMiB).toBe(baseline.memoryMiB + 768);
    expect(withBrowser.cpuMilli).toBe(baseline.cpuMilli + 750);
    expect(h.templateLimits(qa.grant.sessionID)?.memoryBytes).toBe(mib(1536));
    await expect(h.makeBrowsers().ensurePreviewDesktop(h.attemptID, h.userID)).rejects.toThrow(
      "Compute allowance is occupied",
    );
    await h.browserController.closeTurn(qa.turn.id);
    expect(await h.native.ensurePreviewDesktop(h.attemptID, h.userID)).toBeTruthy();
    expect((await h.allocation()).memoryMiB).toBe(baseline.memoryMiB + 512);
    await h.native.closePreviewDesktop(h.attemptID);
    expect(await h.allocation()).toEqual(baseline);
  },
);

run(
  "Pattern 2 E2E: OOM auto-step-up recovers Preview Desktop inline and escalates retried QA Browser Actors",
  async (h) => {
    const baseline = await h.allocation();
    const previewName = `preview-browser-${h.workspaceID.replaceAll("-", "")}`;
    let previewResumes = 0;
    h.tweaks.before = async (method, input) => {
      const name = (input["actor"] as { name?: string } | undefined)?.name ?? "";
      if (method === "ResumeActor" && name.startsWith("preview-browser-") && ++previewResumes === 1)
        throw new Error("Actor exited: OOMKilled (exit code 137)");
    };
    const previewId = await h.native.ensurePreviewDesktop(h.attemptID, h.userID);
    if (!previewId) throw new Error("Preview desktop ID missing");
    expect(previewResumes).toBe(2);
    expect(h.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
    expect(h.calls.filter((c) => c.method === "DeleteActorTemplate")).toHaveLength(1);
    expect(h.templates.get(previewName)?.resources?.limits).toEqual({
      cpuMillicores: "1500",
      memoryBytes: mib(1536),
    });
    expect((await h.allocation()).memoryMiB).toBe(baseline.memoryMiB + 1024);
    await h.native.closePreviewDesktop(h.attemptID);
    expect(await h.allocation()).toEqual(baseline);

    h.tweaks.before = undefined;
    const postRestartBrowsers = h.makeBrowsers();
    const restartedPreviewId = await postRestartBrowsers.ensurePreviewDesktop(
      h.attemptID,
      h.userID,
    );
    if (!restartedPreviewId) throw new Error("Restarted preview desktop ID missing");
    expect(h.templates.get(previewName)?.resources?.limits).toEqual({
      cpuMillicores: "1500",
      memoryBytes: mib(1536),
    });
    await postRestartBrowsers.closePreviewDesktop(h.attemptID);
    expect(await h.allocation()).toEqual(baseline);

    let crashFirstQa = true;
    h.tweaks.actorStateAfterResume = (name) => {
      if (crashFirstQa && name.startsWith("browser-")) {
        crashFirstQa = false;
        return "ACTOR_STATE_CRASHED";
      }
      return "ACTOR_STATE_RUNNING";
    };
    const qa1 = await h.openQaBrowser();
    await expect(qa1.openCall()).rejects.toThrow();
    await h.browserController.closeTurn(qa1.turn.id);
    const qa2 = await h.openQaBrowser();
    await qa2.openCall();
    expect(
      h.templates.get(`browser-${qa2.grant.sessionID.replaceAll("-", "")}`)?.resources?.limits,
    ).toEqual({ cpuMillicores: "2000", memoryBytes: mib(2048) });
    await h.browserController.closeTurn(qa2.turn.id);
    expect(await h.allocation()).toEqual(baseline);
  },
);

run("Factory Review Loop E2E: interactive Preview VNC and restart orphan sweep", async (h) => {
  const baseline = await h.allocation();
  const vnc = createDesktopVncHandler(h.native, {
    idleTimeoutMs: 25,
    ensurePreviewSession: (attemptID, userID) => h.native.ensurePreviewDesktop(attemptID, userID),
    onPreviewIdle: (attemptID) => {
      void h.native.closePreviewDesktop(attemptID);
    },
  });
  const makeWs = (data: DesktopVncSocketData) => {
    const received: Uint8Array[] = [];
    let state = 1;
    const socket = {
      data,
      get readyState() {
        return state;
      },
      sendBinary(chunk: Uint8Array) {
        received.push(new Uint8Array(chunk));
        return chunk.byteLength;
      },
      close() {
        state = 3;
      },
    } as unknown as ServerWebSocket<DesktopVncSocketData>;
    return { socket, received };
  };
  const previewViewer = makeWs({
    kind: "desktop-vnc",
    userID: h.userID,
    attemptID: h.attemptID,
  });
  vnc.open(previewViewer.socket);
  await Bun.sleep(40);
  expect(h.vncFrames).toHaveLength(1);
  expect(new TextDecoder().decode(previewViewer.received[0])).toBe("RFB 003.008\n");
  vnc.message(previewViewer.socket, Buffer.from([5, 1, 0, 50, 0, 50]));
  expect(h.vncFrames[0]?.sent).toHaveLength(1);

  vnc.cleanupAttempt(h.attemptID);
  expect(previewViewer.socket.readyState).toBe(3);
  expect(vnc.activePreviewViewers(h.attemptID)).toBe(0);

  const idleSweep = createIdleCompute(
    h.database,
    h.hub,
    { pause: async () => {} },
    60_000,
    60_000,
    60_000,
    () => h.makeBrowsers().reconcilePreviewDesktops(),
  );
  await idleSweep.sweep();
  await idleSweep.close();
  expect(h.actors.size).toBe(1);
  expect(await h.allocation()).toEqual(baseline);
});

run(
  "Crash recovery E2E: crashed ResumeActor (ACTOR_STATE_CRASHED) transitions attempt out of starting into failed via start(), get(), and recover()",
  async (h) => {
    const expectedFailure =
      "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    const readAttempt = async () => {
      const [row] = await h.sql<
        { state: string; failure: string | null; observed: string | null }[]
      >`SELECT state, failure, observation->>'state' AS observed
        FROM kabiro.runtime_attempt WHERE id=${h.attemptID}`;
      return row;
    };

    expect(await readAttempt()).toEqual({
      state: "failed",
      failure: expectedFailure,
      observed: "ACTOR_STATE_CRASHED",
    });

    await h.sql`UPDATE kabiro.runtime_attempt SET state='starting', failure=NULL WHERE id=${h.attemptID}`;
    const observed = await h.execution(h.rpc).get();
    expect(observed.state).toBe("ACTOR_STATE_CRASHED");
    expect(await readAttempt()).toEqual({
      state: "failed",
      failure: expectedFailure,
      observed: "ACTOR_STATE_CRASHED",
    });

    await h.sql`UPDATE kabiro.runtime_attempt SET state='starting', failure=NULL WHERE id=${h.attemptID}`;
    await h.execution(h.rpc).recover();
    expect(await readAttempt()).toEqual({
      state: "failed",
      failure: expectedFailure,
      observed: "ACTOR_STATE_CRASHED",
    });
  },
  { initialWorkspaceResumeState: "ACTOR_STATE_CRASHED" },
);
