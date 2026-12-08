import { expect, test } from "bun:test";
import type { SubstrateBrowserRelay } from "#runtime-kubernetes/substrate-browser-client";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { claimAgentWriterIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import { substrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { computeAllocationIn } from "../../apps/kabiro/src/platform/usage/allocation";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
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
  const tweaks: {
    before?: (method: string, input: MockRpcInput) => Promise<void>;
    after?: (method: string, value: unknown) => Promise<void>;
  } = {};
  const clock = async () => {
    const [row] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
    if (!row) throw new Error("Clock row missing");
    return new Date(row.at).toISOString();
  };
  const rpc = async (method: string, rawInput: unknown): Promise<unknown> => {
    const input = (rawInput ?? {}) as MockRpcInput;
    await tweaks.before?.(method, input);
    calls.push({ method, input: structuredClone(input) });
    const browser =
      (
        input.actor?.name ??
        input.actorTemplate?.name ??
        input.actorTemplate?.metadata?.name ??
        ""
      ).startsWith("browser-") || Boolean(input.actor?.metadata?.name?.startsWith("browser-"));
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
      if (browser)
        expect(input).toEqual({
          actor: {
            atespace: f.atespace,
            ...(target.metadata.name ? { name: target.metadata.name } : {}),
          },
        });
      target.metadata.version = "2";
      target.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      value = { actor: target };
    } else if (method === "DeleteActor") {
      if (
        !actor ||
        input.options?.uid !== actor.metadata.uid ||
        input.options?.version !== actor.metadata.version
      )
        throw new Error("Wrong native Browser Actor delete preconditions");
      actor = undefined;
      value = {};
    } else if (method === "DeleteActorTemplate") {
      if (
        !template ||
        input.options?.uid !== template.metadata.uid ||
        input.options?.version !== template.metadata.version
      )
        throw new Error("Wrong native Browser template delete preconditions");
      template = undefined;
      value = {};
    } else throw new Error(`Unexpected native operation ${method}`);
    await tweaks.after?.(method, value);
    return structuredClone(value);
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
      (tx, record) => claimAgentWriterIn(tx, f.changeID, record.id, f.userID),
    );
    const agentSessionID = `ses_owned_${turn.id.replaceAll("-", "")}`;
    await sql`UPDATE kabiro.agent_turn
      SET coding_session_id=${agentSessionID},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=NULL,
        meta=meta || jsonb_build_object('codingPromptText','Inspect native App','codingBootstrap',true,'codingSessionTitle','Owned browser','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
      WHERE id=${turn.id} AND change_id=${f.changeID}`;
    const claimed = await store.claimPending(turn.id);
    if (!claimed?.ownerToken) throw new Error("Owned browser turn lease missing");
    const ownerToken = claimed.ownerToken;
    const writers = createChangeWriterController({
      database: f.database,
      runtime: { stop: async () => {}, get: async () => ({ state: "stopped" }) },
      fenceSource: async () => {},
      protect: async () => {},
      stopAgent: async () => {},
      agentUsername: "owned-browser",
    });
    expect(await writers.prepareAgent(f.changeID, turn.id, ownerToken)).toBe(true);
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
      expect(op.action).toBe("browser-inspection");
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
              await beforeSend(() => {
                emitted.push(op.action);
              });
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
      scope: auth.session,
      ownerToken,
      turn,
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
  "native Browser product owner freezes intent, provisions once, observes Source and independently deletes original UIDs",
  async (f) => {
    expect(f.calls).toEqual([]);
    const before = await computeAllocationIn(f.sql, f.projectID);
    expect((await f.open()).structuredContent?.headCommit).toBe("a".repeat(40));
    expect(f.calls.filter((c) => c.method.startsWith("Create")).map((c) => c.method)).toEqual([
      "CreateActorTemplate",
      "CreateActor",
    ]);
    const [binding] = await f.sql<{ actor_uid: string; template_uid: string }[]>`
    SELECT result->>'actorUid' AS actor_uid,payload->>'templateUid' AS template_uid,payload->>'connectAttemptedAt' AS connect_attempted_at
    FROM kabiro.operation WHERE id=${f.grant.sessionID} AND kind='runtime.browser'`;
    const [createdActor, createdTemplate] = [f.actor(), f.template()];
    if (!binding || !createdActor || !createdTemplate)
      throw new Error("Native Browser resource missing");
    expect(binding.actor_uid).toBe(createdActor.metadata.uid);
    expect(binding.template_uid).toBe(createdTemplate.metadata.uid);
    const allocated = await computeAllocationIn(f.sql, f.projectID);
    expect(allocated).toEqual({
      sandboxes: before.sandboxes + 1,
      cpuMilli: before.cpuMilli + 1500,
      memoryMiB: before.memoryMiB + 1536,
    });
    await f.controller.closeTurn(f.turn.id);
    expect(f.actor()).toBeUndefined();
    expect(f.template()).toBeUndefined();
    expect(f.calls.filter((c) => c.method.startsWith("Delete")).map((c) => c.method)).toEqual([
      "DeleteActor",
      "DeleteActorTemplate",
    ]);
    expect(await computeAllocationIn(f.sql, f.projectID)).toEqual(before);
    const [closed] = await f.sql<
      { state: string }[]
    >`SELECT state FROM kabiro.build_browser_session WHERE id=${f.grant.sessionID}`;
    expect(closed?.state).toBe("closed");
  },
);

