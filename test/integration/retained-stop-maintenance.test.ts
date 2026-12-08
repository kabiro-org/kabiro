import { expect, test } from "bun:test";
import { hashConnectorToken, runtimeConnectorTokens } from "#domain/runtime/identity";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import {
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../../apps/kabiro/src/installation/maintenance";
import { admitInitialSourceSeedIn } from "../../apps/kabiro/src/runtime/api";
import { RuntimeHub } from "../../apps/kabiro/src/runtime/hub";
import {
  dispatchActorRPCIn,
  intendActorRPCIn,
} from "../../apps/kabiro/src/runtime/substrate-rpc-facts";
import {
  createSubstrateWorkspaces,
  type SubstrateWorkspaceConfiguration,
} from "../../apps/kabiro/src/runtime/substrate-workspaces";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

test.each([
  "running",
  "memory",
  "rootfs",
  "foreign-actor",
  "foreign-template",
  "missing-actor",
  "unadmitted",
  "pending-snapshot",
  "native-transition",
  "pending-rpc",
  "running-pending-rpc",
  "busy-workspace",
  "new-stop",
  "frozen-source",
  "active-knowledge",
] as const)(
  "maintenance retains an unconfirmed Stop without executing it: %s",
  async (scenario) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const db = f.database.client;
    const sources = createSubstrateSources(f.database, f.hub);
    const actor = f.actor();
    const calls: string[] = [];
    const readNative: SubstrateCall = async (method) => {
      calls.push(method);
      if (method === "GetAtespace") return f.space;
      if (method === "GetActorTemplate") {
        return scenario === "foreign-template"
          ? { ...f.template, metadata: { ...f.template.metadata, uid: uid() } }
          : f.template;
      }
      if (method === "GetActor") {
        if (scenario === "missing-actor")
          throw new SubstrateRPCError("NotFound", "Original Actor missing");
        return scenario === "foreign-actor"
          ? { ...actor, metadata: { ...actor.metadata, uid: uid() } }
          : structuredClone(actor);
      }
      throw new SubstrateRPCError("PermissionDenied", `Maintenance cannot dispatch ${method}`);
    };
    let lock: ReturnType<typeof f.database.coordination> | undefined;
    try {
      Object.assign(f.config, {
        deployment: "fresh-workspaces",
        environment: { version: 0, secretKey: null },
        declaredApps: ["app"],
        egressHosts: [],
      });
      await f.controller(readNative, sources);
      actor.workerSelector = { matchLabels: f.config.workerSelector ?? {} };
      actor.metadata.version = "3";
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      const paused = ["memory", "rootfs", "pending-rpc", "pending-snapshot"].includes(scenario);
      const snapID = uid();
      const snapshot = {
        uuid: snapID,
        actorUID: actor.metadata.uid,
        generation: 1,
        owner: "SNAPSHOT_OWNER_ACTOR",
        fidelity: scenario === "memory" ? "SNAPSHOT_FIDELITY_MEMORY" : "SNAPSHOT_FIDELITY_ROOTFS",
        actorTemplateUid: f.config.templateUID,
        sandboxRuntime: f.config.runtime,
        durableSnapshot: {
          state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
          object: {
            snapshotUri: `s3://owned/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${snapID}`,
          },
        },
      };
      if (paused) {
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: 1,
          snapshots: [snapshot],
        };
      }
      const tokens = runtimeConnectorTokens("owned-native-secret", f.attemptID, 1);
      await db.begin(async (sql) => {
        await admitInitialSourceSeedIn(sql, {
          workspaceID: f.workspaceID,
          projectID: f.projectID,
          repositoryURL: "https://example.invalid/fixture.git",
          revision: "a".repeat(40),
          branch: f.branch,
        });
        await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,
          revision,state,parent_connector_token_hash,create_intended_at,created_by,
          atespace,actor_name,binding_intent,actor_uid,create_attempted_at,observation,checkpoint)
          VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},
            'create-intended',${hashConnectorToken(tokens.parent)},now(),${f.userID},
            ${f.atespace},${actor.metadata.name},
            ${JSON.stringify({ ...f.config, actorSelector: f.config.workerSelector, sourceRestoreProtocol: 2 })}::jsonb,
            ${actor.metadata.uid},${actor.metadata.createTime},${JSON.stringify(actor)}::jsonb,
            ${paused ? JSON.stringify(snapshot) : null}::jsonb)`;
        const source = await sources.lease(f.workspaceID, sql);
        if (!source?.seed) throw Error("Owned Source seed missing");
        const id = uid();
        await sql`UPDATE kabiro.development_workspace SET source_seed_confirmed_at=now() WHERE id=${f.workspaceID}`;
        await sql`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=2,source_checkpoint_id=${id} WHERE id=${f.workspaceID}`;
        await sql`UPDATE kabiro.development_workspace SET source_generation=1,source_checkpoint=${JSON.stringify(
          {
            id,
            workspaceID: f.workspaceID,
            actorUID: null,
            seedID: source.seed.id,
            writerEpoch: 2,
            generation: 1,
            bundle: { version: 1, bytes: 1, sha256: "a".repeat(64), chunks: ["a".repeat(64)] },
          },
        )}::jsonb WHERE id=${f.workspaceID}`;
        await sql`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${actor.metadata.uid},source_writable=true,source_writer_epoch=3,source_checkpoint_id=NULL WHERE id=${f.workspaceID}`;
        await sql`UPDATE kabiro.runtime_attempt SET state=${paused ? "paused" : "ready"},ready_at=CASE WHEN ${scenario === "unadmitted"} THEN NULL ELSE now() END WHERE id=${f.attemptID}`;
        await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${`ses_owned_${f.changeID.replaceAll("-", "")}`},session_state='committed',session_native_session_confirmed_at=now(),session_created_by=${f.userID},session_created_at=now(),session_updated_at=now() WHERE id=${f.changeID}`;
      });
      const admit = (text: string) =>
        createChangeAdmission(f.database, "owned-stopped-model").admit(f.changeID, f.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text,
        });
      const admitted = await admit("Previously admitted input");
      await db`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${admitted.turn.id}`;
      await db`UPDATE kabiro.change SET session_state='working',session_active_turn_id=${admitted.turn.id} WHERE id=${f.changeID}`;
      await createChangeAgentStop(f.database, f.hub).persist(f.changeID);
      if (scenario === "native-transition") actor.status.state = "ACTOR_STATE_SUSPENDING";
      if (scenario === "pending-snapshot")
        snapshot.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
      if (scenario === "pending-rpc" || scenario === "running-pending-rpc") {
        const before = structuredClone(actor);
        before.metadata.version = "2";
        before.status = { state: "ACTOR_STATE_SUSPENDED" };
        await db`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(before)}::jsonb WHERE id=${f.attemptID}`;
        const op = await intendActorRPCIn(
          db,
          f.attemptID,
          "resume",
          paused ? snapshot : null,
          before,
        );
        await dispatchActorRPCIn(db, f.attemptID, op);
      }
      if (scenario === "frozen-source")
        await db`UPDATE kabiro.development_workspace SET source_writer_epoch=4,source_writable=false,source_checkpoint_id=${uid()} WHERE id=${f.workspaceID}`;
      if (scenario === "active-knowledge") {
        const generationID = uid();
        await db`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,payload)
          VALUES(${generationID},'knowledge.generation','project',${f.projectID},${`knowledge.generation:${generationID}`},${`knowledge.generation:${f.projectID}`},'pending',${f.userID},
            ${JSON.stringify({ id: generationID, projectId: f.projectID, sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: f.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::jsonb)`;
      }
      if (scenario === "busy-workspace") {
        lock = f.database.coordination();
        await lock`SELECT pg_advisory_lock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
      }
      const before = await sources.lease(f.workspaceID);
      const [stop] =
        await db`SELECT session_stop_id AS stop_id,session_stop_pending AS stop_pending FROM kabiro.change WHERE id=${f.changeID}`;
      if (!stop) throw Error("Original Stop missing");
      expect(stop["stop_pending"]).toBe(true);
      const [provision] = await db<{ configuration: SubstrateWorkspaceConfiguration }[]>`
        SELECT intent->'configuration' AS configuration FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
      if (!provision) throw Error("Original provisioning intent missing");
      const hub = new RuntimeHub(async () => {});
      const owner = createSubstrateWorkspaces(
        f.database,
        hub,
        "owned-native-secret",
        provision.configuration,
        readNative,
        async () => {
          throw Error("Maintenance has no provisioner authority");
        },
        undefined,
        sources,
      );
      const rpcBefore =
        await db`SELECT * FROM kabiro.operation WHERE kind='runtime.actor_rpc' AND scope_type='runtime_attempt' AND scope_id=${f.attemptID}`;
      const maintenance = beginInstallationMaintenance(f.database, async (sql, target) => {
        const execution = await owner.forAttempt(target.attemptID, sql);
        const retained = (await execution?.stoppedWorkRetainedIn(sql, target.stopID)) ?? false;
        if (scenario === "new-stop")
          await sql`UPDATE kabiro.change SET session_stop_id=${uid()} WHERE id=${f.changeID}`;
        return retained;
      });
      if (["running", "memory", "rootfs"].includes(scenario)) {
        await maintenance;
        expect(await installationInMaintenance(f.database)).toBe(true);
        await expect(admit("Must not run during maintenance")).rejects.toThrow();
        await finishInstallationMaintenance(f.database);
        await expect(admit("Pending Stop still forbids new input after upgrade")).rejects.toThrow();
        const execution = await owner.forAttempt(f.attemptID);
        if (!execution) throw Error("Original retained execution missing");
        await expect(execution.resume(f.userID)).rejects.toThrow();
        if (scenario === "running") await expect(execution.recover()).rejects.toThrow();
        else await execution.recover();
        for (const role of ["parent", "child"] as const) {
          const request = new Request("https://kabiro.test/internal/runtime-connect", {
            headers: {
              authorization: `Bearer ${tokens[role]}`,
              "x-kabiro-connector-role": role,
              "x-kabiro-runtime-attempt": f.attemptID,
              "x-kabiro-runtime-generation": "1",
              "x-kabiro-runtime-actor-uid": actor.metadata.uid,
            },
          });
          expect(await execution.authorizeConnector(request)).toBe(false);
          expect(hub.authorize(request, hashConnectorToken)).toBeNull();
        }
      } else {
        await expect(maintenance).rejects.toThrow();
      }
      expect(await installationInMaintenance(f.database)).toBe(false);
      expect(await sources.lease(f.workspaceID)).toEqual(before);
      expect(
        Array.from(
          await db`SELECT session_stop_id AS stop_id,session_stop_pending AS stop_pending FROM kabiro.change WHERE id=${f.changeID}`,
        ),
      ).toEqual([stop]);
      expect(
        await db`SELECT * FROM kabiro.operation WHERE kind='runtime.actor_rpc' AND scope_type='runtime_attempt' AND scope_id=${f.attemptID}`,
      ).toEqual(rpcBefore);
      if (scenario === "running-pending-rpc") expect(calls).toEqual([]);
      expect(calls.every((m) => ["GetAtespace", "GetActorTemplate", "GetActor"].includes(m))).toBe(
        true,
      );
    } finally {
      if (lock) {
        await lock`SELECT pg_advisory_unlock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
        await lock.end({ timeout: 1 });
      }
      await sources.close();
      await f.dispose();
    }
  },
  60_000,
);
