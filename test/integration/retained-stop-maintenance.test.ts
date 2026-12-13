import { expect, test } from "bun:test";
import { hashConnectorToken, runtimeConnectorTokens } from "#domain/runtime";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import {
  createSubstrateWorkspaces,
  type SubstrateWorkspaceConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import {
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
  withRuntimeSingleflight,
} from "../../apps/kabiro/src/platform/installation/maintenance";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

test.each([
  ["running", true],
  ["memory", true],
  ["missing-actor", false],
  ["busy-workspace", false],
  ["active-knowledge", false],
] as const)(
  "maintenance mode handles retained Stop cleanly: scenario=%s allowed=%s",
  (scenario, allowed) =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const db = f.database.client;
        const actor = f.actor();
        const calls: string[] = [];
        const readNative: SubstrateCall = async (method) => {
          calls.push(method);
          if (method === "GetAtespace") return f.space;
          if (method === "GetActorTemplate") return f.template;
          if (method === "GetActor") {
            if (scenario === "missing-actor")
              throw new SubstrateRPCError("NotFound", "Actor missing");
            return structuredClone(actor);
          }
          throw new SubstrateRPCError("PermissionDenied", `Maintenance cannot dispatch ${method}`);
        };
        let releaseLock: (() => void) | undefined;
        let lock: Promise<void> | undefined;
        try {
          Object.assign(f.config, {
            deployment: "fresh-workspaces",
            environment: { version: 0, secretKey: null },
            declaredApps: ["app"],
            egressHosts: [],
          });
          await f.controller(readNative);
          actor.workerSelector = { matchLabels: f.config.workerSelector ?? {} };
          actor.metadata.version = "3";
          const paused = scenario === "memory";
          const snapID = uid();
          const snapshot = {
            uuid: snapID,
            actorUID: actor.metadata.uid,
            generation: 1,
            owner: "SNAPSHOT_OWNER_ACTOR",
            fidelity: "SNAPSHOT_FIDELITY_MEMORY",
            actorTemplateUid: f.config.templateUID,
            sandboxRuntime: f.config.runtime,
            durableSnapshot: {
              state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
              object: {
                snapshotUri: `s3://owned/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${snapID}`,
              },
            },
          };
          actor.status = paused
            ? { state: "ACTOR_STATE_SUSPENDED", lastAssignedGeneration: 1, snapshots: [snapshot] }
            : {
                state: "ACTOR_STATE_RUNNING",
                workerAssignment: { sandboxRuntime: f.config.runtime },
              };

          const observation = paused
            ? {
                state: "ACTOR_STATE_SUSPENDED",
                version: "3",
                hasWorkerAssignment: false,
                lastAssignedGeneration: 1,
                pauseSnapshot: {
                  uuid: snapID,
                  generation: 1,
                  state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                  snapshotUri: snapshot.durableSnapshot.object.snapshotUri,
                },
              }
            : { state: "ACTOR_STATE_RUNNING", version: "3", hasWorkerAssignment: true };

          const tokens = runtimeConnectorTokens("owned-native-secret", f.attemptID, 1);
          await db.begin(async (sql) => {
            await sql`UPDATE kabiro.runtime_attempt
              SET state='create-intended',atespace=${f.atespace},actor_uid=${actor.metadata.uid},
                observation=${JSON.stringify(observation)}::jsonb,
                meta=jsonb_build_object('parentConnectorTokenHash',${hashConnectorToken(tokens.parent)}::text,'createIntendedAt',now()::text,'actorName',${actor.metadata.name}::text,'bindingIntent',${JSON.stringify({ ...f.config, actorSelector: f.config.workerSelector })}::jsonb,'createAttemptedAt',${actor.metadata.createTime}::text,'checkpoint',${paused ? JSON.stringify(snapshot) : null}::jsonb)
              WHERE id=${f.attemptID}`;
            await sql`UPDATE kabiro.runtime_attempt SET state=${paused ? "paused" : "ready"},ready_at=now() WHERE id=${f.attemptID}`;
            await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${`ses_owned_${f.changeID.replaceAll("-", "")}`},session_state='committed',session_created_by=${f.userID},session_updated_at=now(),meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', now()::text, 'sessionCreatedAt', now()::text) WHERE id=${f.changeID}`;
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

          if (scenario === "active-knowledge")
            await db`UPDATE kabiro.project SET knowledge_state=jsonb_build_object('generations', jsonb_build_array(${JSON.stringify({ id: uid(), projectId: f.projectID, state: "pending", sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: f.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null })}::jsonb)) WHERE id=${f.projectID}`;
          if (scenario === "busy-workspace") {
            const [entered, release] = [
              Promise.withResolvers<void>(),
              Promise.withResolvers<void>(),
            ];
            releaseLock = release.resolve;
            lock = withRuntimeSingleflight(`runtime:${f.workspaceID}`, async () => {
              entered.resolve();
              await release.promise;
            });
            await entered.promise;
          }

          const [provision] = await db<{ configuration: SubstrateWorkspaceConfiguration }[]>`
            SELECT provision_intent->'configuration' AS configuration FROM kabiro.runtime_attempt WHERE workspace_id=${f.workspaceID} AND provision_intent IS NOT NULL`;
          if (!provision) throw Error("Provisioning intent missing");
          const owner = createSubstrateWorkspaces(
            f.database,
            new RuntimeHub(async () => {}),
            "owned-native-secret",
            provision.configuration,
            readNative,
            async () => {
              throw Error("Maintenance has no provisioner authority");
            },
            undefined,
          );
          const maintenance = beginInstallationMaintenance(
            f.database,
            async (sql, target) =>
              (await (
                await owner.forAttempt(target.attemptID, sql)
              )?.stoppedWorkRetainedIn(sql, target.stopID)) ?? false,
          );
          if (allowed) {
            await maintenance;
            expect(await installationInMaintenance(f.database)).toBe(true);
            await expect(admit("Blocked during maintenance")).rejects.toThrow();
            await finishInstallationMaintenance(f.database);
            await expect(admit("Pending Stop still blocks after maintenance")).rejects.toThrow();
            await expect((await owner.forAttempt(f.attemptID))?.resume(f.userID)).rejects.toThrow();
          } else {
            await expect(maintenance).rejects.toThrow();
          }
          expect(await installationInMaintenance(f.database)).toBe(false);
          expect(
            calls.every((m) => ["GetAtespace", "GetActorTemplate", "GetActor"].includes(m)),
          ).toBe(true);
        } finally {
          releaseLock?.();
          await lock;
        }
      },
    ),
  60_000,
);