run(
  "lost native Browser Create acknowledgement is recovered by original identity, never replayed",
  async (f) => {
    f.tweaks.after = async (method) => {
      if (method === "CreateActor") throw new Error("Owned acknowledgement lost");
    };
    await expect(f.open()).rejects.toMatchObject({ code: "conflict" });
    expect(f.count("CreateActor")).toBe(1);
    expect(f.emitted).not.toContain("connect");
    const [row] = await f.sql<
      {
        actor_uid: string | null;
        actor_deleted_at: string | null;
        template_deleted_at: string | null;
      }[]
    >`SELECT result->>'actorUid' AS actor_uid,payload->>'actorDeletedAt' AS actor_deleted_at,payload->>'templateDeletedAt' AS template_deleted_at
    FROM kabiro.operation WHERE id=${f.grant.sessionID} AND kind='runtime.browser'`;
    expect(row?.actor_uid).toBeTruthy();
    expect(row?.actor_deleted_at).toBeTruthy();
    expect(row?.template_deleted_at).toBeTruthy();
  },
);

run(
  "native Browser App callbacks recheck live authority after Stop and preserve only their declared channel",
  async (f) => {
    await f.open();
    let appCalls = 0;
    f.hub.requestBrowserApp = async (_attempt, app, req, path, beforeSend) => {
      await beforeSend(() => {
        appCalls++;
      });
      expect(app).toBe("app");
      expect(path).toBe("/api/state");
      expect(req.headers.get("authorization")).toBe("Bearer App-only");
      return new Response("owned App");
    };
    const req = () =>
      new Request("http://browser.internal/api/state", {
        headers: { authorization: "Bearer App-only" },
      });
    expect(await (await f.relay().requestApp("app", req(), "/api/state")).text()).toBe("owned App");
    await expect(f.relay().requestApp("foreign", req(), "/api/state")).rejects.toThrow(
      "not declared",
    );
    await createChangeAgentStop(f.database, f.hub).persist(f.changeID);
    await expect(f.relay().requestApp("app", req(), "/api/state")).rejects.toThrow();
    expect(appCalls).toBe(1);
  },
);

run("Kabiro restart cannot reconnect to or recreate a previously dispatched Browser", async (f) => {
  await f.open();
  const old = f.calls.length;
  await expect(
    f
      .makeNative()
      .prepare(f.scope, async (send) => send(new Date(Date.now() + 20_000).toISOString())),
  ).rejects.toThrow("never reconnect");
  expect(f.calls).toHaveLength(old);
});

