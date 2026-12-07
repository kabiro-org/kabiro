import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { defaultExecutionPolicy } from "#domain/conversation/execution-policy";
import { parseTerminalCast } from "#domain/conversation/terminal-replay";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { claimAgentWriterIn } from "../../apps/kabiro/src/access/change-writer";
import { createChangeWriterController } from "../../apps/kabiro/src/access/writer-controller";
import { createBuildBrowserController } from "../../apps/kabiro/src/agent/browser-controller";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/runtime/api";
import {
  createDesktopVncHandler,
  type DesktopVncSocketData,
} from "../../apps/kabiro/src/runtime/desktop-vnc";
import { createIdleCompute } from "../../apps/kabiro/src/runtime/idle";
import { classifyWorkspaceProvisionPhase } from "../../apps/kabiro/src/runtime/substrate-workspace-phase";
import { substrateInstallationConfiguration } from "../../apps/kabiro/src/runtime/substrate-workspaces";
import { computeAllocationIn } from "../../apps/kabiro/src/usage/allocation";
import { createUsagePolicy } from "../../apps/kabiro/src/usage/policy";
import { substrateFixture } from "../fixtures/substrate";

interface MockResource {
  metadata: { name: string; atespace: string; uid: string; version: string; createTime: string };
  resources?: { limits?: { cpuMillicores?: string; memoryBytes?: string } };
  status?: { state: string; workerAssignment?: unknown };
  [key: string]: unknown;
}

/**
 * Lean, decisive full-stack Substrate Software Factory harness backed by real
 * PostgreSQL + strict Substrate v1.0.1 RPC preconditions (Get/Delete UID +
 * version checks on every Actor & ActorTemplate).
 */
