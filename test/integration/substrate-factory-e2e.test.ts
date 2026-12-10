import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { parseTerminalCast } from "#domain/terminal-replay";
import { defaultExecutionPolicy } from "#domain/usage";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import {
  createDesktopVncHandler,
  type DesktopVncSocketData,
} from "../../apps/kabiro/src/coding/runtime/desktop-vnc";
import { createIdleCompute } from "../../apps/kabiro/src/coding/runtime/idle";
import {
  classifyWorkspaceProvisionPhase,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import { claimAgentWriterIn } from "../../apps/kabiro/src/platform/access/change-writer";
import {
  computeAllocationIn,
  createUsagePolicy,
} from "../../apps/kabiro/src/platform/usage/policy";
import { substrateFixture } from "../fixtures/substrate";

interface MockResource {
  metadata: { name: string; atespace: string; uid: string; version: string; createTime: string };
  resources?: { limits?: { cpuMillicores?: string; memoryBytes?: string } };
  status?: { state: string; workerAssignment?: unknown };
  [key: string]: unknown;
}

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
  const templates = new Map<string, MockResource>();
  const actors = new Map<string, MockResource>();
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const tweaks: {
    before?: ((method: string, input: Record<string, unknown>) => Promise<void>) | undefined;
    actorStateAfterResume?: ((name: string) => string | undefined) | undefined;
  } = {};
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
  const clock = async () => {
    const [row] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
    return new Date(row?.at ?? Date.now()).toISOString();
  };
  const rpc = async (method: string, rawInput: unknown): Promise<unknown> => {
    const input = (rawInput ?? {}) as Record<string, unknown>;
    await tweaks.before?.(method, input);
    calls.push({ method, input: structuredClone(input) });
    const actorRef = input["actor"] as { name?: string; metadata?: { name?: string } } | undefined;
    const tplRef = input["actorTemplate"] as
      | { name?: string; metadata?: { name?: string } }
      | undefined;
    const name =
      actorRef?.name ?? actorRef?.metadata?.name ?? tplRef?.name ?? tplRef?.metadata?.name ?? "";
    if (method === "GetAtespace") return structuredClone(f.space);
    if (method === "GetActorEgressPolicy") {
      return {
        metadata: {
          name: "default",
          atespace: f.atespace,
          uid: uid(),
          version: "1",
          createTime: await clock(),
        },
        rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
      };
    }
    if (method === "GetActorTemplate") {
      const value =
        templates.get(name) ?? (name === f.template.metadata.name ? f.template : undefined);
      if (!value) throw new SubstrateRPCError("NotFound", `template ${name} absent`);
      return structuredClone(value);
    }
    if (method === "CreateActorTemplate") {
      const incoming = input["actorTemplate"] as Record<string, unknown>;
      const meta = incoming["metadata"] as { name: string; atespace: string };
      const created: MockResource = {
        ...incoming,
        metadata: { ...meta, uid: uid(), version: "1", createTime: await clock() },
      };
      templates.set(meta.name, created);
      return structuredClone(created);
    }
    if (method === "DeleteActorTemplate" || method === "DeleteActor") {
      const store = method === "DeleteActor" ? actors : templates;
      const current = store.get(name);
      const opts = input["options"] as { uid?: string; version?: string } | undefined;
      if (
        !current ||
        opts?.uid !== current.metadata.uid ||
        opts?.version !== current.metadata.version
      )
        throw new Error(`Strict ${method} preconditions failed for ${name}`);
      store.delete(name);
      return {};
    }
    if (method === "GetActor") {
      const value = actors.get(name);
      if (!value) throw new SubstrateRPCError("NotFound", `actor ${name} absent`);
      return structuredClone(value);
    }
    if (method === "CreateActor") {
      const incoming = input["actor"] as Record<string, unknown>;
      if ("spec" in incoming || !incoming["actorTemplate"])
        throw new Error('proto: unknown field "spec" or missing "actorTemplate" on CreateActor');
      const meta = incoming["metadata"] as { name: string; atespace: string };
      const created: MockResource = !meta.name.startsWith("browser-")
        ? ((await f.createdActor()) as unknown as MockResource)
        : {
            ...incoming,
            metadata: { ...meta, uid: uid(), version: "1", createTime: await clock() },
            status: { state: "ACTOR_STATE_SUSPENDED" },
          };
      actors.set(meta.name, created);
      return structuredClone(created);
    }
    if (method === "ResumeActor") {
      const current = actors.get(name);
      if (!current) throw new SubstrateRPCError("NotFound", `actor ${name} absent`);
      current.metadata.version = String(Number(current.metadata.version) + 1);
      current.status = {
        state: tweaks.actorStateAfterResume?.(name) ?? "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      return { actor: structuredClone(current) };
    }
    throw new Error(`Unexpected Substrate RPC: ${method}`);
  };
  try {
    await f.controller(rpc);
    const [provision] = await sql<{ configuration: Record<string, unknown> }[]>`
      SELECT intent->'configuration' AS configuration FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
    if (!provision) throw new Error("Workspace provision missing");
    const { projectID: _project, ...configuration } = provision.configuration;
    const installation = substrateInstallationConfiguration(configuration);
    const store = createAgentTurnStore(f.database);
    const [approval] = await sql<{ revision: string }[]>`
      SELECT ticket.approved_requirement_revision_id AS revision FROM kabiro.change change
      JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id AND ticket.requirement_approval_id=change.requirement_approval_id WHERE change.id=${f.changeID}`;
    if (!approval) throw new Error("Requirement approval missing");
    const writers = createChangeWriterController({
      database: f.database,
      runtime: { stop: async () => {}, get: async () => ({ state: "stopped" }) },
      fenceSource: async () => {},
      protect: async () => {},
      stopAgent: async () => {},
      agentUsername: "factory-e2e",
    });
    const admitTurn = async (runtimeReady: boolean) => {
      const { turn } = await store.admit(
        {
          kind: "change-start",
          commandId: uid(),
          projectId: f.projectID,
          ticketId: f.ticketID,
          changeId: f.changeID,
          createdBy: f.userID,
          conversationId: null,
        },
        {
          mode: "build",
          modelId: "factory-e2e-model",
          skillRevisionIds: [],
          requiredSkillRevisionIds: [],
          conversationVersion: null,
          requirementRevisionId: approval.revision,
        },
        (tx, record) => claimAgentWriterIn(tx, f.changeID, record.id, f.userID),
      );
      const agentSessionID = `ses_e2e_${turn.id.replaceAll("-", "")}`;
      await sql`UPDATE kabiro.agent_turn
        SET coding_session_id=${agentSessionID},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${runtimeReady ? f.attemptID : null},
          meta=meta || jsonb_build_object('codingPromptText','Verify Factory App','codingBootstrap',true,'codingSessionTitle','Factory E2E','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
        WHERE id=${turn.id} AND change_id=${f.changeID}`;
      const claimed = await store.claimPending(turn.id);
      if (!claimed?.ownerToken) throw new Error("Turn lease missing");
      await writers.prepareAgent(f.changeID, turn.id, claimed.ownerToken);
      if (runtimeReady) {
        await sql`UPDATE kabiro.change SET
          session_runtime_attempt_id=${f.attemptID},opencode_session_id=${agentSessionID},session_state='starting',session_created_by=COALESCE(session_created_by,${f.userID}),session_updated_at=now(),session_active_turn_id=${turn.id},
          meta=meta || jsonb_build_object('sessionCreatedAt', COALESCE(meta->>'sessionCreatedAt', now()::text), 'sessionNativeSessionConfirmedAt', COALESCE(meta->>'sessionNativeSessionConfirmedAt', now()::text))
          WHERE id=${f.changeID}`;
        await store.beginDispatch(turn.id, claimed.ownerToken);
      }
      return { turn, ownerToken: claimed.ownerToken, agentSessionID };
    };
    const initialTurn = await admitTurn(false);
    if (options.initialWorkspaceResumeState) {
      tweaks.actorStateAfterResume = (name) =>
        name === `runtime-${f.attemptID.replaceAll("-", "")}`
          ? options.initialWorkspaceResumeState
          : undefined;
    }
    await f.execution(rpc).start(f.userID);
    if (!options.initialWorkspaceResumeState) {
      await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
      await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${initialTurn.turn.id}`;
      await sql`UPDATE kabiro.change SET
        session_runtime_attempt_id=${f.attemptID},opencode_session_id=${initialTurn.agentSessionID},session_state='starting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${initialTurn.turn.id},
        meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', now()::text)
        WHERE id=${f.changeID}`;
      await store.beginDispatch(initialTurn.turn.id, initialTurn.ownerToken);
    }
    f.hub.hasAppChannel = (_attempt, name) => name === "app";
    f.hub.parentOperation = async (_attempt, op, beforeSend) => {
      await beforeSend?.(() => {});
      const req = JSON.parse(String(op["data"]));
      return {
        data: JSON.stringify({
          sessionId: req.sessionId,
          turnId: req.turnId,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: req.call.arguments.app,
          headCommit: "a".repeat(40),
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        }),
      };
    };
    let usedInitial = false;
    const openTurn = async () => {
      if (!usedInitial) {
        usedInitial = true;
        return { turn: initialTurn.turn, ownerToken: initialTurn.ownerToken };
      }
      await sql`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE change_id=${f.changeID} AND state IN ('pending','dispatching','running')`;
      await sql`UPDATE kabiro.change SET session_state='stopped',session_active_turn_id=NULL,writer_state='human',meta=meta || jsonb_build_object('writerTurnId', NULL::text),writer_user_id=${f.userID} WHERE id=${f.changeID}`;
      const next = await admitTurn(true);
      return { turn: next.turn, ownerToken: next.ownerToken };
    };
    const vncFrames: Array<{ readOnly: boolean; sent: Uint8Array[] }> = [];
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
              const bucket = { readOnly: opts.readOnly, sent: [] as Uint8Array[] };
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
    const templateLimits = (id: string) =>
      (
        calls.find(
          (c) =>
            c.method === "CreateActorTemplate" &&
            (c.input["actorTemplate"] as MockResource).metadata.name ===
              `browser-${id.replaceAll("-", "")}`,
        )?.input["actorTemplate"] as MockResource | undefined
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
) =>
  test(name, async () => {
    const h = await factoryHarness(opts);
    try {
      await fn(h);
    } finally {
      await h.dispose();
    }
  }, 30_000);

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
    expect(h.templateLimits(previewId)).toEqual({ cpuMillicores: "1500", memoryBytes: mib(1536) });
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
    let previewResumes = 0;
    h.tweaks.before = async (method, input) => {
      const name = (input["actor"] as { name?: string } | undefined)?.name ?? "";
      if (method === "ResumeActor" && name.startsWith("browser-") && ++previewResumes === 1)
        throw new Error("Actor exited: OOMKilled (exit code 137)");
    };
    const previewId = await h.native.ensurePreviewDesktop(h.attemptID, h.userID);
    if (!previewId) throw new Error("Preview desktop ID missing");
    expect(previewResumes).toBe(2);
    expect(h.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
    expect(h.calls.filter((c) => c.method === "DeleteActorTemplate")).toHaveLength(1);
    expect(h.templates.get(`browser-${previewId.replaceAll("-", "")}`)?.resources?.limits).toEqual({
      cpuMillicores: "1500",
      memoryBytes: mib(1536),
    });
    expect((await h.allocation()).memoryMiB).toBe(baseline.memoryMiB + 1536);
    await h.native.closePreviewDesktop(h.attemptID);
    expect(await h.allocation()).toEqual(baseline);

    h.tweaks.before = undefined;
    const postRestartBrowsers = h.makeBrowsers();
    const restartedPreviewId = await postRestartBrowsers.ensurePreviewDesktop(
      h.attemptID,
      h.userID,
    );
    if (!restartedPreviewId) throw new Error("Restarted preview desktop ID missing");
    expect(
      h.templates.get(`browser-${restartedPreviewId.replaceAll("-", "")}`)?.resources?.limits,
    ).toEqual({ cpuMillicores: "1500", memoryBytes: mib(1536) });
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

run(
  "Factory Review Loop E2E: live read-only QA VNC, interactive Preview VNC, .cast replay, and restart orphan sweep",
  async (h) => {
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
    const qa = await h.openQaBrowser();
    await qa.openCall();
    const qaViewer = makeWs({
      kind: "desktop-vnc",
      mode: "qa-live",
      readOnly: false,
      userID: h.userID,
      sessionId: qa.grant.sessionID,
    });
    vnc.open(qaViewer.socket);
    await Bun.sleep(20);
    expect(h.vncFrames[0]?.readOnly).toBe(true);
    expect(new TextDecoder().decode(qaViewer.received[0])).toBe("RFB 003.008\n");
    vnc.close(qaViewer.socket);
    await h.browserController.closeTurn(qa.turn.id);

    const previewViewer = makeWs({
      kind: "desktop-vnc",
      mode: "preview",
      readOnly: false,
      userID: h.userID,
      attemptID: h.attemptID,
    });
    vnc.open(previewViewer.socket);
    await Bun.sleep(40);
    expect(h.vncFrames[1]?.readOnly).toBe(false);
    vnc.message(previewViewer.socket, Buffer.from([5, 1, 0, 50, 0, 50]));
    expect(h.vncFrames[1]?.sent).toHaveLength(1);

    const cast = parseTerminalCast(
      '{"version":2,"width":100,"height":30,"title":"Factory API QA"}\n[0.1,"o","$ curl -sf http://app.kabiro.invalid/health\\r\\n"]\n[0.25,"o","{\\"ok\\":true}\\r\\n"]\n',
    );
    expect(cast.events).toHaveLength(2);
    expect(cast.header.title).toBe("Factory API QA");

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
  },
);

run(
  "Crash recovery E2E: crashed ResumeActor (ACTOR_STATE_CRASHED) transitions attempt out of starting into failed via start(), get(), and recover()",
  async (h) => {
    const expectedFailure =
      "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    const readAttempt = async () => {
      const [row] = await h.sql<
        { state: string; failure: string | null; observed: string | null }[]
      >`SELECT state, failure, observation#>>'{status,state}' AS observed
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
