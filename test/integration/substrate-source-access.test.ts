import { afterAll, beforeAll, expect, test } from "bun:test";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createWorkspaceCollaboration } from "../../apps/kabiro/src/workspace/collaboration";
import { createWorkspaceCommands } from "../../apps/kabiro/src/workspace/commands";
import { createWorkspaceComputeAccess } from "../../apps/kabiro/src/workspace/compute-access";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { ownedPostgresServer } from "../fixtures/postgres-server";
import { startSubstrateFixtureWorkspace, substrateFixture } from "../fixtures/substrate";

type RetainedFixture = Awaited<ReturnType<typeof retainedReadFixture>>;
type MutationFixture = Awaited<ReturnType<typeof mutationFixture>>;
type SourceCtl = ReturnType<typeof createWorkspaceSourceController>;
type SourceCtlOptions = Parameters<typeof createWorkspaceSourceController>[3];

const uid = () => crypto.randomUUID();
const postJson = (op: string, body: Record<string, unknown> = { path: "README.md" }) =>
  new Request(`https://kabiro.test/${op}`, { method: "POST", body: JSON.stringify(body) });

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

async function retainedReadFixture(kind: "personal" | "ticket" = "ticket") {
  const f = await substrateFixture("a".repeat(40), kind);
  const sql = f.database.client;
  const source = createSubstrateSources(f.database, f.hub);
  let actor: ReturnType<typeof f.actor> | undefined;
  let creates = 0;
  let resumes = 0;
  let suspendGeneration = 0;
  let resumeProbe: (() => Promise<void>) | undefined;
  const requests: string[] = [];
  const attach = source.attach;
  source.attach = async (workspaceID, actorUID, tx) => {
    if (!(await source.lease(workspaceID, tx))) await f.admitActorSource(actorUID, tx);
    await attach(workspaceID, actorUID, tx);
  };
  try {
    if (kind === "ticket")
      await sql`UPDATE kabiro.change SET writer_state='human',writer_user_id=${f.userID} WHERE id=${f.changeID}`;
    const runtime = await f.controller(async (method) => {
      if (method === "GetAtespace") return f.space;
      if (method === "GetActorTemplate") return f.template;
      if (method === "GetActor") {
        if (!actor) throw new SubstrateRPCError("NotFound", "absent");
        return structuredClone(actor);
      }
      if (method === "CreateActor") {
        creates++;
        actor = await f.createdActor();
        return structuredClone(actor);
      }
      if (method === "ResumeActor" && actor) {
        resumes++;
        actor.metadata.version = String(Number(actor.metadata.version) + 1);
        actor.status = {
          ...actor.status,
          state: resumeProbe ? "ACTOR_STATE_RESUMING" : "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        await resumeProbe?.();
        actor.status.state = "ACTOR_STATE_RUNNING";
        return { actor: structuredClone(actor) };
      }
      if (method === "SuspendActor" && actor) {
        const uuid = uid();
        const generation = ++suspendGeneration;
        actor.metadata.version = String(Number(actor.metadata.version) + 1);
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: generation,
          snapshots: [
            {
              uuid,
              generation,
              owner: "SNAPSHOT_OWNER_ACTOR",
              fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
              actorTemplateUid: f.config.templateUID,
              sandboxRuntime: f.config.runtime,
              durableSnapshot: {
                state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                object: {
                  snapshotUri: `s3://owned/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${uuid}`,
                },
              },
            },
          ],
        };
        return { actor: structuredClone(actor) };
      }
      throw new Error(`Unexpected controlled native operation ${method}`);
    }, source);
    if (kind === "ticket") await runtime.startPersisted(f.changeID, f.userID);
    else await runtime.start(f.projectID, f.userID);
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    await runtime.pause(f.attemptID);
    f.hub.sourceConnected = () => actor?.status.state === "ACTOR_STATE_RUNNING";
    f.hub.ready = () => false;
    f.hub.request = async (attemptID, channel, _request, path) => {
      expect([attemptID, channel]).toEqual([f.attemptID, "source"]);
      requests.push(path);
      return Response.json({ content: "cmV0YWluZWQ=", version: "retained-version" });
    };
    const controller = createWorkspaceSourceController(f.database, f.hub, source, {
      async wakeForAccess(workspaceID, userID, signal, write = true) {
        await createWorkspaceComputeAccess(f.database, f.hub, runtime, () => false)(
          workspaceID,
          userID,
          write,
          undefined,
          signal,
          true,
        );
      },
    });
    return {
      ...f,
      sql,
      runtime,
      controller,
      source,
      requests,
      creates: () => creates,
      resumes: () => resumes,
      actor: () => actor,
      onResume(probe: () => Promise<void>) {
        resumeProbe = probe;
      },
      async dispose() {
        await controller.close();
        await source.close();
        await f.dispose();
      },
    };
  } catch (cause) {
    await source.close();
    await f.dispose();
    throw cause;
  }
}

