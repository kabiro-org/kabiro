import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { hashConnectorToken, runtimeConnectorTokens } from "#domain/runtime";
import {
  type NativeActor,
  nativeActor,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/coding/runtime/contracts";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { substrateFixture } from "../fixtures/substrate";

type SubFixture = Awaited<ReturnType<typeof substrateFixture>>;

const uid = () => crypto.randomUUID();
const withSub = <T>(fn: (f: SubFixture) => Promise<T>) => withOwnedResource(substrateFixture, fn);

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
    setActor(next: NativeActor | null) {
      actor = next;
    },
  };
}

test(
  "native Source forwarding enforces personal RBAC and pausing fence without waking compute",
  () =>
    withSub(async (f) => {
      const sql = f.database.client;
      const calls: string[] = [];
      const c = await f.controller(createMockRpc(f, { calls, resumeVersion: "2" }).call);
      const forwarded: Array<{ attemptID: string; path: string }> = [];
      f.hub.sourceConnected = () => true;
      f.hub.request = async (attemptID, channel, _req, path) => {
        expect(channel).toBe("source");
        forwarded.push({ attemptID, path });
        return Response.json({ confirmed: true });
      };
      const source = createWorkspaceSourceController(f.database, f.hub);
      try {
        await c.start(f.projectID, f.userID);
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
        expect((await source.ensurePersonal(f.projectID, f.userID)).state).toBe("ready");
        const req = () =>
          new Request("https://kabiro.test/source/write", {
            method: "POST",
            body: JSON.stringify({ path: "private.txt", content: "b3duZWQ=" }),
          });
        expect((await source.forward(f.workspaceID, f.userID, "write", req())).status).toBe(200);
        expect(forwarded).toEqual([
          { attemptID: f.attemptID, path: `/v1/workspaces/${f.workspaceID}/write` },
        ]);
        const other = uid();
        await sql`INSERT INTO auth."user"(id,name,email) VALUES(${other},'Other owner',${`${other}@kabiro.local`})`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${other},'developer',${f.userID})`;
        await expect(source.forward(f.workspaceID, other, "write", req())).rejects.toThrow(
          "Workspace not found",
        );
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        await expect(source.forward(f.workspaceID, f.userID, "write", req())).rejects.toThrow();
        await sql`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        await sql`UPDATE kabiro.runtime_attempt SET state='pausing' WHERE id=${f.attemptID}`;
        const before = [...calls];
        await expect(source.forward(f.workspaceID, f.userID, "read", req())).rejects.toThrow(
          "Compute is changing state",
        );
        expect(calls).toEqual(before);
        expect(forwarded).toHaveLength(1);
      } finally {
        await source.close();
      }
    }),
  60_000,
);

test(
  "Start, Connector RBAC, and Stop handle lost Create/Delete replies without allocating a second Actor",
  () =>
    withSub(async (f) => {
      const sql = f.database.client;
      let creates = 0,
        deletes = 0;
      const rpc = createMockRpc(f, {
        resumeVersion: "2",
        onCreate: async () => {
          creates++;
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
      const c = await f.controller(rpc.call);
      await expect(c.start(f.projectID, f.userID)).rejects.toThrow("lost Create reply");
      const started = await c.start(f.projectID, f.userID);
      expect(runtimeAttemptSchema.parse(JSON.parse(JSON.stringify(started))).native).toMatchObject({
        engine: "substrate",
        state: "ACTOR_STATE_RUNNING",
        coldRestart: true,
        portable: false,
      });
      expect(creates).toBe(1);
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
      const currentActor = rpc.actor();
      if (!currentActor) throw new Error("Actor missing");
      currentActor.status.state = "ACTOR_STATE_CRASHED";
      expect(await c.authorizeConnector(req())).toBe(false);
      currentActor.status.state = "ACTOR_STATE_RUNNING";
      headers["x-kabiro-runtime-actor-uid"] = uid();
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
    }),
  60_000,
);

test(
  "Suspend validates durable ROOTFS snapshots, recovers idempotently from lost reply, and resumes cleanly",
  () =>
    withSub(async (f) => {
      const sql = f.database.client;
      let durable = true,
        mismatch = false,
        lostSuspendReply = true,
        suspends = 0;
      const rpc = createMockRpc(f, {
        onCreate: async () => nativeActor.parse(f.actor()),
        onSuspend: async (actor, req) => {
          suspends++;
          expect(req).toEqual({
            actor: { atespace: f.atespace, name: actor.metadata.name },
            options: { mode: "DURABILITY_MODE_SYNCHRONOUS" },
          });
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
                state: durable
                  ? "SNAPSHOT_STORAGE_STATE_COMPLETED"
                  : "SNAPSHOT_STORAGE_STATE_PENDING",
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
        (
          await sql`SELECT NULLIF(meta->'checkpoint', 'null'::jsonb) AS checkpoint FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`
        )[0]?.["checkpoint"];
      await c.start(f.projectID, f.userID);
      await expect(c.pause(f.attemptID)).rejects.toThrow("lost Suspend reply");
      expect((await c.pause(f.attemptID))?.state).toBe("paused");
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
      for (const v of completed.status.snapshots ?? [])
        (v as { durableSnapshot: { state: string } }).durableSnapshot.state =
          "SNAPSHOT_STORAGE_STATE_COMPLETED";
      completed.metadata.version = String(BigInt(completed.metadata.version) + 1n);
      rpc.setActor(completed);
      await c.resumeForApp(f.attemptID, f.userID);
      const next = await readCheckpoint();
      expect([next.generation, suspends]).toEqual([2, 2]);
      mismatch = true;
      await expect(c.pause(f.attemptID)).rejects.toThrow("generation");
      expect(await readCheckpoint()).toEqual(next);
    }),
  60_000,
);

test("observation rejects stale version, recreated UID, AlreadyExists, preexisting Actor, and tampered template", async () => {
  await withSub(async (f) => {
    const rpc = createMockRpc(f, { resumeVersion: "3" });
    const c = await f.controller(rpc.call);
    await c.start(f.projectID, f.userID);
    const observed = rpc.actor();
    if (!observed) throw new Error("fixture not created");
    observed.metadata.version = "2";
    await expect(c.get(f.attemptID)).rejects.toThrow("Stale");
    observed.metadata.version = "4";
    observed.metadata.uid = uid();
    await expect(c.get(f.attemptID)).rejects.toThrow("binding");
  });
  await withSub(async (rejected) => {
    let existing = false,
      creates = 0;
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
    await expect(refused.start(rejected.projectID, uid())).rejects.toThrow();
    expect(creates).toBe(0);
    await expect(refused.start(rejected.projectID, rejected.userID)).rejects.toThrow(
      "racing foreign",
    );
    await expect(refused.start(rejected.projectID, rejected.userID)).rejects.toThrow(
      "never adopted",
    );
    expect(creates).toBe(1);
    rejected.template.metadata.uid = uid();
    await expect(refused.get(rejected.attemptID)).rejects.toThrow();
  });
}, 60_000);