async function factoryHarness(options: { preStartPolicy?: () => Record<string, unknown> } = {}) {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const templates = new Map<string, MockResource>();
  const actors = new Map<string, MockResource>();
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const tweaks: {
    before?: ((method: string, input: Record<string, unknown>) => Promise<void>) | undefined;
    actorStateAfterResume?: ((name: string) => string | undefined) | undefined;
  } = {};

  // Grant administrator + project management authority so real UsagePolicy commands run.
  await f.database
    .client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${f.userID}`;
  await f.database
    .client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${f.projectID} AND user_id=${f.userID}`;

  const usage = createUsagePolicy(f.database);
  if (options.preStartPolicy) {
    const policy = options.preStartPolicy();
    await usage.set(f.userID, null, {
      commandID: crypto.randomUUID(),
      version: 0,
      policy,
    });
  }

  const clock = async () => {
    const [row] = await f.database.client<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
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
          uid: crypto.randomUUID(),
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
        metadata: {
          ...meta,
          uid: crypto.randomUUID(),
          version: "1",
          createTime: await clock(),
        },
      };
      templates.set(meta.name, created);
      return structuredClone(created);
    }
    if (method === "DeleteActorTemplate") {
      const current = templates.get(name);
      const opts = input["options"] as { uid?: string; version?: string } | undefined;
      if (
        !current ||
        opts?.uid !== current.metadata.uid ||
        opts?.version !== current.metadata.version
      ) {
        throw new Error(`Strict DeleteActorTemplate preconditions failed for ${name}`);
      }
      templates.delete(name);
      return {};
    }
    if (method === "GetActor") {
      const value = actors.get(name);
      if (!value) throw new SubstrateRPCError("NotFound", `actor ${name} absent`);
      return structuredClone(value);
    }
    if (method === "CreateActor") {
      const incoming = input["actor"] as Record<string, unknown>;
      if ("spec" in incoming || !incoming["actorTemplate"]) {
        throw new Error('proto: unknown field "spec" or missing "actorTemplate" on CreateActor');
      }
      const meta = incoming["metadata"] as { name: string; atespace: string };
      if (!meta.name.startsWith("browser-")) {
        const parent = (await f.createdActor()) as unknown as MockResource;
        actors.set(meta.name, parent);
        return structuredClone(parent);
      }
      const created: MockResource = {
        ...incoming,
        metadata: {
          ...meta,
          uid: crypto.randomUUID(),
          version: "1",
          createTime: await clock(),
        },
        status: { state: "ACTOR_STATE_SUSPENDED" },
      };
      actors.set(meta.name, created);
      return structuredClone(created);
    }
    if (method === "ResumeActor") {
      const current = actors.get(name);
      if (!current) throw new SubstrateRPCError("NotFound", `actor ${name} absent`);
      current.metadata.version = String(Number(current.metadata.version) + 1);
      const nextState = tweaks.actorStateAfterResume?.(name) ?? "ACTOR_STATE_RUNNING";
      current.status = {
        state: nextState,
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      return { actor: structuredClone(current) };
    }
    if (method === "DeleteActor") {
      const current = actors.get(name);
      const opts = input["options"] as { uid?: string; version?: string } | undefined;
      if (
        !current ||
        opts?.uid !== current.metadata.uid ||
        opts?.version !== current.metadata.version
      ) {
        throw new Error(`Strict DeleteActor preconditions failed for ${name}`);
      }
      actors.delete(name);
      return {};
    }
    throw new Error(`Unexpected Substrate RPC: ${method}`);
  };

  try {
    await f.controller(rpc);
    const [provision] = await f.database.client<{ configuration: Record<string, unknown> }[]>`
      SELECT intent->'configuration' AS configuration FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
    if (!provision) throw new Error("Workspace provision missing");
    const { projectID: _project, ...configuration } = provision.configuration;
    const installation = substrateInstallationConfiguration(configuration);
    const store = createAgentTurnStore(f.database);
    const [approval] = await f.database.client<{ revision: string }[]>`
      SELECT approval.requirement_revision_id AS revision FROM kabiro.change change
      JOIN kabiro.requirement_approval approval ON approval.id=change.requirement_approval_id WHERE change.id=${f.changeID}`;
    if (!approval) throw new Error("Requirement approval missing");
    const approvalRevision = approval.revision;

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
          commandId: crypto.randomUUID(),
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
          requirementRevisionId: approvalRevision,
        },
        (sql, record) => claimAgentWriterIn(sql, f.changeID, record.id, f.userID),
      );
      const agentSessionID = `ses_e2e_${turn.id.replaceAll("-", "")}`;
      await f.database.client`INSERT INTO kabiro.change_agent_turn_intent(
        turn_id,change_id,session_id,prompt_id,prompt_text,bootstrap,session_title,runtime_attempt_id)
        VALUES(${turn.id},${f.changeID},${agentSessionID},${`msg_${turn.id.replaceAll("-", "")}`},
          'Verify Factory App',true,'Factory E2E',${runtimeReady ? f.attemptID : null})`;
      const claimed = await store.claimPending(turn.id);
      if (!claimed?.ownerToken) throw new Error("Turn lease missing");
      await writers.prepareAgent(f.changeID, turn.id, claimed.ownerToken);
      if (runtimeReady) {
        await f.database.client`INSERT INTO kabiro.change_agent_session(
          change_id,runtime_attempt_id,opencode_session_id,state,created_by,active_turn_id,native_session_confirmed_at)
          VALUES(${f.changeID},${f.attemptID},${agentSessionID},'starting',${f.userID},${turn.id},now())
          ON CONFLICT (change_id) DO UPDATE SET state='starting',active_turn_id=${turn.id},opencode_session_id=${agentSessionID}`;
        await store.beginDispatch(turn.id, claimed.ownerToken);
      }
      return { turn, ownerToken: claimed.ownerToken, agentSessionID };
    };

    const initialTurn = await admitTurn(false);
    await f.execution(rpc).start(f.userID);
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    await f.database
      .client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${f.attemptID} WHERE turn_id=${initialTurn.turn.id}`;
    await f.database.client`INSERT INTO kabiro.change_agent_session(
      change_id,runtime_attempt_id,opencode_session_id,state,created_by,active_turn_id,native_session_confirmed_at)
      VALUES(${f.changeID},${f.attemptID},${initialTurn.agentSessionID},'starting',${f.userID},${initialTurn.turn.id},now())`;
    await store.beginDispatch(initialTurn.turn.id, initialTurn.ownerToken);

    f.hub.hasAppChannel = (_attempt, channelName) => channelName === "app";
    f.hub.parentOperation = async (_attempt, operation, beforeSend) => {
      await beforeSend?.(() => {});
      const request = JSON.parse(String(operation["data"]));
      return {
        data: JSON.stringify({
          sessionId: request.sessionId,
          turnId: request.turnId,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: request.call.arguments.app,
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
      await f.database
        .client`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE change_id=${f.changeID} AND state IN ('pending','dispatching','running')`;
      await f.database
        .client`UPDATE kabiro.change_agent_session SET state='stopped',active_turn_id=NULL WHERE change_id=${f.changeID}`;
      await f.database
        .client`UPDATE kabiro.change_writer SET state='human',turn_id=NULL,user_id=${f.userID} WHERE change_id=${f.changeID}`;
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
        async connect(_config, callbacks, signal, beforeConnect) {
          await beforeConnect?.(() => {
            signal?.throwIfAborted();
          });
          return {
            async operation(operation, beforeSend) {
              await beforeSend(() => {});
              if (operation.action === "browser-renew") return {};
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
                send(chunk) {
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
    return {
      ...f,
      installation,
      rpc,
      usage,
      native,
      makeBrowsers,
      browserController,
      openTurn,
      templates,
      actors,
      calls,
      tweaks,
      vncFrames,
      async dispose() {
        await f.dispose();
      },
    };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

test("Pattern 1 E2E: Project compute tier sizes Workspace, QA Browser, and Preview Desktop Actors end-to-end", async () => {
  const h = await factoryHarness({
    preStartPolicy: () => ({ ...defaultExecutionPolicy(), computeTier: "medium" }),
  });
  try {
    // 1. Fresh Workspace generation resolves Medium tier (2500m / 6144 MiB) from project/installation policy
    const freshPhase = await classifyWorkspaceProvisionPhase({
      database: h.database,
      sql: h.database.client,
      desiredConfiguration: { ...h.installation, projectID: h.projectID },
      editor: h.rpc,
      sources: undefined,
      capacity: undefined,
      workspaceID: crypto.randomUUID(),
      userID: h.userID,
      changeID: undefined,
      recordStart: undefined,
      loadSaved: async () => {
        throw new Error("should not load saved for fresh workspace");
      },
    });
    expect(freshPhase.phase).toBe("fresh-generation");
    expect(freshPhase.config.resources).toEqual({ cpuMilli: 2500, memoryMiB: 6144 });

    // 2. Project cannot exceed installation caps or overcommit
    await h.usage.set(h.userID, null, {
      commandID: crypto.randomUUID(),
      version: 1,
      policy: { ...defaultExecutionPolicy(), computeTier: "medium", cpuMilli: 3000 },
    });
    await expect(
      h.usage.set(h.userID, h.projectID, {
        commandID: crypto.randomUUID(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), computeTier: "large" },
      }),
    ).rejects.toThrow("only tighten");

    // Reset installation cpu cap so both browser & preview fit
    await h.usage.set(h.userID, null, {
      commandID: crypto.randomUUID(),
      version: 2,
      policy: { ...defaultExecutionPolicy(), computeTier: "medium" },
    });

    // 3. QA Browser Actor provisions at Medium browser tier (2000m / 2560 MiB)
    const { turn, ownerToken } = await h.openTurn();
    const grant = await h.browserController.prepare(turn.id, ownerToken);
    const auth = await h.browserController.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!auth) throw new Error("Browser authorization missing");
    await h.browserController.call(
      auth.session,
      ownerToken,
      {
        name: "browser_open",
        arguments: { app: "app", path: "/" },
      },
      "0".repeat(64),
    );
    const browserCreate = h.calls.find(
      (c) =>
        c.method === "CreateActorTemplate" &&
        (c.input["actorTemplate"] as MockResource).metadata.name ===
          `browser-${grant.sessionID.replaceAll("-", "")}`,
    );
    expect(
      (browserCreate?.input["actorTemplate"] as MockResource | undefined)?.resources?.limits,
    ).toEqual({
      cpuMillicores: "2000",
      memoryBytes: String(2560 * 1024 ** 2),
    });
    await h.browserController.closeTurn(turn.id);

    // 4. Preview Desktop Actor provisions at Medium preview tier (1500m / 1536 MiB)
    const previewId = await h.native.ensurePreviewDesktop(h.attemptID, h.userID);
    if (!previewId) throw new Error("Preview desktop ID missing");
    const previewCreate = h.calls.find(
      (c) =>
        c.method === "CreateActorTemplate" &&
        (c.input["actorTemplate"] as MockResource).metadata.name ===
          `browser-${previewId.replaceAll("-", "")}`,
    );
    expect(
      (previewCreate?.input["actorTemplate"] as MockResource | undefined)?.resources?.limits,
    ).toEqual({
      cpuMillicores: "1500",
      memoryBytes: String(1536 * 1024 ** 2),
    });
    await h.native.closePreviewDesktop(h.attemptID);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("Pattern 3 E2E: Host burst overcommit lets burstable desktops reserve soft capacity while enforcing hard caps", async () => {
  const h = await factoryHarness();
  try {
    const baseline = await computeAllocationIn(h.database.client, h.projectID);
    // Allow exactly 1024 MiB remaining headroom above the parent Workspace with 200% burst overcommit.
    // QA Browser (1536 MiB burst -> 768 MiB soft reserved) fits cleanly;
    // adding Preview Desktop (1024 MiB burst -> 512 MiB soft reserved) needs 1280 MiB > 1024 MiB -> blocked!
    await h.usage.set(h.userID, null, {
      commandID: crypto.randomUUID(),
      version: 0,
      policy: {
        ...defaultExecutionPolicy(),
        memoryMiB: baseline.memoryMiB + 1024,
        overcommitPercent: 200,
      },
    });

    const { turn, ownerToken } = await h.openTurn();
    const grant = await h.browserController.prepare(turn.id, ownerToken);
    const auth = await h.browserController.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!auth) throw new Error("Browser authorization missing");
    await h.browserController.call(
      auth.session,
      ownerToken,
      {
        name: "browser_open",
        arguments: { app: "app", path: "/" },
      },
      "0".repeat(64),
    );

    // Soft reservation is half of 1536 MiB = 768 MiB, while Substrate Actor got full 1536 MiB burst limit!
    const withBrowser = await computeAllocationIn(h.database.client, h.projectID);
    expect(withBrowser.memoryMiB).toBe(baseline.memoryMiB + 768);
    expect(withBrowser.cpuMilli).toBe(baseline.cpuMilli + 750);
    const browserCreate = h.calls.find(
      (c) =>
        c.method === "CreateActorTemplate" &&
        (c.input["actorTemplate"] as MockResource).metadata.name ===
          `browser-${grant.sessionID.replaceAll("-", "")}`,
    );
    expect(
      (browserCreate?.input["actorTemplate"] as MockResource | undefined)?.resources?.limits
        ?.memoryBytes,
    ).toBe(String(1536 * 1024 ** 2));

    // Concurrent Preview Desktop exceeds remaining 256 MiB -> rejected with ComputeCapacityError
    await expect(h.makeBrowsers().ensurePreviewDesktop(h.attemptID, h.userID)).rejects.toThrow(
      "Compute allowance is occupied",
    );

    // Once QA Browser closes, Preview Desktop fits (512 MiB soft reserved, 1024 MiB burst limit)
    await h.browserController.closeTurn(turn.id);
    const previewId = await h.native.ensurePreviewDesktop(h.attemptID, h.userID);
    expect(previewId).toBeTruthy();
    const withPreview = await computeAllocationIn(h.database.client, h.projectID);
    expect(withPreview.memoryMiB).toBe(baseline.memoryMiB + 512);
    await h.native.closePreviewDesktop(h.attemptID);
    expect(await computeAllocationIn(h.database.client, h.projectID)).toEqual(baseline);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("Pattern 2 E2E: OOM auto-step-up recovers Preview Desktop inline and escalates retried QA Browser Actors", async () => {
  const h = await factoryHarness();
  try {
    const baseline = await computeAllocationIn(h.database.client, h.projectID);

    // 1. Preview Desktop OOM-crashes on first ResumeActor (1024 MiB) -> rolls back with strict
    //    UID+version preconditions -> automatically retries inline at 1536 MiB and succeeds!
    let previewResumes = 0;
    h.tweaks.before = async (method, input) => {
      const name = (input["actor"] as { name?: string } | undefined)?.name ?? "";
      if (method === "ResumeActor" && name.startsWith("browser-")) {
        previewResumes++;
        if (previewResumes === 1) throw new Error("Actor exited: OOMKilled (exit code 137)");
      }
    };
    const previewId = await h.native.ensurePreviewDesktop(h.attemptID, h.userID);
    if (!previewId) throw new Error("Preview desktop ID missing");
    expect(previewResumes).toBe(2);
    // Crashed actor & template were cleanly deleted with strict preconditions
    expect(h.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
    expect(h.calls.filter((c) => c.method === "DeleteActorTemplate")).toHaveLength(1);
    const activePreviewTpl = h.templates.get(`browser-${previewId.replaceAll("-", "")}`);
    expect(activePreviewTpl?.resources?.limits).toEqual({
      cpuMillicores: "1500",
      memoryBytes: String(1536 * 1024 ** 2),
    });
    const afterPreview = await computeAllocationIn(h.database.client, h.projectID);
    expect(afterPreview.memoryMiB).toBe(baseline.memoryMiB + 1536);
    await h.native.closePreviewDesktop(h.attemptID);
    expect(await computeAllocationIn(h.database.client, h.projectID)).toEqual(baseline);

    // 1b. Restart-proof DB-backed OOM memory: a brand-new controller instance (zero in-memory
    //     Maps) remembers the prior 1024 MiB OOM from Postgres and boots directly at 1536 MiB!
    h.tweaks.before = undefined;
    const postRestartBrowsers = h.makeBrowsers();
    const restartedPreviewId = await postRestartBrowsers.ensurePreviewDesktop(
      h.attemptID,
      h.userID,
    );
    if (!restartedPreviewId) throw new Error("Restarted preview desktop ID missing");
    expect(
      h.templates.get(`browser-${restartedPreviewId.replaceAll("-", "")}`)?.resources?.limits,
    ).toEqual({
      cpuMillicores: "1500",
      memoryBytes: String(1536 * 1024 ** 2),
    });
    await postRestartBrowsers.closePreviewDesktop(h.attemptID);
    expect(await computeAllocationIn(h.database.client, h.projectID)).toEqual(baseline);

    // 2. QA Browser Actor crashes (ACTOR_STATE_CRASHED) at 1536 MiB -> next ephemeral QA session
    //    automatically steps up to 2048 MiB!
    h.tweaks.before = undefined;
    let crashFirstQa = true;
    h.tweaks.actorStateAfterResume = (name) => {
      if (crashFirstQa && name.startsWith("browser-")) {
        crashFirstQa = false;
        return "ACTOR_STATE_CRASHED";
      }
      return "ACTOR_STATE_RUNNING";
    };
    const turn1 = await h.openTurn();
    const grant1 = await h.browserController.prepare(turn1.turn.id, turn1.ownerToken);
    const auth1 = await h.browserController.authorize(grant1.sessionID, `Bearer ${grant1.bearer}`);
    if (!auth1) throw new Error("Browser authorization missing");
    await expect(
      h.browserController.call(
        auth1.session,
        turn1.ownerToken,
        {
          name: "browser_open",
          arguments: { app: "app", path: "/" },
        },
        "0".repeat(64),
      ),
    ).rejects.toThrow();
    await h.browserController.closeTurn(turn1.turn.id);

    const turn2 = await h.openTurn();
    const grant2 = await h.browserController.prepare(turn2.turn.id, turn2.ownerToken);
    const auth2 = await h.browserController.authorize(grant2.sessionID, `Bearer ${grant2.bearer}`);
    if (!auth2) throw new Error("Browser authorization missing");
    await h.browserController.call(
      auth2.session,
      turn2.ownerToken,
      {
        name: "browser_open",
        arguments: { app: "app", path: "/" },
      },
      "0".repeat(64),
    );
    const escalatedTpl = h.templates.get(`browser-${grant2.sessionID.replaceAll("-", "")}`);
    expect(escalatedTpl?.resources?.limits).toEqual({
      cpuMillicores: "2000",
      memoryBytes: String(2048 * 1024 ** 2),
    });
    await h.browserController.closeTurn(turn2.turn.id);
    expect(await computeAllocationIn(h.database.client, h.projectID)).toEqual(baseline);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("Factory Review Loop E2E: live read-only QA VNC, interactive Preview VNC, .cast replay, and restart orphan sweep", async () => {
  const h = await factoryHarness();
  try {
    const baseline = await computeAllocationIn(h.database.client, h.projectID);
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

    // 1. Live QA session + read-only VNC enforcement (even if viewer requests readOnly: false)
    const { turn, ownerToken } = await h.openTurn();
    const grant = await h.browserController.prepare(turn.id, ownerToken);
    const auth = await h.browserController.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!auth) throw new Error("Browser authorization missing");
    await h.browserController.call(
      auth.session,
      ownerToken,
      {
        name: "browser_open",
        arguments: { app: "app", path: "/" },
      },
      "0".repeat(64),
    );
    const qaViewer = makeWs({
      kind: "desktop-vnc",
      mode: "qa-live",
      readOnly: false,
      userID: h.userID,
      sessionId: grant.sessionID,
    });
    vnc.open(qaViewer.socket);
    await Bun.sleep(20);
    expect(h.vncFrames[0]?.readOnly).toBe(true);
    expect(new TextDecoder().decode(qaViewer.received[0])).toBe("RFB 003.008\n");
    vnc.close(qaViewer.socket);
    await h.browserController.closeTurn(turn.id);

    // 2. Interactive Preview VNC boots on-demand & forwards input bytes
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

    // 3. Asciicast v2 terminal replay parses cleanly for API/CLI QA
    const cast = parseTerminalCast(
      '{"version":2,"width":100,"height":30,"title":"Factory API QA"}\n[0.1,"o","$ curl -sf http://app.kabiro.invalid/health\\r\\n"]\n[0.25,"o","{\\"ok\\":true}\\r\\n"]\n',
    );
    expect(cast.events).toHaveLength(2);
    expect(cast.header.title).toBe("Factory API QA");

    // 4. Parent workspace pause/stop cascade-closes live Preview VNC viewer WebSockets
    vnc.cleanupAttempt(h.attemptID);
    expect(previewViewer.socket.readyState).toBe(3);
    expect(vnc.activePreviewViewers(h.attemptID)).toBe(0);

    // 5. Periodic idle sweep reconciles orphaned Preview Desktops without requiring pod restart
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
    expect(h.actors.size).toBe(1); // Only the parent workspace actor remains
    expect(await computeAllocationIn(h.database.client, h.projectID)).toEqual(baseline);
  } finally {
    await h.dispose();
  }
}, 30_000);
