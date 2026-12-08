import { expect, test } from "bun:test";
import { type NativeActor, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { claimAgentWriterIn } from "../../apps/kabiro/src/access/change-writer";
import { requireStoppedAgentInputsIn } from "../../apps/kabiro/src/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { createRuntimeController } from "../../apps/kabiro/src/runtime/controller";
import { substrateActorSelector } from "../../apps/kabiro/src/runtime/substrate";
import {
  actorRPCIn,
  dispatchActorRPCIn,
  intendActorRPCIn,
  observeActorRPCIn,
} from "../../apps/kabiro/src/runtime/substrate-rpc-facts";
import { createWorkspaceLifecycle } from "../../apps/kabiro/src/workspace/lifecycle";
import type { SubstrateSourceHandoff } from "../../apps/kabiro/src/workspace/substrate-source";
import { buildModelID } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/env-forge-client";
import { nativeInstallationFixture } from "../fixtures/native-installation";
import { pinnedOpenCode } from "../fixtures/pinned-opencode";
import { substrateFixture } from "../fixtures/substrate";

type Fixture = Awaited<ReturnType<typeof substrateFixture>>;

async function seedRunningActor(
  f: Fixture,
  actor: NativeActor,
  options: {
    generation?: number;
    admitSource?: boolean;
    session?: { id: string; confirmed?: boolean };
  } = {},
) {
  const actorUID = actor.metadata.uid;
  const bound = {
    ...f.config,
    actorSelector: f.config.workerSelector,
    sourceRestoreProtocol: 2,
    environment: { version: 0, secretKey: null },
    declaredApps: ["app"],
    egressHosts: f.config.egressHosts ?? [],
  };
  await f.database.client.begin(async (sql) => {
    await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,
      revision,state,parent_connector_token_hash,create_intended_at,created_by,
      atespace,actor_name,binding_intent,actor_uid,create_attempted_at,observation)
      VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},${options.generation ?? 1},${"a".repeat(40)},
        'create-intended',${"b".repeat(64)},now(),${f.userID},${f.atespace},${actor.metadata.name},
        ${JSON.stringify(bound)}::jsonb,${actorUID},${actor.metadata.createTime},${JSON.stringify(actor)}::jsonb)`;
    const resume = await intendActorRPCIn(sql, f.attemptID, "resume", null, actor);
    await dispatchActorRPCIn(sql, f.attemptID, resume);
    actor.metadata.version = "2";
    actor.status = {
      state: "ACTOR_STATE_RUNNING",
      lastAssignedGeneration: 0,
      workerAssignment: { sandboxRuntime: f.config.runtime },
    };
    await sql`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(actor)}::jsonb WHERE id=${f.attemptID}`;
    await observeActorRPCIn(sql, f.attemptID, resume, actor);
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    if (options.admitSource) await f.admitActorSource(actorUID, sql);
    if (options.session) {
      await sql`UPDATE kabiro.change SET
        session_runtime_attempt_id=${f.attemptID},opencode_session_id=${options.session.id},session_state='working',session_native_session_confirmed_at=${options.session.confirmed ? sql`now()` : null},session_created_by=${f.userID},session_created_at=now(),session_updated_at=now()
        WHERE id=${f.changeID}`;
    }
  });
  return actorUID;
}

test("native teardown refuses unresolved Coding, including a pending Stop with no identifiable input", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const actorUID = crypto.randomUUID();
  let nativeCalls = 0;
  try {
    await sql`INSERT INTO kabiro.substrate_provision(owner_id,kind,generation,intent)
      VALUES(${f.workspaceID},'workspace',1,${JSON.stringify({ configuration: { connection: f.config.connection } })}::jsonb)`;
    await sql.begin(async (tx) => {
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent,actor_uid,create_attempted_at)
        VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${"b".repeat(64)},now(),${f.userID},${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},
          ${JSON.stringify({ ...f.config, actorSelector: substrateActorSelector("owned-native-secret", f.attemptID) })}::jsonb,${actorUID},now())`;
      await tx`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
      await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id='ses_owned_unresolved',session_state='working',session_created_by=${f.userID},session_created_at=now(),session_updated_at=now() WHERE id=${f.changeID}`;
    });
    const call = async () => {
      nativeCalls++;
      throw new Error("Unsettled input must not call Substrate");
    };
    await expect(f.execution(call).stop()).rejects.toThrow("queued work");
    const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
      configuration: {
        ...nativeInstallationFixture(),
        database: f.config.database,
        connection: f.config.connection,
      },
      call,
      forge: envForgejoClient(),
    });
    await expect(runtime.stop(f.attemptID)).rejects.toThrow("queued work");
    const [session] =
      await sql`SELECT session_state AS state,session_stop_pending AS stop_pending,session_stop_turn_id AS stop_turn_id FROM kabiro.change WHERE id=${f.changeID}`;
    expect(session).toMatchObject({ state: "stopped", stop_pending: true, stop_turn_id: null });
    for (const state of ["paused", "stopped"]) {
      await sql`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${f.attemptID}`;
      await expect(requireStoppedAgentInputsIn(sql, f.attemptID)).rejects.toThrow("queued work");
    }
    expect(nativeCalls).toBe(0);
    const [binding] =
      await sql`SELECT actor_uid,delete_intended_at,deleted_at FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    expect(binding).toEqual({ actor_uid: actorUID, delete_intended_at: null, deleted_at: null });
  } finally {
    await f.dispose();
  }
}, 60_000);

test.each(["idle", "working", "uncertain-turn"] as const)(
  "controller Pause retains Actor Source without teardown or implicit Coding cancellation: %s",
  async (coding) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const sql = f.database.client;
    const calls: string[] = [];
    let actor: NativeActor | undefined;
    const sourceHandoff = async () => {
      throw new Error("Ordinary Pause must not hand off Source");
    };
    try {
      const runtime = await f.controller(
        async (method, request) => {
          calls.push(method);
          if (method === "GetAtespace") return f.space;
          if (method === "GetActorTemplate") return f.template;
          if (!actor) throw new Error("Owned retained Actor is unavailable");
          if (method === "GetActor") return structuredClone(actor);
          if (method === "SuspendActor") {
            expect(request).toMatchObject({ options: { mode: "DURABILITY_MODE_SYNCHRONOUS" } });
            const uuid = crypto.randomUUID();
            actor.metadata.version = "3";
            actor.status = {
              state: "ACTOR_STATE_SUSPENDED",
              lastAssignedGeneration: 1,
              snapshots: [
                {
                  uuid,
                  generation: 1,
                  owner: "SNAPSHOT_OWNER_ACTOR",
                  fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
                  actorTemplateUid: f.config.templateUID,
                  sandboxRuntime: f.config.runtime,
                  durableSnapshot: {
                    state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                    object: {
                      snapshotUri: `s3://owned/prefix/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${uuid}`,
                    },
                  },
                },
              ],
            };
            return { actor: structuredClone(actor) };
          }
          throw new Error(`Ordinary Pause cannot dispatch ${method}`);
        },
        {
          async attach() {},
          freezeActor: sourceHandoff,
          makeIndependent: sourceHandoff,
          resume: sourceHandoff,
          requireIndependent: sourceHandoff,
        },
      );
      actor = f.actor();
      const originalUID = await seedRunningActor(f, actor, {
        admitSource: true,
        ...(coding === "working" ? { session: { id: "ses_owned_pause_guard" } } : {}),
      });
      let uncertainTurnID: string | undefined;
      if (coding === "uncertain-turn") {
        const [approval] = await sql<{ revision: string }[]>`
          SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND requirement_approval_id IS NOT NULL`;
        if (!approval) throw new Error("Owned requirement approval missing");
        const { turn } = await createAgentTurnStore(f.database).admit(
          {
            kind: "change-start",
            commandId: crypto.randomUUID(),
            projectId: f.projectID,
            ticketId: f.ticketID,
            changeId: f.changeID,
            conversationId: null,
            createdBy: f.userID,
          },
          { mode: "build", modelId: "owned-pause-guard", requirementRevisionId: approval.revision },
        );
        uncertainTurnID = turn.id;
        await sql`UPDATE kabiro.agent_turn SET state='dispatching',owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE id=${turn.id}`;
        await sql`UPDATE kabiro.agent_turn SET state='uncertain',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn.id}`;
      }
      const source =
        await sql`SELECT source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
      const writer =
        await sql`SELECT writer_state,writer_epoch,writer_user_id,writer_turn_id,writer_fence_attempt_id,writer_fence_required,writer_requested_by,writer_request_id,writer_handoff_kind,writer_updated_at FROM kabiro.change WHERE id=${f.changeID}`;
      const lifecycle = createWorkspaceLifecycle(f.database, runtime);
      const command = { workspaceID: f.workspaceID, requestID: crypto.randomUUID() };
      if (coding !== "idle") {
        await expect(lifecycle.pause(f.userID, command)).rejects.toThrow(
          "Stop Coding before pausing",
        );
        if (coding === "working") {
          const [session] =
            await sql`SELECT session_state AS state,session_stop_pending AS stop_pending,session_stop_id AS stop_id FROM kabiro.change WHERE id=${f.changeID}`;
          expect(session).toEqual({ state: "working", stop_pending: false, stop_id: null });
        } else {
          const [turn] =
            await sql`SELECT state FROM kabiro.agent_turn WHERE id=${uncertainTurnID ?? ""}`;
          expect(turn?.["state"]).toBe("uncertain");
        }
        expect(calls).not.toContain("SuspendActor");
      } else {
        expect(await lifecycle.pause(f.userID, command)).toMatchObject({
          state: "paused",
          native: { actorUID: originalUID, state: "ACTOR_STATE_SUSPENDED" },
        });
        expect(await lifecycle.pause(f.userID, command)).toMatchObject({ state: "paused" });
        expect((await runtime.pause(f.attemptID))?.state).toBe("paused");
        expect(calls.filter((m) => m === "SuspendActor")).toHaveLength(1);
      }
      expect(calls).not.toContain("DeleteActor");
      expect(calls).not.toContain("ResumeActor");
      expect(actor.metadata.uid).toBe(originalUID);
      expect(
        await sql`SELECT writer_state,writer_epoch,writer_user_id,writer_turn_id,writer_fence_attempt_id,writer_fence_required,writer_requested_by,writer_request_id,writer_handoff_kind,writer_updated_at FROM kabiro.change WHERE id=${f.changeID}`,
      ).toEqual(writer);
      expect(
        await sql`SELECT source_actor_uid,source_owner,source_writer_epoch,source_writable,source_generation,source_checkpoint_id,source_checkpoint,source_service_base,source_seed,source_seed_confirmed_at FROM kabiro.development_workspace WHERE id=${f.workspaceID}`,
      ).toEqual(source);
      const [retained] =
        await sql`SELECT stop_intended_at,delete_intended_at,deleted_at FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
      expect(retained).toEqual({
        stop_intended_at: null,
        delete_intended_at: null,
        deleted_at: null,
      });
    } finally {
      await f.dispose();
    }
  },
  60_000,
);

