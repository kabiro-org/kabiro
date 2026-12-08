import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runtimeConnectorTokens } from "#domain/runtime/identity";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/runtime/contracts";
import { objectDigest, type PrivateObjects } from "../../apps/kabiro/src/storage/objects";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { substrateFixture } from "../fixtures/substrate";

type SubFixture = Awaited<ReturnType<typeof substrateFixture>>;

const uid = () => crypto.randomUUID();

function createActorRpc(
  f: SubFixture,
  opts: { suspendFidelity?: string; effects?: string[] } = {},
) {
  let actor: ReturnType<typeof f.actor> | undefined;
  const call = async (method: string) => {
    if (method === "GetAtespace") return f.space;
    if (method === "GetActorTemplate") return f.template;
    if (method === "GetActor") {
      if (!actor) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(actor);
    }
    opts.effects?.push(method);
    if (method === "CreateActor") {
      actor = await f.createdActor();
      return structuredClone(actor);
    }
    if (method === "ResumeActor" && actor) {
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      actor.status = {
        ...actor.status,
        state: "ACTOR_STATE_RUNNING",
        ...(actor.status.snapshots?.length ? { lastAssignedGeneration: 1 } : {}),
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      return { actor: structuredClone(actor) };
    }
    if (method === "SuspendActor" && actor && opts.suspendFidelity) {
      const id = uid();
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      actor.status = {
        state: "ACTOR_STATE_SUSPENDED",
        lastAssignedGeneration: 1,
        snapshots: [
          {
            uuid: id,
            generation: 1,
            owner: "SNAPSHOT_OWNER_ACTOR",
            fidelity: opts.suspendFidelity,
            actorTemplateUid: f.config.templateUID,
            sandboxRuntime: f.config.runtime,
            durableSnapshot: {
              state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
              object: {
                snapshotUri: `s3://owned/prefix/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${id}`,
              },
            },
          },
        ],
      };
      return { actor: structuredClone(actor) };
    }
    throw new Error(`Unexpected native effect ${method}`);
  };
  return { call, actor: () => actor };
}

async function seedReadyAttempt(f: SubFixture, actorUID: string, ticket = false) {
  await f.database.client.begin(async (sql) => {
    await sql`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
    await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent,actor_uid,create_attempted_at)
      VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${ticket ? f.changeID : null},1,${"a".repeat(40)},'create-intended',${"b".repeat(64)},now(),${f.userID},${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},'{}',${actorUID},now())`;
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    if (ticket) {
      await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},writer_state='human',writer_epoch=42,writer_user_id=${f.userID} WHERE id=${f.changeID}`;
    }
  });
}

test.each(["SNAPSHOT_FIDELITY_MEMORY", "SNAPSHOT_FIDELITY_ROOTFS"])(
  "native durable pause retains the sole Actor Source without a writer transfer (%s)",
  async (fidelity) => {
    const f = await substrateFixture();
    const effects: string[] = [];
    const { call } = createActorRpc(f, { suspendFidelity: fidelity, effects });
    const controller = await f.controller(call, {
      async attach(_workspaceID, actorUID, sql) {
        const [current] = await sql<{ actorUID: string }[]>`
          SELECT source_actor_uid AS "actorUID" FROM kabiro.development_workspace WHERE id=${f.workspaceID} AND source_owner IS NOT NULL`;
        if (current) expect(current.actorUID).toBe(actorUID);
        else await f.admitActorSource(actorUID, sql);
      },
      async resume() {},
      async freezeActor() {
        throw new Error("ordinary Pause must not freeze/copy Source");
      },
      async makeIndependent() {
        throw new Error("ordinary Pause must not transfer Source");
      },
      async requireIndependent() {
        throw new Error("native Actor remains canonical");
      },
    });
    const readSource = () =>
      f.database
        .client`SELECT source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
    try {
      await controller.start(f.projectID, f.userID);
      f.hub.sourceConnected = () => true;
      const before = [...(await readSource())];
      await controller.pause(f.attemptID);
      expect((await controller.get(f.attemptID))?.state).toBe("paused");
      expect([...(await readSource())]).toEqual(before);
      await controller.start(f.projectID, f.userID);
      expect([...(await readSource())]).toEqual(before);
      expect(effects).toEqual(["CreateActor", "ResumeActor", "SuspendActor", "ResumeActor"]);
    } finally {
      await f.dispose();
    }
  },
  60_000,
);

test("final Stop hands off a confirmed Source export without ROOTFS and cannot reopen execution", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  const effects: string[] = [];
  const rpc = createActorRpc(f, { effects });
  const source = createSubstrateSources(f.database, f.hub, memoryPrivateObjects());
  const controller = await f.controller(rpc.call, {
    ...source,
    async attach(workspaceID, actorUID, tx) {
      await tx`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${actorUID} WHERE id=${workspaceID} AND source_owner IS NULL`;
    },
  });
  const bytes = new TextEncoder().encode("controlled complete Source export");
  const bundle = {
    version: 1,
    bytes: bytes.length,
    sha256: objectDigest(bytes),
    chunks: [objectDigest(bytes)],
  };
  try {
    await controller.start(f.projectID, f.userID);
    const actorUID = rpc.actor()?.metadata.uid;
    if (!actorUID) throw new Error("Original native Actor is missing");
    f.hub.sourceConnected = () => true;
    const writerDrains: string[] = [];
    let denyWorkDrain = true;
    f.hub.childOperation = async (_id, op) => {
      expect(op["action"]).toBe("source-drain");
      if (denyWorkDrain) throw new Error("owned Work writer barrier unavailable");
      writerDrains.push("work");
    };
    f.hub.parentOperation = async (_id, op) => {
      expect(op.action).toBe("source-drain");
      expect(op["data"]).toBe(op.operationId);
      expect(writerDrains.at(-1)).toBe("work");
      writerDrains.push("control");
      return {};
    };
    f.hub.request = async (_id, _channel, _req, path) => {
      expect(writerDrains.slice(-2)).toEqual(["work", "control"]);
      return path.endsWith("/checkpoint") ? Response.json(bundle) : new Response(bytes);
    };
    await expect(source.freezeActor(f.workspaceID, f.attemptID, sql)).rejects.toThrow(
      "owned Work writer barrier unavailable",
    );
    expect(writerDrains).toEqual([]);
    expect(effects).toEqual(["CreateActor", "ResumeActor"]);
    denyWorkDrain = false;
    await source.freezeActor(f.workspaceID, f.attemptID, sql);
    await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${f.attemptID}`;
    const req = (role: "parent" | "child") =>
      new Request("https://kabiro.test/internal/runtime-connect", {
        headers: {
          "x-kabiro-runtime-attempt": f.attemptID,
          "x-kabiro-runtime-generation": "1",
          "x-kabiro-runtime-actor-uid": actorUID,
          "x-kabiro-connector-role": role,
        },
      });
    expect(await controller.authorizeConnector(req("parent"))).toBe(true);
    expect(await controller.authorizeConnector(req("child"))).toBe(false);
    await sql`UPDATE kabiro.development_workspace SET source_owner='service',source_writable=true,source_writer_epoch=source_writer_epoch+1,source_service_base=source_checkpoint_id,source_checkpoint_id=NULL WHERE id=${f.workspaceID}`;
    expect(await controller.authorizeConnector(req("parent"))).toBe(false);
    expect(await source.lease(f.workspaceID)).toMatchObject({
      actorUID,
      owner: "service",
      writable: true,
      generation: 1,
    });
    expect(
      (await sql`SELECT checkpoint FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`)[0]?.[
        "checkpoint"
      ],
    ).toBeNull();
    expect(effects).toEqual(["CreateActor", "ResumeActor"]);
    await expect(controller.start(f.projectID, f.userID)).rejects.toThrow("retired");
    await expect(controller.pause(f.attemptID)).rejects.toThrow("stopping");
  } finally {
    await source.close();
    await f.dispose();
  }
}, 60_000);

test("native Ticket Source uses the Change writer fence, not storage ownership, and handoff cannot deadlock a save", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const actorUID = uid();
  const calls: { operation: string; epoch: string | null; body: Record<string, unknown> }[] = [];
  f.hub.sourceConnected = () => true;
  f.hub.request = async (_attempt, channel, req, path) => {
    expect(channel).toBe("source");
    calls.push({
      operation: path.split("/").at(-1) ?? "",
      epoch: req.headers.get("X-Kabiro-Writer-Epoch"),
      body: await req.json(),
    });
    return Response.json({ confirmed: true });
  };
  const native = createSubstrateSources(f.database, f.hub);
  const source = createWorkspaceSourceController(f.database, f.hub, native);
  const lifecycle = f.database.coordination();
  let held = false;
  try {
    await seedReadyAttempt(f, actorUID, true);
    await f.admitActorSource(actorUID);
    const req = () =>
      new Request("https://kabiro.test/source/write", {
        method: "POST",
        headers: { "X-Kabiro-Writer-Epoch": "999" },
        body: '{"path":"owned","content":"eA=="}',
      });
    expect((await source.forward(f.workspaceID, f.userID, "write", req())).status).toBe(200);
    expect(calls).toEqual([
      { operation: "fence", epoch: null, body: { writerEpoch: 42, writable: true } },
      { operation: "write", epoch: "42", body: { path: "owned", content: "eA==" } },
    ]);
    await source.fenceChange(f.changeID, "43", false);
    expect(calls.at(-1)?.body).toEqual({ writerEpoch: 43, writable: false });
    expect((await native.lease(f.workspaceID))?.writerEpoch).toBe(1);
    await lifecycle`SELECT pg_advisory_lock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    held = true;
    await expect(source.fenceChange(f.changeID, "44", false)).rejects.toThrow(
      "Source owner is busy",
    );
    await lifecycle`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    held = false;
    await sql`UPDATE kabiro.change SET writer_state='unassigned',writer_user_id=NULL,writer_epoch=44 WHERE id=${f.changeID}`;
    await expect(source.forward(f.workspaceID, f.userID, "write", req())).rejects.toThrow(
      "observation-only",
    );
    const count = calls.length;
    expect((await source.forward(f.workspaceID, f.userID, "read", req())).status).toBe(200);
    expect(calls).toHaveLength(count + 1);
    await sql`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=2,source_checkpoint_id=${uid()} WHERE id=${f.workspaceID}`;
    await expect(source.fenceChange(f.changeID, "45", true)).rejects.toThrow(
      "Source owner is frozen",
    );
    await expect(source.forward(f.workspaceID, f.userID, "read", req())).rejects.toThrow(
      "frozen or unavailable",
    );
    expect([
      ...(await sql`SELECT to_regclass('kabiro.workspace_source') AS source, to_regclass('kabiro.kabirobox_worker') AS worker`),
    ]).toEqual([{ source: null, worker: null }]);
  } finally {
    if (held)
      await lifecycle`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    await lifecycle.end({ timeout: 1 });
    await source.close();
    await f.dispose();
  }
}, 60_000);

test("native editor metadata queues brief contention under the existing exclusive lock but still refuses a long lifecycle operation", async () => {
  const f = await substrateFixture();
  const actorUID = uid();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  f.hub.sourceConnected = () => true;
  f.hub.request = async () => {
    calls++;
    active++;
    maximumActive = Math.max(maximumActive, active);
    if (calls === 1) {
      entered.resolve();
      await release.promise;
    }
    active--;
    return Response.json({ content: "eA==", version: "owned-current-version" });
  };
  const native = createSubstrateSources(f.database, f.hub);
  const source = createWorkspaceSourceController(f.database, f.hub, native);
  const lifecycle = f.database.coordination();
  let held = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reads: Promise<Response>[] = [];
  const req = () =>
    new Request("https://kabiro.test/source/read", {
      method: "POST",
      body: '{"path":"package.json"}',
    });
  try {
    await seedReadyAttempt(f, actorUID);
    await f.admitActorSource(actorUID);
    reads.push(source.forward(f.workspaceID, f.userID, "read", req()));
    await entered.promise;
    for (let i = 0; i < 3; i++) reads.push(source.forward(f.workspaceID, f.userID, "read", req()));
    const completed = Promise.all(reads);
    timer = setTimeout(() => release.resolve(), 200);
    for (const response of await completed) expect(response.status).toBe(200);
    expect(calls).toBe(4);
    expect(maximumActive).toBe(1);
    await lifecycle`SELECT pg_advisory_lock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    held = true;
    await expect(source.forward(f.workspaceID, f.userID, "read", req())).rejects.toThrow(
      "Source owner is busy",
    );
    expect(calls).toBe(4);
    expect(await native.lease(f.workspaceID)).toMatchObject({
      owner: "actor",
      writable: true,
      writerEpoch: 1,
      generation: 0,
    });
  } finally {
    release.resolve();
    if (timer) clearTimeout(timer);
    await Promise.allSettled(reads);
    if (held)
      await lifecycle`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    await lifecycle.end({ timeout: 1 });
    await source.close();
    await f.dispose();
  }
}, 60_000);

test("Source lease/confirmed generation survives lost upload reply, rejects stale transfer and retains the original writer until durable ROOTFS", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  const rpc = createActorRpc(f);
  const controller = await f.controller(rpc.call);
  const bytes = new TextEncoder().encode("bounded immutable export protocol fixture");
  const bundle = {
    version: 1,
    bytes: bytes.length,
    sha256: objectDigest(bytes),
    chunks: [objectDigest(bytes)],
  };
  const stored = new Map<string, Uint8Array>();
  let lost = true;
  let checkpointFailure: string | undefined;
  let removed = 0;
  const drained: string[] = [];
  const workDrained: string[] = [];
  const objects: PrivateObjects = {
    async put(key, data) {
      const old = stored.get(key);
      if (old && objectDigest(old) !== objectDigest(data))
        throw new Error("immutable object changed");
      stored.set(key, new Uint8Array(data));
      if (lost && key.endsWith("chunk-0")) {
        lost = false;
        throw new Error("lost upload reply");
      }
    },
    async read(key) {
      const data = stored.get(key);
      if (!data) throw new Error("missing owned Source object");
      return new Uint8Array(data);
    },
    async remove() {
      removed++;
    },
    async open() {
      throw new Error("not used");
    },
  };
  f.hub.parentOperation = async (_id, op) => {
    expect(op["data"]).toBe(op.operationId);
    expect(workDrained.at(-1)).toBe(op.operationId);
    drained.push(op.operationId);
    return {};
  };
  f.hub.childOperation = async (_id, op) => {
    expect(op["action"]).toBe("source-drain");
    workDrained.push(op["operationId"] ?? "");
  };
  f.hub.sourceConnected = () => true;
  f.hub.request = async (_attempt, channel, req, path) => {
    expect(channel).toBe("source");
    expect((await req.json()).writerEpoch).toBe(2);
    if (path.endsWith("/checkpoint") && checkpointFailure) {
      return Response.json(
        { error: "private error text must not be forwarded" },
        { status: 503, headers: { "X-Kabiro-Source-Checkpoint-Failure": checkpointFailure } },
      );
    }
    return path.endsWith("/checkpoint") ? Response.json(bundle) : new Response(bytes);
  };
  const source = createSubstrateSources(f.database, f.hub, objects);
  let publication: ReturnType<typeof createSubstrateSources> | undefined;
  let stateDirectory: string | undefined;
  try {
    await controller.start(f.projectID, f.userID);
    const actorUID = (await controller.get(f.attemptID))?.native?.actorUID;
    if (!actorUID) throw new Error("original Actor fixture UID missing");
    await f.admitActorSource(actorUID);
    const token = runtimeConnectorTokens("owned-native-secret", f.attemptID, 1).parent;
    const req = (extra: Record<string, string> = {}) =>
      new Request(`https://kabiro.test/internal/substrate-source/${f.attemptID}`, {
        headers: {
          authorization: `Bearer ${token}`,
          "X-Kabiro-Runtime-Actor-UID": actorUID,
          "X-Kabiro-Runtime-Generation": "1",
          ...extra,
        },
      });
    for (const extra of [
      {},
      { "X-Kabiro-Runtime-Actor-UID": uid() },
      { "X-Kabiro-Runtime-Generation": "2" },
    ])
      expect((await source.restoreEndpoint(req(extra), f.attemptID)).status).toBe(403);
    for (const [failure, expected] of [
      [
        "ownership-mode",
        "Complete Source checkpoint is unavailable (HTTP 503; ownership-mode); original owner remains fenced",
      ],
      [
        "private-source-name-sensitive-capability",
        "Complete Source checkpoint is unavailable (HTTP 503; original owner remains fenced)",
      ],
    ] as const) {
      checkpointFailure = failure;
      await expect(source.freezeActor(f.workspaceID, f.attemptID, sql)).rejects.toThrow(
        failure === "ownership-mode"
          ? expected
          : "Complete Source checkpoint is unavailable (HTTP 503); original owner remains fenced",
      );
    }
    checkpointFailure = undefined;
    await expect(source.freezeActor(f.workspaceID, f.attemptID, sql)).rejects.toThrow(
      "lost upload reply",
    );
    const frozen = await source.lease(f.workspaceID);
    expect(frozen).toMatchObject({
      owner: "actor",
      writerEpoch: 2,
      writable: false,
      generation: 0,
      checkpoint: null,
    });
    if (!frozen?.checkpointID) throw new Error("Frozen Source checkpoint identity missing");
    await source.freezeActor(f.workspaceID, f.attemptID, sql);
    const confirmed = await source.lease(f.workspaceID);
    expect(confirmed).toMatchObject({
      owner: "actor",
      writerEpoch: 2,
      writable: false,
      generation: 1,
    });
    expect(confirmed?.checkpoint?.id).toBe(frozen.checkpointID);
    expect(new Set(drained).size).toBe(1);
    expect(stored.size).toBe(2);
    expect(removed).toBe(0);
    await source.freezeActor(f.workspaceID, f.attemptID, sql);
    expect(drained).toHaveLength(4);
    await sql`UPDATE kabiro.runtime_attempt SET state='pausing' WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.runtime_attempt SET state='paused',
      checkpoint=${JSON.stringify({ actorUID, fidelity: "SNAPSHOT_FIDELITY_ROOTFS", generation: 1, durableSnapshot: { state: "SNAPSHOT_STORAGE_STATE_COMPLETED" } })}::text::jsonb,
      observation=${JSON.stringify({ status: { state: "ACTOR_STATE_SUSPENDED", lastAssignedGeneration: 1 } })}::text::jsonb
      WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.development_workspace SET source_owner='service',source_writer_epoch=3,source_writable=true,source_service_base=source_checkpoint_id,source_checkpoint_id=NULL WHERE id=${f.workspaceID}`;
    const suspended = rpc.actor();
    if (!suspended) throw new Error("Owned Actor observation missing");
    const snapUri = (id: string) =>
      `s3://owned/prefix/atespaces/${f.atespace}/actors/${actorUID}/snapshots/${id}`;
    const snapshot = {
      uuid: uid(),
      generation: 1,
      owner: "SNAPSHOT_OWNER_ACTOR",
      fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      actorTemplateUid: f.config.templateUID,
      sandboxRuntime: f.config.runtime,
      durableSnapshot: { state: "SNAPSHOT_STORAGE_STATE_COMPLETED", object: { snapshotUri: "" } },
    };
    snapshot.durableSnapshot.object.snapshotUri = snapUri(snapshot.uuid);
    suspended.status = {
      state: "ACTOR_STATE_SUSPENDED",
      lastAssignedGeneration: 1,
      snapshots: [snapshot],
    };
    suspended.metadata.version = "3";
    await sql`UPDATE kabiro.runtime_attempt SET checkpoint=${JSON.stringify({ actorUID, templateUID: f.config.templateUID, ...snapshot })}::text::jsonb,observation=${JSON.stringify(suspended)}::text::jsonb WHERE id=${f.attemptID}`;
    const pausedView = await controller.get(f.attemptID);
    expect(pausedView?.native).toMatchObject({
      sourceHandoff: "confirmed-same-node",
      portable: false,
      state: "ACTOR_STATE_SUSPENDED",
    });
    expect(
      runtimeAttemptSchema.parse(JSON.parse(JSON.stringify(pausedView))).native?.sourceHandoff,
    ).toBe("confirmed-same-node");
    snapshot.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
    suspended.metadata.version = "4";
    await expect(controller.get(f.attemptID)).rejects.toThrow();
    snapshot.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_COMPLETED";
    const originalSnapshot = snapshot.uuid;
    snapshot.uuid = uid();
    snapshot.durableSnapshot.object.snapshotUri = snapUri(snapshot.uuid);
    suspended.metadata.version = "5";
    await expect(controller.get(f.attemptID)).rejects.toThrow("snapshot identity differs");
    snapshot.uuid = originalSnapshot;
    snapshot.durableSnapshot.object.snapshotUri = snapUri(snapshot.uuid);
    suspended.metadata.version = "6";
    expect(await source.lease(f.workspaceID)).toMatchObject({
      owner: "service",
      writerEpoch: 3,
      writable: true,
      generation: 1,
      serviceBase: frozen.checkpointID,
    });
    const lifecycle = f.database.coordination();
    try {
      await lifecycle`SELECT pg_advisory_lock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
      expect(await source.available(f.workspaceID)).toBe(false);
    } finally {
      await lifecycle`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
      await lifecycle.end({ timeout: 1 });
    }
    expect((await source.restoreEndpoint(req(), f.attemptID)).status).toBe(403);
    expect(removed).toBe(0);
    await mkdir(".kabiro/test-results", { recursive: true });
    stateDirectory = await mkdtemp(resolve(".kabiro/test-results/source-publication-"));
    const priorState = process.env["KABIRO_STATE_DIRECTORY"];
    const priorBinary = process.env["KABIRO_SOURCE_SERVICE_BINARY"];
    try {
      process.env["KABIRO_STATE_DIRECTORY"] = stateDirectory;
      process.env["KABIRO_SOURCE_SERVICE_BINARY"] = join(stateDirectory, "unavailable-connector");
      publication = createSubstrateSources(f.database, f.hub, objects);
    } finally {
      if (priorState === undefined) delete process.env["KABIRO_STATE_DIRECTORY"];
      else process.env["KABIRO_STATE_DIRECTORY"] = priorState;
      if (priorBinary === undefined) delete process.env["KABIRO_SOURCE_SERVICE_BINARY"];
      else process.env["KABIRO_SOURCE_SERVICE_BINARY"] = priorBinary;
    }
    const base = join(stateDirectory, "workspace-source", f.workspaceID, frozen.checkpointID);
    await expect(publication.available(f.workspaceID)).rejects.toThrow();
    await expect(lstat(base)).rejects.toThrow();
    await mkdir(join(base, "project"), { recursive: true });
    await writeFile(join(base, "project", "private.txt"), "retained private file", { mode: 0o600 });
    await expect(publication.available(f.workspaceID)).rejects.toThrow(
      "Unconfirmed existing Source was preserved",
    );
    const savedCheckpoint = (await source.lease(f.workspaceID))?.checkpoint;
    if (!savedCheckpoint) throw new Error("Confirmed Source checkpoint missing");
    await writeFile(
      join(base, "confirmed.json"),
      JSON.stringify({ ...savedCheckpoint, workspaceID: uid() }),
      { mode: 0o600 },
    );
    await expect(publication.available(f.workspaceID)).rejects.toThrow(
      "Source materialization identity changed",
    );
    expect(await readFile(join(base, "project", "private.txt"), "utf8")).toBe(
      "retained private file",
    );
    expect(await source.lease(f.workspaceID)).toMatchObject({
      owner: "service",
      writable: true,
      generation: 1,
    });
  } finally {
    await publication?.close();
    await source.close();
    await f.dispose();
    if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
  }
}, 60_000);

