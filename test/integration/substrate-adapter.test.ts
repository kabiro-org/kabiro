import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { hashConnectorToken, runtimeConnectorTokens } from "#domain/runtime/identity";
import {
  type NativeActor,
  nativeActor,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/runtime/contracts";
import type { RuntimeSocketData } from "../../apps/kabiro/src/runtime/hub";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { substrateFixture } from "../fixtures/substrate";

type SubFixture = Awaited<ReturnType<typeof substrateFixture>>;

const uid = () => crypto.randomUUID();

function createMockRpc(
  f: SubFixture,
  opts: {
    calls?: string[];
    resumeVersion?: string;
    onCreate?: () => Promise<NativeActor>;
    onDelete?: (actor: NativeActor, req: unknown) => Promise<void>;
    onSuspend?: (actor: NativeActor, req: unknown) => Promise<{ actor: NativeActor }>;
  } = {},
) {
  let actor: NativeActor | null = null;
  const call = async (method: string, request?: unknown) => {
    opts.calls?.push(method);
    if (method === "GetAtespace") return f.space;
    if (method === "GetActorTemplate") return f.template;
    if (method === "GetActor") {
      if (!actor) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(actor);
    }
    if (method === "CreateActor") {
      actor = opts.onCreate ? await opts.onCreate() : ((await f.createdActor()) as NativeActor);
      return actor;
    }
    if (method === "ResumeActor" && actor) {
      actor.status.state = "ACTOR_STATE_RUNNING";
      actor.status.workerAssignment = { sandboxRuntime: f.config.runtime };
      actor.metadata.version = opts.resumeVersion ?? String(Number(actor.metadata.version) + 1);
      return { actor };
    }
    if (method === "DeleteActor" && actor && opts.onDelete) {
      const target = actor;
      actor = null;
      await opts.onDelete(target, request);
      return {};
    }
    if (method === "SuspendActor" && actor && opts.onSuspend) return opts.onSuspend(actor, request);
    throw new Error(`Unexpected ${method}`);
  };
  return {
    call,
    actor: () => actor,
    setActor: (next: NativeActor | null) => {
      actor = next;
    },
  };
}

test("native Source forwarding uses current personal grants and the Source owner lock without waking compute", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  const calls: string[] = [];
  const c = await f.controller(createMockRpc(f, { calls, resumeVersion: "2" }).call);
  const forwarded: Array<{ attemptID: string; path: string; epoch: string | null }> = [];
  f.hub.sourceConnected = () => true;
  f.hub.request = async (attemptID, channel, req, path) => {
    expect(channel).toBe("source");
    forwarded.push({ attemptID, path, epoch: req.headers.get("X-Kabiro-Writer-Epoch") });
    return Response.json({ confirmed: true });
  };
  const source = createWorkspaceSourceController(
    f.database,
    f.hub,
    createSubstrateSources(f.database, f.hub),
  );
  const lock = f.database.coordination();
  let held = false;
  try {
    await c.start(f.projectID, f.userID);
    const actorUID = (await c.get(f.attemptID))?.native?.actorUID;
    if (!actorUID) throw new Error("Native fixture Actor is missing");
    await f.admitActorSource(actorUID);
    for (const role of ["parent", "child"] as const) {
      const socket = {
        data: { kind: "connector", role, attemptID: f.attemptID, generation: 1 },
        send: () => 1,
        close() {},
      } as unknown as ServerWebSocket<RuntimeSocketData>;
      f.hub.open(socket);
      f.hub.message(socket, JSON.stringify({ type: "hello", role, channels: [] }));
    }
    await c.status(f.attemptID, "ready");
    for (const phase of ["starting", "child-started", "reconnecting", "disconnected"]) {
      await c.status(f.attemptID, phase);
      expect(await c.get(f.attemptID)).toMatchObject({ state: "ready", failure: null });
    }
    expect((await source.ensurePersonal(f.projectID, f.userID)).state).toBe("ready");
    const req = () =>
      new Request("https://kabiro.test/source/write", {
        method: "POST",
        headers: { "X-Kabiro-Writer-Epoch": "999" },
        body: JSON.stringify({ path: "private.txt", content: "b3duZWQ=" }),
      });
    expect((await source.forward(f.workspaceID, f.userID, "write", req())).status).toBe(200);
    expect(forwarded).toEqual([
      { attemptID: f.attemptID, path: `/v1/workspaces/${f.workspaceID}/fence`, epoch: null },
      { attemptID: f.attemptID, path: `/v1/workspaces/${f.workspaceID}/write`, epoch: "1" },
    ]);
    const other = uid();
    await sql`INSERT INTO auth."user"(id,name,email) VALUES(${other},'Other native owner',${`${other}@kabiro.local`})`;
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${other},'developer',${f.userID})`;
    await expect(source.forward(f.workspaceID, other, "write", req())).rejects.toThrow(
      "Workspace not found",
    );
    await lock`SELECT pg_advisory_lock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    held = true;
    const observed = source.forward(f.workspaceID, f.userID, "write", req()).then(
      () => "unexpectedly admitted",
      (error: Error) => error.message,
    );
    await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await lock`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    held = false;
    expect(await observed).not.toBe("unexpectedly admitted");
    expect(forwarded).toHaveLength(2);
    await sql`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await sql`UPDATE kabiro.runtime_attempt SET state='pausing' WHERE id=${f.attemptID}`;
    const before = [...calls];
    await expect(source.forward(f.workspaceID, f.userID, "read", req())).rejects.toThrow(
      "Compute is changing state. Keep your editor buffer and retry after it settles.",
    );
    expect(calls).toEqual(before);
    expect(forwarded).toHaveLength(2);
    expect([...(await sql`SELECT to_regclass('kabiro.workspace_source') AS source`)]).toEqual([
      { source: null },
    ]);
    expect("stop" in source).toBe(false);
  } finally {
    if (held)
      await lock`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    await lock.end({ timeout: 1 });
    await source.close();
    await f.dispose();
  }
}, 60_000);

test("Kabiro Start retains native binding before gRPC; lost Create and Delete replies never allocate a second Actor", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  let creates = 0;
  let deletes = 0;
  const rpc = createMockRpc(f, {
    resumeVersion: "2",
    onCreate: async () => {
      creates++;
      const [saved] =
        await sql`SELECT create_attempted_at FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
      expect(saved?.["create_attempted_at"]).not.toBeNull();
      rpc.setActor((await f.createdActor()) as NativeActor);
      throw new SubstrateRPCError("Unavailable", "lost Create reply");
    },
    onDelete: async (target, req) => {
      expect(req).toEqual({
        actor: { atespace: f.atespace, name: target.metadata.name },
        options: { uid: target.metadata.uid, version: "2" },
      });
      deletes++;
      throw new SubstrateRPCError("Unavailable", "lost Delete reply");
    },
  });
  const setNativeState = (state: string) => {
    const a = rpc.actor();
    if (!a) throw new Error("Native fixture Actor missing");
    a.status.state = state;
  };
  const c = await f.controller(rpc.call);
  try {
    expect(creates).toBe(0);
    expect([...(await sql`SELECT to_regclass('kabiro.kabirobox_worker') AS worker`)]).toEqual([
      { worker: null },
    ]);
    const sources = createWorkspaceSourceController(
      f.database,
      f.hub,
      createSubstrateSources(f.database, f.hub),
    );
    try {
      expect((await sources.ensure(f.workspaceID, f.userID)).state).toBe("preparing");
    } finally {
      await sources.close();
    }
    expect([...(await sql`SELECT to_regclass('kabiro.workspace_source') AS source`)]).toEqual([
      { source: null },
    ]);
    await expect(c.start(f.projectID, f.userID)).rejects.toThrow("lost Create reply");
    const started = await c.start(f.projectID, f.userID);
    expect(started?.native).toMatchObject({
      state: "ACTOR_STATE_RUNNING",
      coldRestart: true,
      portable: false,
    });
    expect(
      runtimeAttemptSchema.parse(JSON.parse(JSON.stringify(started))).native?.sourceHandoff,
    ).toBe("pending");
    expect(creates).toBe(1);
    expect([...(await sql`SELECT to_regclass('kabiro.kabirobox_worker') AS worker`)]).toEqual([
      { worker: null },
    ]);
    const tokens = runtimeConnectorTokens("owned-native-secret", f.attemptID, 1);
    const headers = {
      authorization: `Bearer ${tokens.parent}`,
      "x-kabiro-runtime-attempt": f.attemptID,
      "x-kabiro-runtime-generation": "1",
      "x-kabiro-connector-role": "parent",
      "x-kabiro-runtime-actor-uid": started?.native?.actorUID ?? "",
    };
    const req = () => new Request("https://kabiro.test/internal/runtime-connect", { headers });
    expect(f.hub.authorize(req(), hashConnectorToken)).not.toBeNull();
    expect(await c.authorizeConnector(req())).toBe(true);
    setNativeState("ACTOR_STATE_CRASHED");
    expect(await c.authorizeConnector(req())).toBe(false);
    setNativeState("ACTOR_STATE_RUNNING");
    headers["x-kabiro-runtime-actor-uid"] = uid();
    expect(f.hub.authorize(req(), hashConnectorToken)).toBeNull();
    expect(await c.authorizeConnector(req())).toBe(false);
    headers["x-kabiro-runtime-actor-uid"] = started?.native?.actorUID ?? "";
    await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID}`;
    expect(await c.authorizeConnector(req())).toBe(false);
    await sql`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${f.projectID}`;
    await expect(c.stop(f.attemptID)).rejects.toThrow("lost Delete reply");
    expect(await c.authorizeConnector(req())).toBe(false);
    expect((await c.stop(f.attemptID))?.state).toBe("stopped");
    expect([deletes, creates]).toEqual([1, 1]);
    await expect(c.start(f.projectID, f.userID)).rejects.toThrow("retired");
  } finally {
    await f.dispose();
  }
}, 60_000);

test("Kabiro Suspend rejects local-only/async snapshots, independently checks generation, and retains the last good ROOTFS checkpoint", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  let durable = true;
  let mismatch = false;
  let lostSuspendReply = true;
  let suspends = 0;
  let checkpoints = 0;
  const setSnapshotState = (actor: NativeActor, state: string) => {
    for (const v of actor.status.snapshots ?? [])
      (v as { durableSnapshot: { state: string } }).durableSnapshot.state = state;
  };
  const rpc = createMockRpc(f, {
    onCreate: async () => nativeActor.parse(f.actor()),
    onSuspend: async (actor, req) => {
      suspends++;
      expect(req).toEqual({
        actor: { atespace: f.atespace, name: actor.metadata.name },
        options: { mode: "DURABILITY_MODE_SYNCHRONOUS" },
      });
      checkpoints++;
      const id = uid();
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      actor.status.state = "ACTOR_STATE_SUSPENDED";
      actor.status.lastAssignedGeneration = (actor.status.lastAssignedGeneration ?? 0) + 1;
      actor.status.snapshots = [
        {
          uuid: id,
          generation: actor.status.lastAssignedGeneration,
          owner: "SNAPSHOT_OWNER_ACTOR",
          fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
          actorTemplateUid: f.config.templateUID,
          sandboxRuntime: f.config.runtime,
          durableSnapshot: {
            state: durable ? "SNAPSHOT_STORAGE_STATE_COMPLETED" : "SNAPSHOT_STORAGE_STATE_PENDING",
            object: {
              snapshotUri: `s3://owned/prefix/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${id}`,
            },
          },
        },
      ];
      const reply = structuredClone(actor);
      if (mismatch) actor.status.lastAssignedGeneration++;
      if (lostSuspendReply) {
        lostSuspendReply = false;
        throw new SubstrateRPCError("Unavailable", "lost Suspend reply");
      }
      return { actor: reply };
    },
  });
  const c = await f.controller(rpc.call);
  const readCheckpoint = async () =>
    (await sql`SELECT checkpoint FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`)[0]?.[
      "checkpoint"
    ];
  try {
    await c.start(f.projectID, f.userID);
    await expect(c.pause(f.attemptID)).rejects.toThrow("lost Suspend reply");
    const pending = nativeActor.parse(rpc.actor());
    rpc.setActor(pending);
    pending.status.state = "ACTOR_STATE_RESUMING";
    pending.metadata.version = String(BigInt(pending.metadata.version) + 1n);
    await expect(c.pause(f.attemptID)).rejects.toThrow("unsettled");
    expect(suspends).toBe(1);
    pending.status.state = "ACTOR_STATE_SUSPENDING";
    setSnapshotState(pending, "SNAPSHOT_STORAGE_STATE_PENDING");
    pending.metadata.version = String(BigInt(pending.metadata.version) + 1n);
    await expect(c.pause(f.attemptID)).rejects.toThrow("snapshot changed during continuation");
    expect([suspends, checkpoints]).toEqual([1, 1]);
    await expect(c.resumeForApp(f.attemptID, f.userID)).rejects.toThrow();
    expect(await readCheckpoint()).toBeNull();
    setSnapshotState(pending, "SNAPSHOT_STORAGE_STATE_COMPLETED");
    pending.status.state = "ACTOR_STATE_SUSPENDED";
    pending.metadata.version = String(BigInt(pending.metadata.version) + 1n);
    expect((await c.pause(f.attemptID))?.state).toBe("paused");
    expect([suspends, checkpoints]).toEqual([1, 1]);
    expect((await c.pause(f.attemptID))?.state).toBe("paused");
    expect(suspends).toBe(1);
    const good = await readCheckpoint();
    expect(good.generation).toBe(1);
    await c.resumeForApp(f.attemptID, f.userID);
    durable = false;
    await expect(c.pause(f.attemptID)).rejects.toThrow();
    await expect(c.resumeForApp(f.attemptID, f.userID)).rejects.toThrow();
    expect(await readCheckpoint()).toEqual(good);
    durable = true;
    const completed = nativeActor.parse(rpc.actor());
    setSnapshotState(completed, "SNAPSHOT_STORAGE_STATE_COMPLETED");
    completed.metadata.version = String(BigInt(completed.metadata.version) + 1n);
    rpc.setActor(completed);
    await c.resumeForApp(f.attemptID, f.userID);
    const next = await readCheckpoint();
    expect(next.generation).toBe(2);
    expect(suspends).toBe(2);
    mismatch = true;
    await expect(c.pause(f.attemptID)).rejects.toThrow("generation");
    expect(await readCheckpoint()).toEqual(next);
  } finally {
    await f.dispose();
  }
}, 60_000);

