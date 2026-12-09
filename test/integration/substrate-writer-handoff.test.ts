import { expect, test } from "bun:test";
import { type NativeActor, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { claimAgentWriterIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  dispatchActorRPCIn,
  intendActorRPCIn,
  observeActorRPCIn,
} from "../../apps/kabiro/src/coding/runtime/substrate-exec-actor";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

test.each(["complete", "stop-during-cleanup", "committed-stopped"] as const)(
  "native writer handoff preserves the new Coding retry and explicit Stop semantics: %s",
  async (action) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const db = f.database.client;
    let actor: NativeActor | null = null;
    const effects: string[] = [];
    try {
      f.config.deployment = "fresh-workspaces";
      const runtime = await f.controller(async (method) => {
        if (method === "GetAtespace") return f.space;
        if (method === "GetActorTemplate") return f.template;
        if (method === "GetActor") {
          if (!actor) throw new SubstrateRPCError("NotFound", "Owned Actor absent");
          return structuredClone(actor);
        }
        if (method === "DeleteActor") {
          effects.push(method);
          actor = null;
          return {};
        }
        throw Error(`Unexpected handoff lifecycle operation: ${method}`);
      });
      const initial = f.actor();
      actor = initial;
      await db.begin(async (sql) => {
        await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,
          revision,state,created_by,atespace,actor_uid,observation,meta)
          VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},
            'create-intended',${f.userID},${f.atespace},${initial.metadata.uid},${JSON.stringify(initial)}::jsonb,
            jsonb_build_object(
              'parentConnectorTokenHash',${"b".repeat(64)}::text,
              'createIntendedAt',now()::text,
              'actorName',${initial.metadata.name}::text,
              'bindingIntent',${JSON.stringify({
                ...f.config,
                actorSelector: f.config.workerSelector,
                egressHosts: f.config.egressHosts ?? [],
                environment: { version: 0, secretKey: null },
                declaredApps: ["app"],
              })}::jsonb,
              'createAttemptedAt',${initial.metadata.createTime}::text
            ))`;
        const resume = await intendActorRPCIn(sql, f.attemptID, "resume", null, initial);
        await dispatchActorRPCIn(sql, f.attemptID, resume);
        initial.metadata.version = "3";
        initial.status = {
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        await sql`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(initial)}::jsonb WHERE id=${f.attemptID}`;
        await observeActorRPCIn(sql, f.attemptID, resume, initial);
        const pause = await intendActorRPCIn(sql, f.attemptID, "suspend", null, initial);
        await dispatchActorRPCIn(sql, f.attemptID, pause);
        const uuid = uid();
        const checkpoint = {
          uuid,
          actorUID: initial.metadata.uid,
          generation: 1,
          owner: "SNAPSHOT_OWNER_ACTOR",
          fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
          actorTemplateUid: f.config.templateUID,
          sandboxRuntime: f.config.runtime,
          durableSnapshot: {
            state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
            object: {
              snapshotUri: `s3://owned/prefix/atespaces/${f.atespace}/actors/${initial.metadata.uid}/snapshots/${uuid}`,
            },
          },
        };
        initial.metadata.version = "5";
        initial.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: 1,
          snapshots: [checkpoint],
        };
        await sql`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(initial)}::jsonb,meta=meta || jsonb_build_object('checkpoint',${JSON.stringify(checkpoint)}::jsonb) WHERE id=${f.attemptID}`;
        await observeActorRPCIn(sql, f.attemptID, pause, initial, checkpoint);
        await sql`UPDATE kabiro.runtime_attempt SET state='paused',ready_at=now() WHERE id=${f.attemptID}`;
        await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
      });
      const turns = createAgentTurnStore(f.database);
      const [approval] = await db<{ revision: string }[]>`
        SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND requirement_approval_id IS NOT NULL`;
      if (!approval) throw Error("Owned approval missing");
      const sessionID = `ses_owned_${f.changeID.replaceAll("-", "")}`;
      const admit = async (assigned: boolean) => {
        const { turn } = await turns.admit(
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
            modelId: "owned-handoff",
            skillRevisionIds: [],
            requiredSkillRevisionIds: [],
            conversationVersion: null,
            requirementRevisionId: approval.revision,
          },
          (sql, record) => claimAgentWriterIn(sql, f.changeID, record.id, f.userID),
        );
        await db`UPDATE kabiro.agent_turn
          SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${assigned ? f.attemptID : null},
            meta=meta || jsonb_build_object('codingPromptText','Owned bootstrap','codingBootstrap',true,'codingSessionTitle','Owned handoff','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
          WHERE id=${turn.id} AND change_id=${f.changeID}`;
        return turn;
      };
      const previous = await admit(true);
      const claimed = await turns.claimPending(previous.id);
      if (!claimed?.ownerToken) throw Error("Owned previous lease missing");
      const writers = createChangeWriterController({
        database: f.database,
        runtime,
        agentUsername: "owned-control",
        stopAgent: async () => {
          throw Error("Retry fencing is not a user Stop");
        },
        protect: async () => {},
      });
      if (action === "committed-stopped") {
        expect(await writers.prepareAgent(f.changeID, previous.id)).toBe(true);
        await turns.beginDispatch(previous.id, claimed.ownerToken);
        await turns.settle(previous.id, claimed.ownerToken, "completed", "Owned input completed");
      } else {
        expect(
          await turns.failPending(previous.id, claimed.ownerToken, "Owned startup failure"),
        ).toBe(true);
      }
      await db`UPDATE kabiro.change SET session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state=${action === "committed-stopped" ? "committed" : "failed"},session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${previous.id},meta=meta || jsonb_build_object('sessionCreatedAt', now()::text) WHERE id=${f.changeID}`;
      if (action === "committed-stopped") {
        await db`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
        expect((await runtime.stop(f.attemptID))?.state).toBe("stopped");
        await db`UPDATE kabiro.change SET writer_state='human',writer_user_id=${f.userID},meta=meta || jsonb_build_object('writerTurnId', NULL::text),writer_epoch=writer_epoch+1 WHERE id=${f.changeID}`;
      }
      const retry = await admit(false);
      let pending = await turns.claimPending(retry.id);
      if (!pending?.ownerToken) throw Error("Owned retry lease missing");
      const [writer] = await db<
        { epoch: string }[]
      >`SELECT writer_epoch::text AS epoch FROM kabiro.change WHERE id=${f.changeID}`;
      if (!writer) throw Error("Owned pending writer missing");
      const readSession = () =>
        db`SELECT session_state AS state,session_stop_pending AS stop_pending,meta->>'sessionStopId' AS stop_id,session_active_turn_id AS active_turn_id,opencode_session_id,meta->>'sessionNativeSessionConfirmedAt' AS native_session_confirmed_at FROM kabiro.change WHERE id=${f.changeID}`;
      if (action === "committed-stopped") {
        const before = await readSession();
        const priorEffects = [...effects];
        expect(await writers.prepareAgent(f.changeID, retry.id)).toBe(true);
        expect((await turns.get(retry.id))?.state).toBe("pending");
        expect(await turns.validateExecution(retry.id, pending.ownerToken)).toBe(true);
        expect(await readSession()).toEqual(before);
        expect((await runtime.get(f.attemptID))?.state).toBe("stopped");
        expect(effects).toEqual(priorEffects);
        expect(effects.filter((e) => e === "DeleteActor")).toHaveLength(1);
        return;
      }
      for (const invalid of [
        { turnID: uid(), epoch: writer.epoch },
        { turnID: retry.id, epoch: String(BigInt(writer.epoch) - 1n) },
      ]) {
        await expect(runtime.stop(f.attemptID, invalid)).rejects.toThrow();
        expect((await turns.get(retry.id))?.state).toBe("pending");
        expect(effects).toEqual([]);
      }
      await turns.releasePending(retry.id, pending.ownerToken);
      await expect(
        runtime.stop(f.attemptID, { turnID: retry.id, epoch: writer.epoch }),
      ).rejects.toThrow();
      expect(effects).toEqual([]);
      pending = await turns.claimPending(retry.id);
      if (!pending?.ownerToken) throw Error("Owned retry lease was not reacquired");
      if (action === "stop-during-cleanup") {
        const stop = createChangeAgentStop(f.database, f.hub);
        await stop.persist(f.changeID, { turnID: retry.id, epoch: writer.epoch });
        expect((await turns.get(retry.id))?.state).toBe("pending");
        const readStop = () =>
          db<{ id: string; turnID: string; pending: boolean }[]>`
            SELECT meta->>'sessionStopId' AS id,meta->>'sessionStopTurnId' AS "turnID",session_stop_pending AS pending FROM kabiro.change WHERE id=${f.changeID}`;
        const [before] = await readStop();
        expect(before).toMatchObject({ turnID: previous.id, pending: true });
        expect(await turns.renew(retry.id, pending.ownerToken)).toBe(true);
        expect(await turns.validateExecution(retry.id, pending.ownerToken)).toBe(false);
        const agent = createAgentController(f.database, f.hub, runtime);
        try {
          expect(await agent.get(f.changeID, retry.id, false)).toMatchObject({
            state: "starting",
            stopPending: false,
            stopId: null,
            turn: { id: retry.id, state: "pending" },
          });
        } finally {
          await agent.shutdown();
        }
        await stop.persist(f.changeID);
        expect((await turns.get(retry.id))?.state).toBe("stopped");
        expect(await turns.renew(retry.id, pending.ownerToken)).toBe(false);
        expect((await readStop())[0]).toEqual(before);
        expect((await turns.get(previous.id))?.state).toBe("failed");
        expect(effects).toEqual([]);
        return;
      }
      expect(await writers.prepareAgent(f.changeID, retry.id)).toBe(true);
      expect((await turns.get(retry.id))?.state).toBe("pending");
      expect(await turns.validateExecution(retry.id, pending.ownerToken)).toBe(true);
      expect((await turns.get(previous.id))?.state).toBe("failed");
      const [session] = await db<
        { turnID: string }[]
      >`SELECT meta->>'sessionStopTurnId' AS "turnID" FROM kabiro.change WHERE id=${f.changeID}`;
      expect(session?.turnID).toBe(previous.id);
      expect(effects.filter((e) => e === "DeleteActor")).toHaveLength(1);
      expect(actor).toBeNull();
      const [retired] =
        await db`SELECT state,stop_intended_at,deleted_at FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
      expect(retired?.["state"]).toBe("stopped");
      expect(retired?.["stop_intended_at"]).not.toBeNull();
      expect(retired?.["deleted_at"]).not.toBeNull();
      await runtime.stop(f.attemptID);
      expect((await turns.get(retry.id))?.state).toBe("stopped");
      expect(effects.filter((e) => e === "DeleteActor")).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  60_000,
);