async function withRetained<T>(
  fn: (f: RetainedFixture) => Promise<T>,
  kind: "personal" | "ticket" = "ticket",
) {
  const f = await retainedReadFixture(kind);
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

async function seedChangeTurn(f: RetainedFixture, state: "pending" | "completed") {
  const turnID = uid();
  await f.sql`INSERT INTO kabiro.agent_turn
    (id,command_id,project_id,ticket_id,change_id,created_by,input,input_digest,authority,state)
    VALUES(${turnID},${turnID},${f.projectID},${f.ticketID},${f.changeID},${f.userID},
      '{"kind":"change-start"}',${(state === "completed" ? "a" : "b").repeat(64)},
      jsonb_build_object('mode','build','requirementRevisionId',
        (SELECT ticket.approved_requirement_revision_id FROM kabiro.change c
          JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id AND ticket.requirement_approval_id=c.requirement_approval_id
          WHERE c.id=${f.changeID})),${state})`;
  return turnID;
}

test.each(["active", "delivered"] as const)(
  "composed current-file read wakes the retained %s Ticket Actor without acquiring editing",
  (state) =>
    withRetained(async (f) => {
      const commands = createWorkspaceCommands(f.database, f.hub, f.runtime, "owned-command-key");
      try {
        if (state === "delivered") {
          const turnID = await seedChangeTurn(f, "completed");
          await f.sql`UPDATE kabiro.change SET writer_state='agent',writer_turn_id=${turnID},writer_user_id=NULL WHERE id=${f.changeID}`;
        } else {
          await f.sql`UPDATE kabiro.change SET writer_state='unassigned',writer_user_id=NULL WHERE id=${f.changeID}`;
        }
        await f.sql`UPDATE kabiro.change SET state=${state},
          cancel_requested_at=CASE WHEN ${state}='delivered' THEN now() ELSE NULL END
          WHERE id=${f.changeID}`;
        const before =
          await f.sql`SELECT id,writer_state,writer_epoch,writer_user_id,writer_turn_id,writer_fence_attempt_id,writer_fence_required,writer_requested_by,writer_request_id,writer_handoff_kind,writer_updated_at FROM kabiro.change ORDER BY id`;
        const lease =
          await f.sql`SELECT id,source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace ORDER BY id`;
        const actorUID = f.actor()?.metadata.uid;
        await expect(f.runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          /Ticket execution|commissioned Ticket writer/,
        );
        for (const op of ["list", "read"]) {
          const res = await f.controller.forward(f.workspaceID, f.userID, op, postJson(op));
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject({ version: "retained-version" });
        }
        expect(f.resumes()).toBe(2);
        expect(f.creates()).toBe(1);
        expect(f.requests).toHaveLength(2);
        expect(f.actor()?.metadata.uid).toBe(actorUID);
        expect(
          await f.sql`SELECT id,writer_state,writer_epoch,writer_user_id,writer_turn_id,writer_fence_attempt_id,writer_fence_required,writer_requested_by,writer_request_id,writer_handoff_kind,writer_updated_at FROM kabiro.change ORDER BY id`,
        ).toEqual(before);
        expect(
          await f.sql`SELECT id,source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace ORDER BY id`,
        ).toEqual(lease);
        expect(await f.sql`SELECT id FROM kabiro.agent_turn`).toHaveLength(
          state === "delivered" ? 1 : 0,
        );
        expect(await f.sql`SELECT id FROM kabiro.agent_turn WHERE state<>'completed'`).toHaveLength(
          0,
        );
        expect(await f.sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(1);
        expect((await f.runtime.get(f.attemptID))?.state).toBe("starting");
        await expect(
          f.controller.forward(f.workspaceID, f.userID, "write", postJson("write")),
        ).rejects.toThrow("observation-only");
        for (const kind of ["shell", "terminal"] as const) {
          await expect(
            commands.start(
              f.userID,
              {
                workspaceID: f.workspaceID,
                requestID: uid(),
                command: "must not execute",
                env: {},
              },
              kind,
            ),
          ).rejects.toThrow("observation-only");
        }
        expect(
          await f.sql`SELECT id FROM kabiro.operation WHERE kind='workspace.command'`,
        ).toHaveLength(0);
      } finally {
        await commands.close();
      }
    }),
  30_000,
);

test(
  "delivered read wake admits only the retained Source Parent during native Resume",
  () =>
    withRetained(async (f) => {
      await f.sql`UPDATE kabiro.change SET state='delivered',cancel_requested_at=now() WHERE id=${f.changeID}`;
      const req = (role: "parent" | "child") =>
        new Request("https://kabiro.test/internal/runtime-connect", {
          headers: {
            "x-kabiro-runtime-attempt": f.attemptID,
            "x-kabiro-runtime-generation": "1",
            "x-kabiro-runtime-actor-uid": f.actor()?.metadata.uid ?? "",
            "x-kabiro-connector-role": role,
          },
        });
      f.onResume(async () => {
        expect(await f.runtime.authorizeConnector(req("parent"))).toBe(true);
        expect(await f.runtime.authorizeConnector(req("child"))).toBe(false);
      });
      expect(
        (
          await f.controller.forward(
            f.workspaceID,
            f.userID,
            "list",
            postJson("list", { path: "" }),
          )
        ).status,
      ).toBe(200);
      expect(await f.runtime.authorizeConnector(req("parent"))).toBe(true);
      expect(await f.runtime.authorizeConnector(req("child"))).toBe(false);
      await f.runtime.status(f.attemptID, "source-ready");
      expect(f.resumes()).toBe(2);
      expect(f.creates()).toBe(1);
    }),
  30_000,
);

test.each([
  "pending-coding",
  "pending-stop",
  "source-frozen",
  "never-ready",
  "stop-intended",
  "cancelled-ticket",
  "failed",
  "foreign-actor",
  "stale-native-version",
] as const)(
  "retained current-file wake refuses %s without native dispatch or Source changes",
  (scenario) =>
    withRetained(async (f) => {
      if (scenario === "pending-coding") await seedChangeTurn(f, "pending");
      if (scenario === "pending-stop") {
        await f.sql`UPDATE kabiro.change
          SET session_runtime_attempt_id=${f.attemptID},session_state='stopped',session_created_by=${f.userID},session_created_at=now(),session_updated_at=now(),session_stop_pending=true
          WHERE id=${f.changeID}`;
      }
      if (scenario === "source-frozen") {
        await f.sql`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=source_writer_epoch+1,source_checkpoint_id=${uid()} WHERE id=${f.workspaceID}`;
      }
      if (scenario === "never-ready")
        await f.sql`UPDATE kabiro.runtime_attempt SET ready_at=NULL WHERE id=${f.attemptID}`;
      if (scenario === "stop-intended") {
        await f.sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${f.attemptID}`;
      }
      if (scenario === "cancelled-ticket")
        await f.sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
      if (scenario === "failed")
        await f.sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
      const actor = f.actor();
      if (!actor) throw Error("Retained fixture Actor is missing");
      if (scenario === "foreign-actor") actor.metadata.uid = uid();
      if (scenario === "stale-native-version") actor.metadata.version = "1";
      const lease =
        await f.sql`SELECT id,source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace ORDER BY id`;
      await expect(f.runtime.resumeForSource(f.attemptID, f.userID)).rejects.toThrow(
        scenario === "foreign-actor"
          ? "Native Actor differs from its immutable create binding"
          : scenario === "stale-native-version"
            ? "Stale native resource version"
            : "Current retained Actor Source grant required",
      );
      expect(f.resumes()).toBe(1);
      expect(f.creates()).toBe(1);
      expect(f.requests).toEqual([]);
      expect(
        await f.sql`SELECT id,source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace ORDER BY id`,
      ).toEqual(lease);
    }),
  30_000,
);

test(
  "source-only owner read wakes personal compute, but revocation during wake prevents the read",
  () =>
    withRetained(async (f) => {
      f.onResume(async () => {
        await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      });
      await expect(
        f.controller.forward(f.workspaceID, f.userID, "read", postJson("read")),
      ).rejects.toThrow("Developer access required");
      expect(f.resumes()).toBe(2);
      expect(f.creates()).toBe(1);
      expect(f.requests).toEqual([]);
      expect(await f.sql`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
    }, "personal"),
  30_000,
);

test(
  "background shared-editor synchronization never resumes paused canonical Source",
  () =>
    withRetained(async (f) => {
      const collaboration = createWorkspaceCollaboration(f.database, f.controller);
      const actor = { userID: f.userID, sessionID: uid(), kind: "person" as const };
      const input = { path: "README.md", participantID: uid(), clientID: 1, vector: "" };
      f.hub.request = async (_attemptID, _channel, _request, path) => {
        f.requests.push(path);
        return Response.json({
          kind: "file",
          content: "cmV0YWluZWQ=",
          version: "retained-version",
          size: 8,
          mtime: 1,
          ctime: 1,
        });
      };
      try {
        await collaboration.enable(f.userID, f.workspaceID, uid());
        const lease = await f.source.lease(f.workspaceID);
        await expect(collaboration.sync(actor, f.workspaceID, input)).rejects.toThrow("paused");
        expect(f.resumes()).toBe(1);
        expect(f.actor()?.status.state).toBe("ACTOR_STATE_SUSPENDED");
        expect(f.requests).toEqual([]);
        expect(await f.source.lease(f.workspaceID)).toEqual(lease);
        expect(
          (await f.controller.forward(f.workspaceID, f.userID, "read", postJson("read"))).status,
        ).toBe(200);
        const synchronized = await collaboration.sync(actor, f.workspaceID, input);
        expect(synchronized.canWrite).toBe(true);
        await collaboration.edit(actor, f.workspaceID, {
          path: input.path,
          revision: synchronized.revision,
          edits: [{ offset: 8, deleteCount: 0, text: " unsaved shared buffer" }],
        });
        const readDoc = () =>
          f.sql`SELECT y_state,sync_state,disk_version FROM kabiro.workspace_shared_document
          WHERE workspace_id=${f.workspaceID} AND path=${input.path}`;
        const savedBuffer = await readDoc();
        await f.runtime.pause(f.attemptID);
        const reads = f.requests.length;
        for (let poll = 0; poll < 3; poll++)
          await expect(collaboration.sync(actor, f.workspaceID, input)).rejects.toThrow("paused");
        expect(f.requests).toHaveLength(reads);
        expect(await f.source.lease(f.workspaceID)).toEqual(lease);
        expect(await readDoc()).toEqual(savedBuffer);
        expect(f.resumes()).toBe(2);
        expect(f.creates()).toBe(1);
        const retained = await collaboration.read(f.userID, f.workspaceID, input.path);
        expect(retained.content).toBe("retained unsaved shared buffer");
        expect(retained.dirty).toBe(true);
        expect(f.resumes()).toBe(3);
        expect(await f.sql`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
      } finally {
        await collaboration.close();
      }
    }, "personal"),
  30_000,
);

test("a connected cold-start Source is readable before Work readiness, without admitting a new writer", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const source = createSubstrateSources(f.database, f.hub);
  const controller = createWorkspaceSourceController(f.database, f.hub, source);
  let reads = 0;
  try {
    const actorUID = uid();
    await sql.begin(async (tx) => {
      await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent,actor_uid,create_attempted_at)
        VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${"b".repeat(64)},now(),${f.userID},${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},'{}',${actorUID},now())`;
      await tx`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
      await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    });
    await f.admitActorSource(actorUID);
    f.hub.sourceConnected = () => false;
    expect(await controller.get(f.workspaceID, f.userID)).toMatchObject({
      state: "preparing",
      failure: null,
    });
    f.hub.sourceConnected = () => true;
    f.hub.request = async (_attempt, channel) => {
      expect(channel).toBe("source");
      reads++;
      return Response.json({ content: "Y29sZC1zdGFydA==" });
    };
    expect(await controller.get(f.workspaceID, f.userID)).toMatchObject({
      state: "ready",
      failure: null,
    });
    expect(
      (await controller.forward(f.workspaceID, f.userID, "read", postJson("read"))).status,
    ).toBe(200);
    expect(reads).toBe(1);
    await expect(
      controller.forward(f.workspaceID, f.userID, "write", postJson("write")),
    ).rejects.toThrow("observation-only");
    expect(reads).toBe(1);
    expect(
      (await sql`SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`)[0]?.["state"],
    ).toBe("starting");
  } finally {
    await controller.close();
    await f.dispose();
  }
}, 30_000);

test("native Source rechecks slow uploads, orders revocation after writes and closes retained watches", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  const runtime = await startSubstrateFixtureWorkspace(f);
  const source = createSubstrateSources(f.database, f.hub);
  const controller = createWorkspaceSourceController(f.database, f.hub, source);
  const finishWrite = Promise.withResolvers<void>();
  const writeStarted = Promise.withResolvers<void>();
  let calls = 0;
  let watchClosed = false;
  let pending: Promise<unknown> | undefined;
  try {
    const actorUID = (await runtime.get(f.attemptID))?.native?.actorUID;
    if (!actorUID) throw new Error("Native Source Actor is missing");
    await f.admitActorSource(actorUID);
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    f.hub.sourceConnected = () => true;
    f.hub.request = async (_attempt, _channel, request, path) => {
      calls++;
      if (path.endsWith("/fence")) return Response.json({ confirmed: true });
      if (path.endsWith("/write")) {
        writeStarted.resolve();
        await finishWrite.promise;
        return Response.json({ saved: true });
      }
      if (path.endsWith("/events")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(target) {
              target.enqueue(new TextEncoder().encode('data: {"kind":"resync","path":""}\n\n'));
              request.signal.addEventListener(
                "abort",
                () => {
                  watchClosed = true;
                  target.close();
                },
                { once: true },
              );
            },
          }),
        );
      }
      return Response.json({ content: "aHVtYW4=" });
    };
    let upload: ReadableStreamDefaultController<Uint8Array> | undefined;
    const refused = controller
      .forward(
        f.workspaceID,
        f.userID,
        "write",
        new Request("https://kabiro.test/write", {
          method: "POST",
          body: new ReadableStream<Uint8Array>({
            start(target) {
              upload = target;
            },
          }),
        }),
      )
      .then(
        () => "unexpected admission",
        (error: Error) => error.message,
      );
    await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    upload?.enqueue(new TextEncoder().encode('{"path":"app.ts"}'));
    upload?.close();
    expect(await refused).toContain("Developer access required");
    expect(calls).toBe(0);
    await sql`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    const watch = await controller.forward(
      f.workspaceID,
      f.userID,
      "events",
      new Request("https://kabiro.test/events"),
    );
    const reader = watch.body?.getReader();
    if (!reader) throw new Error("Native Source watch is missing");
    expect((await reader.read()).done).toBe(false);
    await controller.reconcileUserAccess(f.userID);
    expect(watchClosed).toBe(false);
    const write = controller.forward(
      f.workspaceID,
      f.userID,
      "write",
      postJson("write", { path: "app.ts" }),
    );
    pending = write;
    await writeStarted.promise;
    let revoked = false;
    const revoke = (async () => {
      await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      revoked = true;
      await controller.reconcileUserAccess(f.userID);
    })();
    await Bun.sleep(50);
    expect(revoked).toBe(false);
    finishWrite.resolve();
    expect((await write).status).toBe(200);
    await revoke;
    expect(watchClosed).toBe(true);
    expect((await reader.read()).done).toBe(true);
    const before = calls;
    await expect(
      controller.forward(f.workspaceID, f.userID, "read", postJson("read", { path: "app.ts" })),
    ).rejects.toThrow("Developer access required");
    expect(calls).toBe(before);
  } finally {
    finishWrite.resolve();
    await pending?.catch(() => {});
    await controller.close();
    await f.dispose();
  }
}, 30_000);

test.each(["personal", "ticket"] as const)(
  "%s metadata observes an initializing Source-only Workspace without native compute",
  async (kind) => {
    const f = await substrateFixture("a".repeat(40), kind);
    const sql = f.database.client;
    f.hub.request = async () => {
      throw new Error("An unstarted Source read must not dispatch a native request");
    };
    const source = createSubstrateSources(f.database, f.hub);
    source.available = async () => false;
    const controller = createWorkspaceSourceController(f.database, f.hub, source);
    try {
      const view =
        kind === "personal"
          ? await controller.ensurePersonal(f.projectID, f.userID)
          : await controller.ensureChange(f.changeID, f.userID);
      expect(view).toMatchObject({ workspaceID: f.workspaceID, state: "preparing", epoch: 1 });
      expect((await controller.get(f.workspaceID, f.userID)).serviceID).toBe(view.serviceID);
      await expect(controller.get(uid(), f.userID)).rejects.toThrow("Workspace not found");
      expect(await source.lease(f.workspaceID)).toMatchObject({
        owner: "service",
        actorUID: null,
        generation: 0,
        seedConfirmedAt: null,
      });
      expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      expect(
        await sql`SELECT owner_id FROM kabiro.substrate_provision WHERE kind='workspace'`,
      ).toHaveLength(0);
      expect(await sql`SELECT id FROM kabiro.development_workspace`).toHaveLength(1);
    } finally {
      await controller.close();
      await f.dispose();
    }
  },
  30_000,
);

test("Source shared-edit conflicts match literal path boundaries and rename destinations", async () => {
  const f = await substrateFixture();
  const source = createSubstrateSources(f.database, f.hub);
  const controller = createWorkspaceSourceController(f.database, f.hub, source);
  try {
    await f.database.client`INSERT INTO kabiro.workspace_shared_document
      (workspace_id,path,y_state,disk_version,sync_state)
      VALUES(${f.workspaceID},'dir%/unsaved.ts',${Buffer.alloc(0)},'owned-version','conflict')`;
    for (const [op, body, error] of [
      ["delete", { path: "dir%" }, "Shared unsaved edits"],
      ["write", { path: "dir%/unsaved.ts" }, "Shared unsaved edits"],
      ["rename", { path: "clean", destination: "dir%" }, "Shared unsaved edits"],
      ["delete", { path: "dir" }, "Source is not initialized"],
    ] as const) {
      await expect(
        controller.forward(f.workspaceID, f.userID, op, postJson("source", body)),
      ).rejects.toThrow(error);
    }
  } finally {
    await controller.close();
    await f.dispose();
  }
}, 30_000);

async function mutationFixture(
  state: "paused" | "pausing" | "resuming" | "stopped" | "failed" | "new" = "paused",
) {
  const f = await substrateFixture();
  const sql = f.database.client;
  const source = createSubstrateSources(f.database, f.hub);
  const actorUID = uid();
  const saved = { content: "saved bytes", version: "saved-v1" };
  const calls: {
    operation: string;
    owner: string;
    epoch: string | null;
    input: Record<string, unknown>;
  }[] = [];
  source.available = async () => true;
  source.forward = async (_workspace, _attempt, operation, request, tx) => {
    const [lease] = await tx<
      { owner: string }[]
    >`SELECT source_owner AS owner FROM kabiro.development_workspace
      WHERE id=${f.workspaceID} AND source_owner IS NOT NULL`;
    if (!lease) throw new Error("Owned Source lease missing");
    const input = operation === "events" ? {} : ((await request.json()) as Record<string, unknown>);
    calls.push({
      operation,
      owner: lease.owner,
      epoch: request.headers.get("X-Kabiro-Writer-Epoch"),
      input,
    });
    if (operation === "write") {
      if (input["version"] !== saved.version) return new Response(null, { status: 409 });
      saved.content = Buffer.from(String(input["content"]), "base64").toString();
      saved.version = "saved-v2";
    }
    return Response.json({
      content: Buffer.from(saved.content).toString("base64"),
      version: saved.version,
    });
  };
  f.hub.sourceConnected = () => true;
  try {
    await sql.begin(async (tx) => {
      if (state === "new") {
        const seed = {
          version: 1,
          id: uid(),
          workspaceID: f.workspaceID,
          projectID: f.projectID,
          repositoryURL: "https://example.invalid/fixture.git",
          revision: "a".repeat(40),
          branch: f.branch,
        };
        await tx`UPDATE kabiro.development_workspace SET source_owner='service',source_service_base=${seed.id},source_seed=${JSON.stringify(seed)}::text::jsonb
          WHERE id=${f.workspaceID} AND source_owner IS NULL`;
        return;
      }
      const snapshotID = uid();
      const checkpoint = {
        actorUID,
        templateUID: f.config.templateUID,
        uuid: snapshotID,
        generation: 1,
        owner: "SNAPSHOT_OWNER_ACTOR",
        fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
        actorTemplateUid: f.config.templateUID,
        sandboxRuntime: f.config.runtime,
        durableSnapshot: {
          state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
          object: {
            snapshotUri: `s3://owned/atespaces/${f.atespace}/actors/${actorUID}/snapshots/${snapshotID}`,
          },
        },
      };
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,
          parent_connector_token_hash,create_intended_at,created_by,
          atespace,actor_name,binding_intent,actor_uid,create_attempted_at,checkpoint,observation)
        VALUES(${f.attemptID},${f.projectID},${f.workspaceID},1,${"a".repeat(40)},'create-intended',
          ${"b".repeat(64)},now(),${f.userID},
          ${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},'{}',${actorUID},now(),
          ${JSON.stringify(checkpoint)}::text::jsonb,
          ${JSON.stringify({ status: { state: "ACTOR_STATE_SUSPENDED", lastAssignedGeneration: 1 } })}::text::jsonb)`;
      await tx`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${f.attemptID}`;
      await f.admitActorSource(actorUID, tx);
      const id = uid();
      await tx`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=2,source_checkpoint_id=${id} WHERE id=${f.workspaceID}`;
      await tx`UPDATE kabiro.development_workspace SET source_generation=1,
        source_checkpoint=${JSON.stringify({ id, workspaceID: f.workspaceID, actorUID, generation: 1, writerEpoch: 2 })}::text::jsonb
        WHERE id=${f.workspaceID}`;
      await tx`UPDATE kabiro.development_workspace SET source_owner='service',source_writable=true,source_writer_epoch=3,
        source_service_base=source_checkpoint_id,source_checkpoint_id=NULL WHERE id=${f.workspaceID}`;
      await tx`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${f.attemptID}`;
      if (state === "stopped") {
        await tx`UPDATE kabiro.runtime_attempt SET stop_intended_at=now(),delete_intended_at=now(),deleted_at=now() WHERE id=${f.attemptID}`;
      }
    });
    return {
      ...f,
      sql,
      source,
      saved,
      calls,
      request(operation = "write", body?: BodyInit) {
        return new Request(`https://kabiro.test/${operation}`, {
          method: operation === "events" ? "GET" : "POST",
          ...(operation === "events"
            ? {}
            : {
                body:
                  body ??
                  JSON.stringify({
                    path: "app.ts",
                    destination: "renamed.ts",
                    version: "saved-v1",
                    content: Buffer.from("uploaded bytes").toString("base64"),
                  }),
              }),
        });
      },
      async resume() {
        await sql.begin(async (tx) => {
          const id = uid();
          await tx`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=4,source_checkpoint_id=${id} WHERE id=${f.workspaceID}`;
          await tx`UPDATE kabiro.development_workspace SET source_generation=2,
            source_checkpoint=${JSON.stringify({ id, workspaceID: f.workspaceID, actorUID, generation: 2, writerEpoch: 4 })}::text::jsonb
            WHERE id=${f.workspaceID}`;
          await tx`UPDATE kabiro.development_workspace SET source_owner='actor',source_writable=true,source_writer_epoch=5,source_checkpoint_id=NULL WHERE id=${f.workspaceID}`;
          await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
        });
      },
    };
  } catch (cause) {
    await source.close();
    await f.dispose();
    throw cause;
  }
}

async function withMutation<T>(
  state: Parameters<typeof mutationFixture>[0],
  options: SourceCtlOptions | ((f: MutationFixture, ctl: () => SourceCtl) => SourceCtlOptions),
  fn: (f: MutationFixture, controller: SourceCtl) => Promise<T>,
) {
  const f = await mutationFixture(state);
  let controller!: SourceCtl;
  controller = createWorkspaceSourceController(
    f.database,
    f.hub,
    f.source,
    typeof options === "function" ? options(f, () => controller) : options,
  );
  try {
    return await fn(f, controller);
  } finally {
    await controller.close();
    await f.dispose();
  }
}

async function seedDirtySharedDoc(f: MutationFixture, buffer: Buffer) {
  await f.sql`INSERT INTO kabiro.workspace_shared_document(workspace_id,path,y_state,disk_version,sync_state)
    VALUES(${f.workspaceID},'app.ts',${buffer},'saved-v1','dirty')`;
}

async function expectDirtySharedDocPreserved(f: MutationFixture, buffer: Buffer) {
  const [shared] = await f.sql<{ state: Buffer; syncState: string; version: string }[]>`
    SELECT y_state AS state,sync_state AS "syncState",disk_version AS version
    FROM kabiro.workspace_shared_document WHERE workspace_id=${f.workspaceID} AND path='app.ts'`;
  expect(shared).toEqual({ state: buffer, syncState: "dirty", version: "saved-v1" });
}

test.each(["read", "list"])(
  "paused retained Actor Source wakes for %s before Work or App readiness",
  async (operation) => {
    let wakes = 0;
    await withMutation(
      "paused",
      (f) => ({
        async wakeForAccess(workspaceID, userID, signal, write) {
          expect([workspaceID, userID, write]).toEqual([f.workspaceID, f.userID, false]);
          signal?.throwIfAborted();
          wakes++;
          await f.sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
        },
      }),
      async (f, controller) => {
        await f.resume();
        await f.sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${f.attemptID}`;
        const before = [
          ...(await f.sql`SELECT source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace WHERE id=${f.workspaceID}`),
        ];
        expect((await controller.get(f.workspaceID, f.userID)).state).toBe("paused");
        expect(
          (await controller.forward(f.workspaceID, f.userID, operation, f.request(operation)))
            .status,
        ).toBe(200);
        expect(wakes).toBe(1);
        expect([
          ...(await f.sql`SELECT source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace WHERE id=${f.workspaceID}`),
        ]).toEqual(before);
        expect(
          (await f.sql`SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`)[0]?.[
            "state"
          ],
        ).toBe("starting");
      },
    );
  },
  30_000,
);

test.each(["write", "mkdir", "delete", "rename"])(
  "paused native Source wakes before %s without holding Source or authority locks",
  async (operation) => {
    const order: string[] = [];
    await withMutation(
      "paused",
      (f, ctl) => ({
        async wakeForAccess(workspaceID, userID, signal) {
          expect([workspaceID, userID]).toEqual([f.workspaceID, f.userID]);
          expect(signal).toBeInstanceOf(AbortSignal);
          expect(signal?.aborted).toBe(false);
          order.push("wake");
          const read = await ctl().forward(workspaceID, userID, "read", f.request("read"));
          expect(read.status).toBe(200);
          expect(f.calls.map((c) => c.operation)).toEqual(["read"]);
          await f.resume();
          order.push("resumed");
        },
      }),
      async (f, controller) => {
        expect(
          (await controller.forward(f.workspaceID, f.userID, operation, f.request(operation)))
            .status,
        ).toBe(200);
        expect(order).toEqual(["wake", "resumed"]);
        expect(f.calls.map((c) => [c.operation, c.owner, c.epoch])).toEqual([
          ["read", "service", null],
          [operation, "actor", "5"],
        ]);
        expect(f.calls.at(-1)?.input["version"]).toBe("saved-v1");
        if (operation === "write") expect(f.saved.content).toBe("uploaded bytes");
      },
    );
  },
  30_000,
);

test.each(["pausing", "resuming"] as const)(
  "Source mutations reject %s without racing lifecycle or waking",
  async (state) => {
    let wakes = 0;
    await withMutation(
      state,
      {
        async wakeForAccess() {
          wakes++;
        },
      },
      async (f, controller) => {
        await expect(
          controller.forward(f.workspaceID, f.userID, "write", f.request()),
        ).rejects.toThrow("changing state");
        expect(wakes).toBe(0);
        expect(f.calls).toEqual([]);
        expect(f.saved.content).toBe("saved bytes");
      },
    );
  },
  30_000,
);

test("retained Source reads and metadata never wake compute or inference", async () => {
  let wakes = 0;
  await withMutation(
    "paused",
    {
      async wakeForAccess() {
        wakes++;
        throw new Error("Reads must not wake");
      },
    },
    async (f, controller) => {
      await controller.get(f.workspaceID, f.userID);
      for (const op of ["stat", "list", "read", "search", "events"]) {
        const res = await controller.forward(f.workspaceID, f.userID, op, f.request(op));
        expect(res.status).toBe(200);
        await res.text();
      }
      expect(wakes).toBe(0);
      expect(f.saved.content).toBe("saved bytes");
      expect(await f.sql`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
    },
  );
}, 30_000);

test.each(["new", "stopped", "failed"] as const)(
  "existing writable independent %s Source stays editable without starting compute",
  async (state) => {
    let wakes = 0;
    await withMutation(
      state,
      {
        async wakeForAccess() {
          wakes++;
          throw new Error("Never restart compute");
        },
      },
      async (f, controller) => {
        expect(
          (await controller.forward(f.workspaceID, f.userID, "write", f.request())).status,
        ).toBe(200);
        expect(wakes).toBe(0);
        expect(f.saved.content).toBe("uploaded bytes");
        expect(f.calls.map((c) => c.owner)).toEqual(["service"]);
        const attempts = await f.sql`SELECT state FROM kabiro.runtime_attempt`;
        expect(attempts).toHaveLength(state === "new" ? 0 : 1);
        if (state !== "new") expect(attempts[0]?.["state"]).toBe(state);
      },
    );
  },
  30_000,
);

test.each([
  ["missing-callback", "Resume this Workspace"],
  ["rejected", "Owned wake rejected"],
  ["still-paused", "Compute is not resumed"],
  ["no-owner-handoff", "Source resume is unconfirmed"],
  ["revoked", "Developer access required"],
  ["unauthorized", "Developer access required"],
] as const)(
  "unconfirmed Source wake (%s) preserves saved bytes and shared buffers",
  async (scenario, expectedError) => {
    const buffer = Buffer.from("retained unsaved shared buffer");
    let wakes = 0;
    await withMutation(
      "paused",
      (f) =>
        scenario === "missing-callback"
          ? undefined
          : {
              async wakeForAccess() {
                wakes++;
                if (scenario === "rejected") throw new Error("Owned wake rejected");
                if (scenario === "still-paused") return;
                if (scenario === "no-owner-handoff") {
                  await f.sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
                  return;
                }
                await f.resume();
                await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
              },
            },
      async (f, controller) => {
        await seedDirtySharedDoc(f, buffer);
        if (scenario === "unauthorized") {
          await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        }
        await expect(
          controller.forward(f.workspaceID, f.userID, "write", f.request(), true),
        ).rejects.toThrow(expectedError);
        expect(wakes).toBe(scenario === "missing-callback" || scenario === "unauthorized" ? 0 : 1);
        expect(f.calls).toEqual([]);
        expect(f.saved).toEqual({ content: "saved bytes", version: "saved-v1" });
        await expectDirtySharedDocPreserved(f, buffer);
      },
    );
  },
  30_000,
);

test("Source finishes an uploaded write body before waking and committing saved bytes", async () => {
  let wakes = 0;
  let upload: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pending: Promise<Response> | undefined;
  await withMutation(
    "paused",
    (f) => ({
      async wakeForAccess() {
        wakes++;
        await f.resume();
      },
    }),
    async (f, controller) => {
      try {
        const body = new ReadableStream<Uint8Array>({
          start(target) {
            upload = target;
          },
        });
        pending = controller.forward(f.workspaceID, f.userID, "write", f.request("write", body));
        await Bun.sleep(20);
        expect(wakes).toBe(0);
        expect(f.calls).toEqual([]);
        upload?.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              path: "app.ts",
              version: "saved-v1",
              content: Buffer.from("complete upload").toString("base64"),
            }),
          ),
        );
        upload?.close();
        expect((await pending).status).toBe(200);
        expect(wakes).toBe(1);
        expect(f.saved.content).toBe("complete upload");
      } finally {
        upload?.error(new Error("Owned upload cleanup"));
        await pending?.catch(() => {});
      }
    },
  );
}, 30_000);

