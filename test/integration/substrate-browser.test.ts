import { expect, test } from "bun:test";
import type { SubstrateBrowserRelay } from "#runtime-kubernetes/substrate-browser-client";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { classifyBrowserFailure } from "../../apps/kabiro/src/agents/agent/browser-controller-session";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import { substrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { computeAllocationIn } from "../../apps/kabiro/src/platform/usage/policy";
import { substrateFixture } from "../fixtures/substrate";

type MockMetadata = {
  name?: string | undefined;
  atespace?: string | undefined;
  uid: string;
  version: string;
  createTime: string;
};
type MockResource = {
  metadata: MockMetadata;
  status?: Record<string, unknown> | undefined;
  [key: string]: unknown;
};
type MockRpcInput = {
  actor?: { name?: string; metadata?: Partial<MockMetadata>; [key: string]: unknown };
  actorTemplate?: { name?: string; metadata?: Partial<MockMetadata>; [key: string]: unknown };
  options?: { uid?: string; version?: string };
  [key: string]: unknown;
};
type BrowserFixture = Awaited<ReturnType<typeof ownedBrowser>>;

const uid = () => crypto.randomUUID();

async function ownedBrowser() {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const calls: { method: string; input: MockRpcInput }[] = [];
  let parent: MockResource | undefined;
  let template: MockResource | undefined;
  let actor: MockResource | undefined;
  let relay: SubstrateBrowserRelay | undefined;
  const tweaks: { before?: (method: string, input: MockRpcInput) => Promise<void> } = {};
  const clock = async () => {
    const [row] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
    if (!row) throw new Error("Clock row missing");
    return new Date(row.at).toISOString();
  };
  const rpc = async (method: string, rawInput: unknown): Promise<unknown> => {
    const input = (rawInput ?? {}) as MockRpcInput;
    await tweaks.before?.(method, input);
    calls.push({ method, input: structuredClone(input) });
    const targetName =
      input.actor?.name ??
      input.actor?.metadata?.name ??
      input.actorTemplate?.name ??
      input.actorTemplate?.metadata?.name ??
      "";
    const browser = /^(?:browser|preview-browser)-/.test(targetName);
    let value: unknown;
    if (method === "GetAtespace") value = f.space;
    else if (method === "GetActorTemplate") {
      value = browser ? template : f.template;
      if (!value) throw new SubstrateRPCError("NotFound", "absent");
    } else if (method === "GetActorEgressPolicy") {
      value = {
        metadata: {
          name: "default",
          atespace: f.atespace,
          uid: uid(),
          version: "1",
          createTime: await clock(),
        },
        rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
      };
    } else if (method === "GetActor") {
      value = browser ? actor : parent;
      if (!value) throw new SubstrateRPCError("NotFound", "absent");
    } else if (method === "CreateActorTemplate") {
      template = {
        ...input.actorTemplate,
        metadata: {
          ...input.actorTemplate?.metadata,
          uid: uid(),
          version: "1",
          createTime: await clock(),
        },
      };
      value = template;
    } else if (method === "CreateActor") {
      if (!browser) parent = (await f.createdActor()) as MockResource;
      else {
        actor = {
          ...input.actor,
          metadata: {
            ...input.actor?.metadata,
            uid: uid(),
            version: "1",
            createTime: await clock(),
          },
          status: { state: "ACTOR_STATE_SUSPENDED" },
        };
      }
      value = browser ? actor : parent;
    } else if (method === "ResumeActor") {
      const target = browser ? actor : parent;
      if (!target) throw new SubstrateRPCError("NotFound", "absent");
      target.metadata.version = "2";
      target.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      value = { actor: target };
    } else if (method === "DeleteActor") {
      if (!actor) throw new SubstrateRPCError("NotFound", "absent");
      actor = undefined;
      value = {};
    } else if (method === "DeleteActorTemplate") {
      if (!template) throw new SubstrateRPCError("NotFound", "absent");
      template = undefined;
      value = {};
    } else throw new Error(`Unexpected native operation ${method}`);
    return structuredClone(value);
  };
  try {
    await f.controller(rpc);
    const [provision] = await sql<{ configuration: Record<string, unknown> }[]>`
      SELECT provision_intent->'configuration' AS configuration FROM kabiro.runtime_attempt WHERE workspace_id=${f.workspaceID} AND provision_intent IS NOT NULL`;
    if (!provision) throw new Error("Workspace provision missing");
    const { projectID: _project, ...configuration } = provision.configuration;
    const installation = substrateInstallationConfiguration(configuration);
    const store = createAgentTurnStore(f.database);
    const [approval] = await sql<{ revision: string }[]>`
      SELECT ticket.approved_requirement_revision_id AS revision FROM kabiro.change change
      JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id AND ticket.approved_requirement_revision_id=change.approved_requirement_revision_id WHERE change.id=${f.changeID}`;
    if (!approval) throw new Error("Requirement approval missing");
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
        modelId: "owned-browser-model",
        skillRevisionIds: [],
        requiredSkillRevisionIds: [],
        conversationVersion: null,
        requirementRevisionId: approval.revision,
      },
    );
    const agentSessionID = `ses_owned_${turn.id.replaceAll("-", "")}`;
    await sql`UPDATE kabiro.agent_turn
      SET coding_session_id=${agentSessionID},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=NULL,
        meta=meta || jsonb_build_object('codingPromptText','Inspect native App','codingBootstrap',true,'codingSessionTitle','Owned browser','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
      WHERE id=${turn.id} AND change_id=${f.changeID}`;
    const claimed = await store.claimPending(turn.id);
    if (!claimed?.ownerToken) throw new Error("Owned browser turn lease missing");
    const ownerToken = claimed.ownerToken;
    await f.execution(rpc).start(f.userID);
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
    await sql`UPDATE kabiro.change SET
      session_runtime_attempt_id=${f.attemptID},opencode_session_id=${agentSessionID},session_state='starting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},
      meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', now()::text)
      WHERE id=${f.changeID}`;
    expect(await store.beginDispatch(turn.id, ownerToken)).not.toBeNull();
    f.hub.hasAppChannel = (_attempt, name) => name === "app";
    f.hub.parentOperation = async (_attempt, op, beforeSend) => {
      await beforeSend?.(() => {});
      const req = JSON.parse(String(op["data"]));
      return {
        data: JSON.stringify({
          sessionId: req.sessionId,
          turnId: turn.id,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: req.call.arguments.app,
          headCommit: "a".repeat(40),
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        }),
      };
    };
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
        async connect(cfg, callbacks, signal, beforeConnect) {
          expect(cfg).not.toHaveProperty("image");
          await beforeConnect?.(() => {
            signal?.throwIfAborted();
            emitted.push("connect");
          });
          relay = callbacks;
          return {
            async operation(op, beforeSend) {
              await beforeSend(() => emitted.push(op.action));
              if (op.action === "browser-renew") return {};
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
    const grant = await controller.prepare(turn.id, ownerToken);
    const auth = await controller.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!auth) throw new Error("Owned Browser authorization unavailable");
    calls.length = 0;
    return {
      ...f,
      sql,
      controller,
      native,
      makeNative,
      grant,
      turn,
      ownerToken,
      calls,
      tweaks,
      emitted,
      relay: () => {
        if (!relay) throw new Error("Owned Browser relay missing");
        return relay;
      },
      actor: () => actor,
      template: () => template,
      count: (method: string) => calls.filter((c) => c.method === method).length,
      open: () =>
        controller.call(
          auth.session,
          ownerToken,
          { name: "browser_open", arguments: { app: "app" } },
          uid(),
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
  test(name, async () => {
    const f = await ownedBrowser();
    try {
      await fn(f);
    } finally {
      await f.dispose();
    }
  });

run(
  "native Browser provisions once, inspects App, tracks compute, and cleans up on closeTurn",
  async (f) => {
    expect(f.calls).toEqual([]);
    const before = await computeAllocationIn(f.sql, f.projectID);
    expect((await f.open()).structuredContent?.headCommit).toBe("a".repeat(40));
    expect(f.calls.filter((c) => c.method.startsWith("Create")).map((c) => c.method)).toEqual([
      "CreateActorTemplate",
      "CreateActor",
    ]);
    const [binding] = await f.sql<{ actor_uid: string; template_uid: string }[]>`
    SELECT native->>'actorUid' AS actor_uid, native->>'templateUid' AS template_uid
    FROM kabiro.browser_session
    WHERE runtime_attempt_id=${f.attemptID} AND id=${f.grant.sessionID}`;
    expect(binding?.actor_uid).toBe(f.actor()?.metadata.uid);
    expect(binding?.template_uid).toBe(f.template()?.metadata.uid);
    expect(await computeAllocationIn(f.sql, f.projectID)).toEqual({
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
    expect(await computeAllocationIn(f.sql, f.projectID)).toEqual(before);
  },
);

run(
  "native Browser HTTP and WebSocket relays enforce declared channel, Stop authority, and abort",
  async (f) => {
    await f.open();
    let appCalls = 0;
    f.hub.requestBrowserApp = async (_attempt, app, req, path, beforeSend) => {
      await beforeSend(() => appCalls++);
      expect([app, path, req.headers.get("authorization")]).toEqual([
        "app",
        "/api/state",
        "Bearer App-only",
      ]);
      return new Response("owned App");
    };
    let opens = 0;
    let sends = 0;
    f.hub.openBrowserAppSocket = async (_attempt, _app, _req, _path, _identity, authorize) => {
      await authorize(() => opens++);
      return {
        protocol: "owned-hmr",
        messages: new ReadableStream(),
        async send() {
          await authorize(() => sends++);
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
    await createChangeAgentStop(f.database, f.hub).persist(f.changeID);
    await expect(f.relay().requestApp("app", req(), "/api/state")).rejects.toThrow();
    await expect(socket.send(2, Buffer.from([0, 255]))).rejects.toThrow();
    expect([appCalls, opens, sends]).toEqual([1, 1, 1]);
  },
);

run("Stop during template creation aborts Actor dispatch and cleans up the template", async (f) => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  try {
    f.tweaks.before = async (method) => {
      if (method === "CreateActorTemplate") {
        entered.resolve();
        await release.promise;
      }
    };
    const opening = f.open();
    void opening.catch(() => {});
    await entered.promise;
    await createChangeAgentStop(f.database, f.hub).persist(f.changeID);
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
    const alloc = () => f.sql.begin((tx) => computeAllocationIn(tx, f.projectID));
    const baseline = await alloc();
    const expectedActorName = `preview-browser-${f.workspaceID.replaceAll("-", "")}`;
    expect(await f.native.ensurePreviewDesktop(f.attemptID, f.userID)).toBeTruthy();
    expect(f.actor()?.metadata.name).toBe(expectedActorName);
    expect(f.template()?.metadata.name).toBe(expectedActorName);
    expect(await alloc()).toEqual({
      sandboxes: baseline.sandboxes + 1,
      cpuMilli: baseline.cpuMilli + 667,
      memoryMiB: baseline.memoryMiB + 683,
    });
    // Starting again on a fresh instance idempotently cleans up the stale deterministic Actor before creating.
    expect(await f.makeNative().ensurePreviewDesktop(f.attemptID, f.userID)).toBeTruthy();
    expect(f.actor()?.metadata.name).toBe(expectedActorName);
    expect(f.count("DeleteActor")).toBe(1);
    expect(f.count("DeleteActorTemplate")).toBe(1);
    const [row] = await f.sql<{ preview: Record<string, unknown> }[]>`
      SELECT preview_desktop AS preview FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    expect(row?.preview?.["orphans"]).toBeUndefined();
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

    // A stale attempt with null actorUid must not cross-delete a live successor Preview Desktop for the same workspace.
    delete f.tweaks.before;
    expect(await f.native.ensurePreviewDesktop(f.attemptID, f.userID)).toBeTruthy();
    const liveUid = f.actor()?.metadata.uid;
    const staleAttemptID = uid();
    await f.sql`INSERT INTO kabiro.runtime_attempt(id, project_id, change_id, workspace_id, generation, revision, state, created_by, atespace, preview_desktop)
      VALUES(${staleAttemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 99, ${"a".repeat(40)}, 'stopped', ${f.userID}, ${f.atespace}, ${JSON.stringify(
        {
          sessionId: uid(),
          state: "intended",
          atespace: f.atespace,
          actorName: expectedActorName,
          templateName: expectedActorName,
          actorUid: null,
          templateUid: null,
          actorDeletedAt: null,
          templateDeletedAt: null,
        },
      )}::jsonb)`;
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
] as const)("classifyBrowserFailure classifies %s cleanly", ({ message, category }) => {
  expect(classifyBrowserFailure(new Error(message))).toEqual({ category, message });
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
      const [row] = await f.sql<{ intended: string | null; state: string }[]>`
        SELECT meta->>'cleanupIntendedAt' AS intended, state
        FROM kabiro.browser_session WHERE id=${f.grant.sessionID}`;
      expect(row?.state).toBe("active");
      expect(row?.intended).toBeTruthy();

      const emittedBefore = f.emitted.length;
      expect(
        await f.controller.authorize(f.grant.sessionID, `Bearer ${f.grant.bearer}`),
      ).toBeNull();
      await f.controller.renewTurn(f.turn.id, f.ownerToken);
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
