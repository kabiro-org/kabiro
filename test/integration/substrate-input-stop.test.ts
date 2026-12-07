import { expect, test } from "bun:test";
import type { DatabaseTransaction } from "#db/client";
import { runtimeConnectorTokens } from "#domain/runtime/identity";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import {
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../../apps/kabiro/src/installation/maintenance";
import { substrateTemplateSHA256 } from "../../apps/kabiro/src/runtime/substrate";
import { nativeInputStopIn } from "../../apps/kabiro/src/runtime/substrate-input-stop";
import {
  dispatchActorRPCIn,
  intendActorRPCIn,
} from "../../apps/kabiro/src/runtime/substrate-rpc-facts";
import { objectDigest, type PrivateObjects } from "../../apps/kabiro/src/storage/objects";
import { createWorkspaceLifecycle } from "../../apps/kabiro/src/workspace/lifecycle";
import type { SubstrateSourceHandoff } from "../../apps/kabiro/src/workspace/substrate-source";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { substrateFixture } from "../fixtures/substrate";

test.each([
  "settled",
  "lost-resume",
  "lost-suspend",
  "unknown-suspend",
  "unsettled",
  "foreign-result",
  "unsupported-bootstrap",
  "maintenance-retained",
  "maintenance-stop-after-fence",
  "maintenance-running",
  "maintenance-foreign-actor",
  "maintenance-local-rootfs",
  "maintenance-source-owner",
  "maintenance-incomplete-worker",
  "maintenance-unresolved-rpc",
  "maintenance-busy-lock",
  "maintenance-new-stop",
  "maintenance-no-observer",
  "maintenance-unsupported-bootstrap",
  "maintenance-active-knowledge",
] as const)(
  "offline input Stop retains metadata-only native intent, Source and exact outcomes: %s",
  async (scenario) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const modelID = "owned-stop-model",
      sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
    let actor: ReturnType<typeof f.actor> | undefined;
    let creates = 0,
      resumes = 0,
      suspends = 0,
      sourceExports = 0;
    let loseResume = scenario === "lost-resume";
    let loseSuspend = scenario === "lost-suspend" || scenario === "unknown-suspend";
    const stored = new Map<string, Uint8Array>();
    const objects: PrivateObjects = {
      async put(key, data) {
        stored.set(key, new Uint8Array(data));
      },
      async read(key) {
        const data = stored.get(key);
        if (!data) throw Error("Owned Source object missing");
        return data;
      },
      async remove(key) {
        stored.delete(key);
      },
      async open() {
        throw Error("No public Source object access");
      },
    };
    const restore = createSubstrateSources(f.database, f.hub, objects);
    const bootstrap = {
      sourceHandoff: true,
      ...(["unsupported-bootstrap", "maintenance-unsupported-bootstrap"].includes(scenario)
        ? {}
        : { inputStop: { version: 1, openCodeVersion: "2.0.27" } }),
    };
    Object.assign(f.template, {
      containers: [
        { env: [{ name: "KABIRO_SUBSTRATE_BOOTSTRAP", value: JSON.stringify(bootstrap) }] },
      ],
    });
    f.config.templateSHA256 = substrateTemplateSHA256(f.template);
    f.config.environment = { version: 0, secretKey: null };
    f.config.declaredApps = ["app"];
    f.config.egressHosts = [];
    const checkpoint = async (sql: typeof f.database.client) => {
      const [old] = await sql<{ epoch: number; generation: number; actorUID: string }[]>`
        SELECT writer_epoch::float8 AS epoch,generation::float8 AS generation,actor_uid::text AS "actorUID"
        FROM kabiro.substrate_source WHERE workspace_id=${f.workspaceID}`;
      if (!old) throw Error("Owned Source missing");
      const id = crypto.randomUUID(),
        epoch = old.epoch + 1,
        generation = old.generation + 1;
      await sql`UPDATE kabiro.substrate_source SET writable=false,writer_epoch=${epoch},checkpoint_id=${id} WHERE workspace_id=${f.workspaceID}`;
      const saved = {
        id,
        workspaceID: f.workspaceID,
        actorUID: old.actorUID,
        writerEpoch: epoch,
        generation,
        bundle: {
          version: 1,
          bytes: 4,
          sha256: objectDigest(new TextEncoder().encode("meta")),
          chunks: [objectDigest(new TextEncoder().encode("meta"))],
        },
      };
      stored.set(
        `workspace-source/v1/${f.workspaceID}/${id}/manifest.json`,
        new TextEncoder().encode(JSON.stringify(saved)),
      );
      stored.set(
        `workspace-source/v1/${f.workspaceID}/${id}/chunk-0`,
        new TextEncoder().encode("meta"),
      );
      const [frozen] = await sql`SELECT checkpoint_id::text AS id,writer_epoch::float8 AS epoch,
        generation::float8 AS generation,actor_uid::text AS uid,workspace_id::text AS workspace
        FROM kabiro.substrate_source WHERE workspace_id=${f.workspaceID}`;
      expect(frozen).toEqual({
        id: saved.id,
        epoch: saved.writerEpoch,
        generation: saved.generation - 1,
        uid: saved.actorUID,
        workspace: saved.workspaceID,
      });
      await sql`UPDATE kabiro.substrate_source SET generation=${generation},checkpoint=${JSON.stringify(saved)}::text::jsonb WHERE workspace_id=${f.workspaceID}`;
      sourceExports++;
    };
    // Controlled Source/native observations prove product coordination, not
    // Linux archive fidelity or a live Substrate Actor.
    const sources: SubstrateSourceHandoff = {
      async attach(workspaceID, uid, sql) {
        if (!(await restore.lease(workspaceID, sql))) await f.admitActorSource(uid);
        // The initial controller fixture starts after an already-granted import.
        expect(await restore.lease(workspaceID, sql)).toMatchObject({
          actorUID: uid,
          owner: "actor",
        });
      },
      async freezeActor(_workspace, _attempt, sql) {
        const [row] =
          await sql`SELECT writable,checkpoint_id,checkpoint->>'id' AS saved FROM kabiro.substrate_source
          WHERE workspace_id=${f.workspaceID}`;
        if (row?.["writable"]) await checkpoint(sql as typeof f.database.client);
        else expect(row?.["checkpoint_id"]).toBe(row?.["saved"]);
      },
      async makeIndependent(_workspace, sql) {
        await sql`UPDATE kabiro.substrate_source SET owner='service',writer_epoch=writer_epoch+1,writable=true,
          service_base=checkpoint_id,checkpoint_id=NULL WHERE workspace_id=${f.workspaceID} AND owner='actor'`;
      },
      async resume(_workspace, _attempt, sql, inputStop = false) {
        const [row] =
          await sql`SELECT owner FROM kabiro.substrate_source WHERE workspace_id=${f.workspaceID}`;
        if (row?.["owner"] === "service" && inputStop)
          await checkpoint(sql as typeof f.database.client);
      },
      async requireIndependent(_workspace, uid, sql) {
        const [row] =
          await sql`SELECT workspace_id FROM kabiro.substrate_source WHERE workspace_id=${f.workspaceID}
          AND actor_uid=${uid} AND owner='service' AND writable AND checkpoint IS NOT NULL AND service_base IS NOT NULL`;
        if (!row) throw Error("Owned independent Source missing");
      },
    };
    const rpc: SubstrateCall = async (method) => {
      if (method === "GetAtespace") return f.space;
      if (method === "GetActorTemplate") return f.template;
      if (method === "GetActorEgressPolicy")
        return {
          metadata: { ...f.space.metadata, atespace: f.atespace, name: "default" },
          rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
        };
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
        if (resumes > 1) {
          const operation = await nativeInputStopIn(f.database.client, f.attemptID);
          expect(operation?.resumed).toBe(true);
          expect(operation?.sourceCheckpointID).toBeTruthy();
          expect(operation?.assignment).toMatchObject({
            attemptID: f.attemptID,
            sessionID,
            modelID,
            mode: "interrupt",
          });
          if (!operation) throw Error("Owned Stop is not admitted");
          const headers = {
            authorization: `Bearer ${runtimeConnectorTokens("owned-native-secret", f.attemptID, 1).parent}`,
            "X-Kabiro-Runtime-Actor-UID": operation.actorUID,
            "X-Kabiro-Runtime-Generation": "1",
            "X-Kabiro-Source-Protocol": "2",
          };
          expect(await restore.lease(f.workspaceID)).toMatchObject({
            actorUID: operation.actorUID,
            owner: "service",
            writable: false,
            writerEpoch: Number(operation.sourceWriterEpoch) - 1,
            checkpointID: operation.sourceCheckpointID,
          });
          const restored = await restore.restoreEndpoint(
            new Request(`https://kabiro.test/internal/substrate-source/${f.attemptID}`, {
              headers,
            }),
            f.attemptID,
          );
          expect(restored.status).toBe(200);
          expect(await restored.json()).toMatchObject({
            version: 2,
            inputStop: operation.assignment,
            readOnly: true,
            writerEpoch: operation.sourceWriterEpoch,
            checkpoint: { id: operation.sourceCheckpointID },
          });
          expect((await restore.lease(f.workspaceID))?.owner).toBe("service");
          const committed = await restore.restoreEndpoint(
            new Request(`https://kabiro.test/internal/substrate-source/${f.attemptID}`, {
              method: "POST",
              headers: { ...headers, "content-type": "application/json" },
              body: JSON.stringify({
                checkpointID: operation.sourceCheckpointID,
                writerEpoch: operation.sourceWriterEpoch,
              }),
            }),
            f.attemptID,
          );
          expect(committed.status).toBe(200);
          expect(await restore.lease(f.workspaceID)).toMatchObject({
            actorUID: operation.actorUID,
            owner: "actor",
            writable: true,
            writerEpoch: operation.sourceWriterEpoch,
            checkpointID: null,
          });
        }
        actor.metadata.version = String(Number(actor.metadata.version) + 1);
        actor.status = {
          ...actor.status,
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        if (resumes > 1 && loseResume) {
          loseResume = false;
          throw Error("Owned lost Stop-only Resume reply");
        }
        return { actor: structuredClone(actor) };
      }
      if (method === "SuspendActor" && actor) {
        suspends++;
        if (suspends > 1 && loseSuspend && scenario === "unknown-suspend") {
          loseSuspend = false;
          throw Error("Owned unknown Stop-only Suspend reply");
        }
        const uuid = crypto.randomUUID();
        actor.metadata.version = String(Number(actor.metadata.version) + 1);
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: suspends,
          snapshots: [
            {
              uuid,
              generation: suspends,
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
        if (suspends > 1 && loseSuspend) {
          loseSuspend = false;
          throw Error("Owned lost Stop-only Suspend reply");
        }
        return { actor: structuredClone(actor) };
      }
      throw Error(`Uncommissioned native operation ${method}`);
    };
    try {
      await f.database
        .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=2 WHERE change_id=${f.changeID}`;
      const runtime = await f.controller(rpc, sources);
      const [provision] = await f.database
        .client`SELECT resources->'template'->'value' AS template FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
      expect(provision?.["template"]).toEqual({ metadata: f.template.metadata });
      const execution = f.execution(rpc, sources);
      await execution.start(f.userID);
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
      await f.database.client`UPDATE kabiro.change SET state='active' WHERE id=${f.changeID}`;
      await execution.suspend();
      expect(await restore.lease(f.workspaceID)).toMatchObject({
        owner: "actor",
        writable: true,
        checkpointID: null,
      });
      expect(sourceExports).toBe(0);
      // This separate Stop-only recovery protocol requires an already
      // independent Source. Seed that exceptional state explicitly; ordinary
      // Pause retains canonical Actor files and never exports them.
      await sources.freezeActor(f.workspaceID, f.attemptID, f.database.client);
      await sources.makeIndependent(f.workspaceID, f.database.client);
      await f.database
        .client`INSERT INTO kabiro.change_agent_session(change_id,runtime_attempt_id,opencode_session_id,
        state,native_session_confirmed_at,created_by)
        VALUES(${f.changeID},${f.attemptID},${sessionID},'committed',now(),${f.userID})`;
      const admitted = await createChangeAdmission(f.database, modelID).admit(
        f.changeID,
        f.userID,
        {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          text: "Owned queued work",
        },
      );
      await f.database
        .client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${f.attemptID}
        WHERE turn_id=${admitted.turn.id}`;
      await f.database
        .client`UPDATE kabiro.change_agent_session SET state='working',active_turn_id=${admitted.turn.id}
        WHERE change_id=${f.changeID}`;
      f.hub.connected = () => false;
      f.hub.sourceConnected = () => true;
      f.hub.parentOperation = async (_attempt, operation) => {
        expect(operation.action).toBe("input-stop-result");
        const saved = await nativeInputStopIn(f.database.client, f.attemptID);
        if (!saved) throw Error("Stop was not persisted");
        expect(await restore.lease(f.workspaceID)).toMatchObject({
          actorUID: saved.actorUID,
          owner: "actor",
          writable: true,
          writerEpoch: saved.sourceWriterEpoch,
          checkpoint: { id: saved.sourceCheckpointID },
        });
        return {
          data: JSON.stringify({
            ...saved.assignment,
            promptID: scenario === "foreign-result" ? "msg_foreign" : saved.assignment.promptID,
            confirmed: !["unsettled", "maintenance-incomplete-worker"].includes(scenario),
            engineExited: true,
            processTreeExited: true,
          }),
        };
      };
      const stop = createChangeAgentStop(f.database, f.hub, (target) =>
        runtime.settleRetainedInputStop(target, new AbortController().signal),
      );
      await stop.persist(f.changeID);
      const [publishedStop] = await f.database
        .client`SELECT stop_id FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
      if (
        scenario.startsWith("maintenance-") &&
        !["maintenance-retained", "maintenance-stop-after-fence"].includes(scenario)
      ) {
        if (!actor) throw Error("Original controlled Actor missing");
        if (scenario === "maintenance-running") {
          actor.metadata.version = String(BigInt(actor.metadata.version) + 1n);
          actor.status = {
            ...actor.status,
            state: "ACTOR_STATE_RUNNING",
            workerAssignment: { sandboxRuntime: f.config.runtime },
          };
        } else if (scenario === "maintenance-foreign-actor") {
          actor.metadata.uid = crypto.randomUUID();
        } else if (scenario === "maintenance-local-rootfs") {
          const snapshot = actor.status.snapshots?.[0] as
            | { durableSnapshot?: { state: string } }
            | undefined;
          if (!snapshot?.durableSnapshot) throw Error("Controlled ROOTFS missing");
          snapshot.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
        } else if (scenario === "maintenance-source-owner") {
          // Controlled already-committed import, intentionally not independent
          // Source. Ordinary resume now leaves service ownership unchanged.
          await checkpoint(f.database.client);
          await f.database.client`UPDATE kabiro.substrate_source
            SET owner='actor',writer_epoch=writer_epoch+1,writable=true,checkpoint_id=NULL
            WHERE workspace_id=${f.workspaceID}`;
        } else if (scenario === "maintenance-incomplete-worker") {
          expect(await stop.confirm(f.changeID)).toBe(false);
          expect(
            await f.database
              .client`SELECT id FROM kabiro.operation WHERE kind='runtime.input_stop' AND completed_at IS NULL`,
          ).toHaveLength(1);
        } else if (scenario === "maintenance-unresolved-rpc") {
          const [binding] = await f.database
            .client`SELECT checkpoint FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
          const operation = await intendActorRPCIn(
            f.database.client,
            f.attemptID,
            "resume",
            binding?.["checkpoint"],
            actor,
          );
          await dispatchActorRPCIn(f.database.client, f.attemptID, operation);
        } else if (scenario === "maintenance-active-knowledge") {
          const generationID = crypto.randomUUID();
          await f.database.client`
            INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,payload)
            VALUES(${generationID},'knowledge.generation','project',${f.projectID},${`knowledge.generation:${generationID}`},${`knowledge.generation:${f.projectID}`},'pending',${f.userID},
              ${JSON.stringify({ id: generationID, projectId: f.projectID, sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: f.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::jsonb)`;
        }
        const resumesBefore = resumes;
        const lock = scenario === "maintenance-busy-lock" ? f.database.coordination() : null;
        try {
          if (lock)
            await lock`SELECT pg_advisory_lock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
          const observation =
            scenario === "maintenance-no-observer"
              ? undefined
              : async (sql: DatabaseTransaction, target: { stopID: string }) => {
                  const retained = await execution.stoppedWorkRetainedIn(sql, target.stopID);
                  if (scenario === "maintenance-new-stop")
                    await sql`UPDATE kabiro.change_agent_session SET stop_id=${crypto.randomUUID()}
                      WHERE change_id=${f.changeID}`;
                  return retained;
                };
          await expect(beginInstallationMaintenance(f.database, observation)).rejects.toThrow();
        } finally {
          if (lock) {
            await lock`SELECT pg_advisory_unlock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
            await lock.end({ timeout: 1 });
          }
        }
        expect(await installationInMaintenance(f.database)).toBe(false);
        const [retained] = await f.database
          .client`SELECT stop_pending,stop_id FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
        expect(retained?.["stop_pending"]).toBe(true);
        expect(retained?.["stop_id"]).toBe(publishedStop?.["stop_id"]);
        expect(resumes).toBe(resumesBefore);
        return;
      }
      if (["maintenance-retained", "maintenance-stop-after-fence"].includes(scenario)) {
        await beginInstallationMaintenance(f.database, (sql, target) =>
          execution.stoppedWorkRetainedIn(sql, target.stopID),
        );
        expect(await installationInMaintenance(f.database)).toBe(true);
        const [retained] = await f.database
          .client`SELECT stop_pending,stop_id FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
        expect(retained?.["stop_pending"]).toBe(true);
        expect(retained?.["stop_id"]).toBe(publishedStop?.["stop_id"]);
        expect(resumes).toBe(1);
        expect(creates).toBe(1);
        expect(suspends).toBe(1);
        expect(
          await f.database.client`SELECT id FROM kabiro.operation WHERE kind='runtime.input_stop'`,
        ).toHaveLength(0);
        const newWork = async () => {
          const generationID = crypto.randomUUID();
          await f.database.client`
            INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,payload)
            VALUES(${generationID},'knowledge.generation','project',${f.projectID},${`knowledge.generation:${generationID}`},${`knowledge.generation:${f.projectID}`},'pending',${f.userID},
              ${JSON.stringify({ id: generationID, projectId: f.projectID, sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: f.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::jsonb)`;
        };
        await expect(newWork()).rejects.toThrow("maintenance");
        if (scenario === "maintenance-stop-after-fence") {
          // Stop recovery is existing cleanup, not new inference admission.
          // Releasing maintenance's lock can let the original controller
          // finish that exact Stop before the replacement process starts.
          expect(await stop.confirm(f.changeID)).toBe(true);
          expect(await installationInMaintenance(f.database)).toBe(true);
          const [settled] = await f.database
            .client`SELECT stop_pending FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
          expect(settled?.["stop_pending"]).toBe(false);
          expect(creates).toBe(1);
          expect(resumes).toBe(2);
          expect(suspends).toBe(2);
          await finishInstallationMaintenance(f.database);
          return;
        }
        await finishInstallationMaintenance(f.database);
      }
      expect(await stop.confirm(f.changeID, undefined, "observe")).toBe(false);
      expect(resumes).toBe(1);
      expect(
        await f.database.client`SELECT id FROM kabiro.operation WHERE kind='runtime.input_stop'`,
      ).toHaveLength(0);
      if (scenario === "lost-resume") {
        await expect(stop.confirm(f.changeID)).rejects.toThrow("Owned lost");
        expect(resumes).toBe(2);
        const operation = await nativeInputStopIn(f.database.client, f.attemptID);
        if (!operation) throw Error("Lost Resume did not retain its exact intent");
        expect(operation.result).toBeNull();
        const source = await restore.lease(f.workspaceID);
        const state = await f.database
          .client`SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
        await expect(
          createWorkspaceLifecycle(f.database, runtime).pause(f.userID, {
            workspaceID: f.workspaceID,
            requestID: crypto.randomUUID(),
          }),
        ).rejects.toThrow("Coding Stop");
        expect(suspends).toBe(1);
        expect(await restore.lease(f.workspaceID)).toEqual(source);
        expect(
          await f.database.client`SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`,
        ).toEqual(state);
        const target = {
          changeID: f.changeID,
          stopID: operation.stopID,
          attemptID: f.attemptID,
          sessionID,
          promptID: operation.assignment.promptID,
          mode: "observe" as const,
        };
        for (const changed of [
          { changeID: crypto.randomUUID() },
          { sessionID: "ses_foreign" },
          { promptID: "msg_foreign" },
        ])
          expect(
            await runtime.settleRetainedInputStop(
              { ...target, ...changed },
              new AbortController().signal,
            ),
          ).toBe(false);
        expect(suspends).toBe(1);
      }
      if (scenario === "lost-suspend" || scenario === "unknown-suspend")
        await expect(stop.confirm(f.changeID)).rejects.toThrow("Stop-only Suspend reply");
      if (scenario === "unknown-suspend") {
        await expect(stop.confirm(f.changeID)).rejects.toThrow("snapshot RPC was not repeated");
        expect(suspends).toBe(2);
        const [row] = await f.database.client`
          SELECT completed_at,payload->>'snapshotAttemptedAt' AS snapshot_attempted_at
          FROM kabiro.operation
          WHERE kind='runtime.input_stop' AND scope_type='runtime_attempt' AND scope_id=${f.attemptID}`;
        expect(row?.["completed_at"]).toBeNull();
        expect(row?.["snapshot_attempted_at"]).not.toBeNull();
        return;
      }
      const confirmed = await stop.confirm(f.changeID);
      const expected = ["settled", "lost-resume", "lost-suspend", "maintenance-retained"].includes(
        scenario,
      );
      expect(confirmed).toBe(expected);
      expect(creates).toBe(1);
      expect(resumes).toBe(scenario === "unsupported-bootstrap" ? 1 : 2);
      const [session] = await f.database
        .client`SELECT stop_pending FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
      expect(session?.["stop_pending"]).toBe(!expected);
      const [saved] = await f.database.client`
        SELECT completed_at,payload->'completedCheckpoint' AS completed_checkpoint,
          payload->>'completedSourceCheckpointId' AS completed_source_checkpoint_id,result,
          payload->'assignment' AS assignment,
          payload->>'resumeAttemptedAt' AS resume_attempted_at
        FROM kabiro.operation
        WHERE kind='runtime.input_stop' AND scope_type='runtime_attempt' AND scope_id=${f.attemptID}`;
      if (scenario === "unsupported-bootstrap") {
        expect(saved).toBeUndefined();
        expect(suspends).toBe(1);
        return;
      }
      expect(saved?.["resume_attempted_at"]).not.toBeNull();
      if (expected) {
        const [completion] = await f.database.client`
          SELECT attempt.checkpoint,source.checkpoint->>'id' AS source_id,
            operation.completed_at>=(operation.payload->>'resumeAttemptedAt')::timestamptz
              AND operation.completed_at<=clock_timestamp() AS database_clock
          FROM kabiro.operation operation
          JOIN kabiro.runtime_attempt attempt ON attempt.id::text=operation.scope_id
          JOIN kabiro.substrate_source source ON source.workspace_id=(operation.payload->>'workspaceId')::uuid
          WHERE operation.kind='runtime.input_stop' AND operation.scope_type='runtime_attempt'
            AND operation.scope_id=${f.attemptID}`;
        expect(saved?.["completed_at"]).not.toBeNull();
        expect(saved?.["completed_checkpoint"].generation).toBe(2);
        expect(saved?.["completed_checkpoint"]).toEqual(completion?.["checkpoint"]);
        expect(saved?.["completed_source_checkpoint_id"]).toBe(completion?.["source_id"]);
        expect(completion?.["database_clock"]).toBe(true);
        expect(suspends).toBe(2);
        expect(sourceExports).toBe(3);
      } else expect(saved?.["completed_at"]).toBeNull();
      if (scenario === "foreign-result") expect(suspends).toBe(1);
      if (scenario === "unsettled") {
        expect(suspends).toBe(2);
        expect(saved?.["result"].confirmed).toBe(false);
      }
    } finally {
      await restore.close();
      await f.dispose();
    }
  },
  60_000,
);