test("native Ticket Source forwards Change writer epochs and handoff fences, never storage ownership as human authority", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const actorUID = uid();
  const calls: { operation: string; epoch: string | null; body: Record<string, unknown> }[] = [];
  let fenceConfirmed = true;
  f.hub.sourceConnected = () => true;
  f.hub.request = async (_attempt, channel, req, path) => {
    expect(channel).toBe("source");
    const operation = path.split("/").at(-1) ?? "";
    calls.push({
      operation,
      epoch: req.headers.get("X-Kabiro-Writer-Epoch"),
      body: await req.json(),
    });
    return Response.json(
      { confirmed: fenceConfirmed },
      { status: operation === "fence" && !fenceConfirmed ? 409 : 200 },
    );
  };
  const native = createSubstrateSources(f.database, f.hub);
  const source = createWorkspaceSourceController(f.database, f.hub, native);
  const lifecycle = f.database.coordination();
  try {
    await seedReadyAttempt(f, actorUID, true);
    await sql`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${actorUID} WHERE id=${f.workspaceID} AND source_owner IS NULL`;
    const req = () =>
      new Request("https://kabiro.test/source", {
        method: "POST",
        headers: { "X-Kabiro-Writer-Epoch": "1" },
        body: JSON.stringify({ path: "owned.txt", content: "eA==" }),
      });
    expect((await source.forward(f.workspaceID, f.userID, "write", req())).status).toBe(200);
    expect(
      calls.map((c) => ({
        operation: c.operation,
        epoch: c.epoch,
        writerEpoch: c.body["writerEpoch"],
      })),
    ).toEqual([
      { operation: "fence", epoch: null, writerEpoch: 42 },
      { operation: "write", epoch: "42", writerEpoch: undefined },
    ]);
    expect((await native.lease(f.workspaceID))?.writerEpoch).toBe(1);
    await source.fenceChange(f.changeID, "43", false);
    expect(calls.at(-1)).toMatchObject({
      operation: "fence",
      body: { writerEpoch: 43, writable: false },
    });
    fenceConfirmed = false;
    await expect(source.fenceChange(f.changeID, "44", false)).rejects.toThrow("unconfirmed");
    fenceConfirmed = true;
    await lifecycle`SELECT pg_advisory_lock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    try {
      await expect(source.fenceChange(f.changeID, "44", false)).rejects.toThrow("busy");
    } finally {
      await lifecycle`SELECT pg_advisory_unlock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
    }
    await sql`UPDATE kabiro.change SET writer_state='unassigned',writer_user_id=NULL,writer_epoch=44 WHERE id=${f.changeID}`;
    const count = calls.length;
    await expect(source.forward(f.workspaceID, f.userID, "write", req())).rejects.toThrow(
      "observation-only",
    );
    expect(calls).toHaveLength(count);
    expect((await source.forward(f.workspaceID, f.userID, "read", req())).status).toBe(200);
    expect([...(await sql`SELECT to_regclass('kabiro.workspace_source') AS source`)]).toEqual([
      { source: null },
    ]);
  } finally {
    await lifecycle.end({ timeout: 1 });
    await source.close();
    await f.dispose();
  }
}, 60_000);