run(
  "native Browser WebSocket pins the original App/Actor and rechecks SQL authority on each send",
  async (f) => {
    await f.open();
    const [parent] = await f.sql<
      { actor_uid: string }[]
    >`SELECT actor_uid FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    if (!parent) throw new Error("Parent runtime attempt missing");
    let opens = 0;
    let sends = 0;
    f.hub.openBrowserAppSocket = async (attempt, app, req, path, identity, authorize) => {
      expect([attempt, app, path]).toEqual([f.attemptID, "app", "/hmr?owned=1"]);
      expect(req.headers.get("cookie")).toBe("app_session=owned");
      expect(identity).toEqual({
        actorUID: parent.actor_uid,
        generation: 1,
        target: "http://127.0.0.1:4300",
      });
      await authorize(() => {
        opens++;
      });
      return {
        protocol: "owned-hmr",
        messages: new ReadableStream(),
        async send() {
          await authorize(() => {
            sends++;
          });
        },
        close() {},
      };
    };
    const req = () =>
      new Request("http://browser.internal/hmr?owned=1", {
        headers: { cookie: "app_session=owned", "sec-websocket-protocol": "owned-hmr" },
      });
    await expect(f.relay().openAppSocket("source", req(), "/hmr?owned=1")).rejects.toThrow(
      "not declared",
    );
    const socket = await f.relay().openAppSocket("app", req(), "/hmr?owned=1");
    await socket.send(1, Buffer.from("original"));
    await createChangeAgentStop(f.database, f.hub).persist(f.changeID);
    await expect(socket.send(2, Buffer.from([0, 255]))).rejects.toThrow();
    await expect(f.relay().openAppSocket("app", req(), "/hmr?owned=1")).rejects.toThrow();
    expect(opens).toBe(1);
    expect(sends).toBe(1);
  },
);

run(
  "native Browser WebSocket cancellation while waiting for authority never sends to the App",
  async (f) => {
    const [entered, resume] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const abort = new AbortController();
    try {
      await f.open();
      let dispatched = 0;
      f.hub.openBrowserAppSocket = async (_attempt, _app, _req, _path, _id, authorize) => {
        entered.resolve();
        await resume.promise;
        await authorize(() => {
          dispatched++;
        });
        throw new Error("cancelled opening should not return a socket");
      };
      const opening = f
        .relay()
        .openAppSocket(
          "app",
          new Request("http://browser.internal/hmr", { signal: abort.signal }),
          "/hmr",
        );
      void opening.catch(() => {});
      await entered.promise;
      abort.abort();
      resume.resolve();
      await expect(opening).rejects.toThrow();
      expect(dispatched).toBe(0);
    } finally {
      resume.resolve();
    }
  },
);

run(
  "unknown native Browser Create remains closing until its original UID can be observed",
  async (f) => {
    let invisible = true;
    const readPending = () =>
      f.sql`SELECT session.state,native.result->>'actorUid' AS actor_uid,native.payload->>'actorDeletedAt' AS actor_deleted_at
      FROM kabiro.build_browser_session session
      JOIN kabiro.operation native ON native.id=session.id AND native.kind='runtime.browser'
      WHERE session.id=${f.grant.sessionID}`;
    try {
      f.tweaks.after = async (method) => {
        if (method === "CreateActor") throw new Error("Owned Create acknowledgement unavailable");
      };
      f.tweaks.before = async (method, input) => {
        if (invisible && method === "GetActor" && input.actor?.name?.startsWith("browser-"))
          throw new SubstrateRPCError("NotFound", "temporarily unconfirmed");
      };
      await expect(f.open()).rejects.toMatchObject({ code: "conflict" });
      expect((await readPending())[0]).toEqual({
        state: "closing",
        actor_uid: null,
        actor_deleted_at: null,
      });
      await f.controller.reconcileCleanup();
      expect((await readPending())[0]).toEqual({
        state: "closing",
        actor_uid: null,
        actor_deleted_at: null,
      });
      expect(f.count("CreateActor")).toBe(1);
      expect(f.count("DeleteActor")).toBe(0);
      invisible = false;
      await f.controller.reconcileCleanup();
      const [closed] = await f.sql<
        { state: string }[]
      >`SELECT state FROM kabiro.build_browser_session WHERE id=${f.grant.sessionID}`;
      expect(closed?.state).toBe("closed");
      expect(f.count("CreateActor")).toBe(1);
    } finally {
      invisible = false;
    }
  },
);

run(
  "native Browser cleanup refuses a replaced Actor UID even when the Parent is stopped",
  async (f) => {
    let origUID = "";
    try {
      await f.open();
      const activeActor = f.actor();
      if (!activeActor) throw new Error("Native Browser actor missing");
      origUID = activeActor.metadata.uid;
      activeActor.metadata.uid = uid();
      await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
      await f.controller.closeTurn(f.turn.id);
      const [pending] =
        await f.sql`SELECT state,meta->>'cleanupConfirmedAt' AS cleanup_confirmed_at FROM kabiro.build_browser_session WHERE id=${f.grant.sessionID}`;
      expect(pending).toEqual({ state: "closing", cleanup_confirmed_at: null });
      expect(f.count("DeleteActor")).toBe(0);
      activeActor.metadata.uid = origUID;
      await f.controller.reconcileCleanup();
      expect(f.count("DeleteActor")).toBe(1);
    } finally {
      const currentActor = f.actor();
      if (currentActor && origUID) currentActor.metadata.uid = origUID;
    }
  },
);

run(
  "Stop during an admitted native template Create prevents Actor dispatch and still cleans that template",
  async (f) => {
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
  },
);

run(
  "Preview Desktop persists intent, tracks compute allocation, reconciles orphans after restart, and rolls back failed starts",
  async (f) => {
    const alloc = () => f.sql.begin((tx) => computeAllocationIn(tx, f.projectID));
    const baseline = await alloc();
    expect(await f.native.ensurePreviewDesktop(f.attemptID, f.userID)).toBeTruthy();
    expect(await alloc()).toEqual({
      sandboxes: baseline.sandboxes + 1,
      cpuMilli: baseline.cpuMilli + 1000,
      memoryMiB: baseline.memoryMiB + 1024,
    });
    await f.makeNative().reconcilePreviewDesktops();
    expect(f.count("DeleteActor")).toBe(1);
    expect(f.count("DeleteActorTemplate")).toBe(1);
    expect(await alloc()).toEqual(baseline);
    f.tweaks.before = async (method) => {
      if (method === "ResumeActor") throw new Error("Simulated Substrate resume failure");
    };
    await expect(f.makeNative().ensurePreviewDesktop(f.attemptID, f.userID)).rejects.toThrow(
      "Simulated Substrate resume failure",
    );
    expect(f.count("DeleteActor")).toBe(2);
    expect(f.count("DeleteActorTemplate")).toBe(2);
    expect(await alloc()).toEqual(baseline);
  },
);