test(
  "Source keeps the caller's saved-file version fence after wake",
  () =>
    withMutation(
      "paused",
      (f) => ({
        async wakeForAccess() {
          await f.resume();
          f.saved.content = "concurrent saved bytes";
          f.saved.version = "saved-during-resume";
        },
      }),
      async (f, controller) => {
        expect(
          (await controller.forward(f.workspaceID, f.userID, "write", f.request())).status,
        ).toBe(409);
        expect(f.calls[0]?.input["version"]).toBe("saved-v1");
        expect(f.saved.content).toBe("concurrent saved bytes");
      },
    ),
  30_000,
);

test.each(["request-abort", "controller-close", "wake-ignores-abort"] as const)(
  "cancelled Source wake (%s) cannot dispatch a save or discard shared buffers",
  async (scenario) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const requestAbort = new AbortController();
    const buffer = Buffer.from("unsaved buffer retained across cancelled wake");
    let outcome: Promise<string> | undefined;
    await withMutation(
      "paused",
      (f) => ({
        async wakeForAccess(_workspaceID, _userID, signal) {
          if (!signal) throw new Error("Source wake signal missing");
          entered.resolve(signal);
          if (scenario === "wake-ignores-abort") {
            await finish.promise;
            await f.resume();
            return;
          }
          await new Promise<void>((_resolve, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      }),
      async (f, controller) => {
        try {
          await seedDirtySharedDoc(f, buffer);
          outcome = controller
            .forward(
              f.workspaceID,
              f.userID,
              "write",
              new Request(f.request(), { signal: requestAbort.signal }),
              true,
            )
            .then(
              () => "unexpected mutation",
              (cause: Error) => cause.name,
            );
          const signal = await entered.promise;
          expect(signal.aborted).toBe(false);
          if (scenario === "controller-close") await controller.close();
          else requestAbort.abort();
          expect(signal.aborted).toBe(true);
          finish.resolve();
          expect(await outcome).toBe("AbortError");
          expect(f.calls).toEqual([]);
          expect(f.saved).toEqual({ content: "saved bytes", version: "saved-v1" });
          await expectDirtySharedDocPreserved(f, buffer);
        } finally {
          requestAbort.abort();
          finish.resolve();
          await outcome;
        }
      },
    );
  },
  30_000,
);

test("Source request cancelled during authorization cannot start its paused wake", async () => {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requestAbort = new AbortController();
  let wakes = 0;
  let holding: Promise<unknown> | undefined;
  let outcome: Promise<string> | undefined;
  await withMutation(
    "paused",
    (f) => ({
      async wakeForAccess() {
        wakes++;
        await f.resume();
      },
    }),
    async (f, controller) => {
      try {
        holding = f.sql.begin(async (tx) => {
          await tx`SELECT user_id FROM kabiro.project_membership
            WHERE project_id=${f.projectID} AND user_id=${f.userID} FOR UPDATE`;
          locked.resolve();
          await release.promise;
        });
        await locked.promise;
        outcome = controller
          .forward(
            f.workspaceID,
            f.userID,
            "write",
            new Request(f.request(), { signal: requestAbort.signal }),
          )
          .then(
            () => "unexpected mutation",
            (cause: Error) => cause.name,
          );
        await Bun.sleep(20);
        requestAbort.abort();
        release.resolve();
        await holding;
        expect(await outcome).toBe("AbortError");
        expect(wakes).toBe(0);
        expect(f.calls).toEqual([]);
        expect(f.saved).toEqual({ content: "saved bytes", version: "saved-v1" });
      } finally {
        requestAbort.abort();
        release.resolve();
        await holding;
        await outcome;
      }
    },
  );
}, 30_000);