test("native observation rejects stale version and recreated UID; AlreadyExists is never later adopted", async () => {
  const f = await substrateFixture();
  const rpc = createMockRpc(f, { resumeVersion: "3" });
  const c = await f.controller(rpc.call);
  try {
    await c.start(f.projectID, f.userID);
    const observed = rpc.actor();
    if (!observed) throw new Error("fixture not created");
    observed.metadata.version = "2";
    await expect(c.get(f.attemptID)).rejects.toThrow("Stale");
    observed.metadata.version = "4";
    observed.metadata.uid = uid();
    await expect(c.get(f.attemptID)).rejects.toThrow("binding");
  } finally {
    await f.dispose();
  }
  const rejected = await substrateFixture();
  let existing = false;
  let creates = 0;
  const refused = await rejected.controller(async (method) => {
    if (method === "GetAtespace") return rejected.space;
    if (method === "GetActorTemplate") return rejected.template;
    if (method === "GetActor") {
      if (existing) return rejected.actor();
      throw new SubstrateRPCError("NotFound", "absent");
    }
    if (method === "CreateActor") {
      creates++;
      existing = true;
      throw new SubstrateRPCError("AlreadyExists", "racing foreign Actor");
    }
    throw new Error(`Unexpected ${method}`);
  });
  try {
    await expect(refused.start(rejected.projectID, rejected.userID)).rejects.toThrow(
      "racing foreign",
    );
    await expect(refused.start(rejected.projectID, rejected.userID)).rejects.toThrow(
      "never adopted",
    );
    expect(creates).toBe(1);
  } finally {
    await rejected.dispose();
  }
}, 60_000);

test("Kabiro refuses preexisting Actors, unauthorized users and changed template identity without Create", async () => {
  const f = await substrateFixture();
  let calls = 0;
  let foreign = true;
  const c = await f.controller(async (method) => {
    calls++;
    if (method === "GetAtespace") return f.space;
    if (method === "GetActorTemplate") return f.template;
    if (method === "GetActor" && foreign) return f.actor();
    throw new Error(`Must not dispatch ${method}`);
  });
  try {
    await expect(c.start(f.projectID, uid())).rejects.toThrow();
    expect(calls).toBe(0);
    await expect(c.start(f.projectID, f.userID)).rejects.toThrow("already-existing");
    foreign = false;
    f.template.metadata.uid = uid();
    await expect(c.start(f.projectID, f.userID)).rejects.toThrow("original identity");
    const [saved] = await f.database
      .client`SELECT create_attempted_at,actor_uid FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    expect(saved?.["create_attempted_at"]).toBeNull();
    expect(saved?.["actor_uid"]).toBeNull();
  } finally {
    await f.dispose();
  }
}, 60_000);