test.each([false, true])(
  "Compute teardown requires the real native input tree before Source export/Delete: unknown root input=%s",
  async (unknownRootInput) => {
    const proc = await pinnedOpenCode();
    const f = await substrateFixture("a".repeat(40), "ticket").catch(async (cause) => {
      await proc.dispose();
      throw cause;
    });
    const sql = f.database.client;
    try {
      f.config.deployment = "fresh-workspaces";
      const sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const childID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const childInput = `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const effects: string[] = [];
      let actor: NativeActor | null = null;
      let independent = false;
      const settled = async () => {
        const [session] =
          await sql`SELECT session_state AS state,session_stop_pending AS stop_pending FROM kabiro.change WHERE id=${f.changeID}`;
        expect(session).toEqual({ state: "stopped", stop_pending: false });
        expect(await proc.client.session.inbox.list({ sessionID: childID })).toEqual([]);
        expect((await proc.control()).providerRequests).toBe(0);
      };
      const sources: SubstrateSourceHandoff = {
        async attach() {},
        async freezeActor() {
          await settled();
          effects.push("source-drain");
        },
        async makeIndependent() {
          independent = true;
          effects.push("source-independent");
        },
        async resume() {
          throw new Error("Stop cannot wake another runtime");
        },
        async requireIndependent() {
          expect(independent).toBe(true);
        },
      };
      const runtime = await f.controller(async (method, request) => {
        effects.push(method);
        if (method === "GetAtespace") return f.space;
        if (method === "GetActorTemplate") return f.template;
        if (method === "GetActor") {
          if (!actor) throw new SubstrateRPCError("NotFound", "Owned Actor absent");
          return structuredClone(actor);
        }
        if (method === "DeleteActor" && actor) {
          await settled();
          expect(independent).toBe(true);
          expect(request).toMatchObject({ options: { uid: actor.metadata.uid, version: "2" } });
          actor = null;
          return {};
        }
        throw new Error(`Unexpected lifecycle effect: ${method}`);
      }, sources);
      actor = f.actor();
      const actorUID = await seedRunningActor(f, actor, {
        generation: f.config.generation,
        session: { id: sessionID, confirmed: true },
      });
      expect(await actorRPCIn(sql, f.attemptID, "resume", "initial")).toEqual({
        action: "resume",
        originKey: "initial",
        originCheckpoint: null,
        actorUID,
        nativeVersion: "1",
        attempted: true,
        outcome: { actorUID, version: "2", state: "ACTOR_STATE_RUNNING" },
      });
      for (const [id, parentID] of [
        [sessionID, undefined],
        [childID, sessionID],
      ] as const) {
        await proc.client.session.create({
          id,
          title: "Owned Compute Stop",
          ...(parentID ? { parentID } : {}),
          location: { directory: "/workspace/project" },
          model: { providerID: "kabiro", id: buildModelID },
        });
        await proc.client.session.switchAgent({ sessionID: id, agent: "build" });
      }
      const queuePrompt = (sid: string, id: string, text: string) =>
        proc.client.session.prompt({ sessionID: sid, id, text, delivery: "queue", resume: false });
      let failedTurnID: string | undefined;
      if (!unknownRootInput) {
        const [approval] = await sql<{ revision: string }[]>`
          SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND requirement_approval_id IS NOT NULL`;
        if (!approval) throw new Error("Owned approval missing");
        const turns = createAgentTurnStore(f.database);
        const { turn } = await turns.admit(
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
            modelId: buildModelID,
            skillRevisionIds: [],
            requiredSkillRevisionIds: [],
            conversationVersion: null,
            requirementRevisionId: approval.revision,
          },
          (tx, record) => claimAgentWriterIn(tx, f.changeID, record.id, f.userID),
        );
        failedTurnID = turn.id;
        const promptID = `msg_owned_failed_${turn.id.replaceAll("-", "")}`;
        const claimed = await turns.claimPending(turn.id);
        if (!claimed?.ownerToken) throw new Error("Owned failed turn lease missing");
        await turns.beginDispatch(turn.id, claimed.ownerToken);
        expect(
          await turns.settle(turn.id, claimed.ownerToken, "failed", "Owned prior failure"),
        ).toBe(true);
        await sql.begin(async (tx) => {
          await tx`UPDATE kabiro.agent_turn
            SET coding_session_id=${sessionID},coding_prompt_id=${promptID},coding_prompt_text='Owned failed queued input',coding_bootstrap=false,coding_session_title='Owned Compute Stop',coding_runtime_attempt_id=${f.attemptID},coding_intent_created_at=COALESCE(coding_intent_created_at,now())
            WHERE id=${turn.id} AND change_id=${f.changeID}`;
          await tx`UPDATE kabiro.change SET session_state='failed',session_active_turn_id=${turn.id} WHERE id=${f.changeID}`;
        });
        await queuePrompt(sessionID, promptID, "Cancel the exact input of the already failed turn");
      }
      await queuePrompt(childID, childInput, "Never execute this queued child");
      const unknownInput = `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      if (unknownRootInput)
        await queuePrompt(
          sessionID,
          unknownInput,
          "An unassigned root input must not be discarded",
        );
      f.hub.connected = () => true;
      f.hub.request = async (_attempt, channel, request, path, beforeSend) => {
        expect(channel).toBe("agent");
        let sent = !beforeSend;
        await beforeSend?.(() => {
          sent = true;
        });
        if (!sent) throw new Error("Native Stop frame was not authorized");
        return proc.transport(request, path);
      };
      if (unknownRootInput) {
        await expect(runtime.stop(f.attemptID)).rejects.toThrow("queued work");
        expect(effects).toEqual([]);
        expect((await proc.client.session.inbox.list({ sessionID })).map((i) => i.id)).toEqual([
          unknownInput,
        ]);
        const [saved] =
          await sql`SELECT state,stop_intended_at FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
        expect(saved).toEqual({ state: "ready", stop_intended_at: null });
        expect((await proc.control()).providerRequests).toBe(0);
        return;
      }
      expect((await runtime.stop(f.attemptID))?.state).toBe("stopped");
      expect(effects.indexOf("source-drain")).toBeLessThan(effects.indexOf("DeleteActor"));
      expect(effects.indexOf("source-independent")).toBeLessThan(effects.indexOf("DeleteActor"));
      for (const forbidden of ["SuspendActor", "CreateActor", "ResumeActor"])
        expect(effects).not.toContain(forbidden);
      expect((await proc.control()).providerRequests).toBe(0);
      if (failedTurnID) {
        const [turn] =
          await sql`SELECT state,outcome_summary FROM kabiro.agent_turn WHERE id=${failedTurnID}`;
        expect(turn).toEqual({ state: "failed", outcome_summary: "Owned prior failure" });
        const [session] =
          await sql`SELECT session_stop_turn_id AS stop_turn_id FROM kabiro.change WHERE id=${f.changeID}`;
        expect(session?.["stop_turn_id"]).toBe(failedTurnID);
      }
    } finally {
      await f.dispose();
      await proc.dispose();
    }
  },
  60_000,
);
