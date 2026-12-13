import { expect, test } from "bun:test";
import type { NativeActor } from "#runtime-kubernetes/substrate-control";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { substrateActorSelector } from "../../apps/kabiro/src/coding/runtime/substrate";
import { createWorkspaceLifecycle } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { envForgejoClient } from "../fixtures/forge";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { nativeInstallationFixture } from "../fixtures/native-project";
import { substrateFixture } from "../fixtures/substrate";

type Fixture = Awaited<ReturnType<typeof substrateFixture>>;

async function seedRunningActor(f: Fixture, actor: NativeActor, sessionID?: string) {
  const bound = {
    ...f.config,
    actorSelector: f.config.workerSelector,
    environment: { version: 0, secretKey: null },
    declaredApps: ["app"],
    egressHosts: f.config.egressHosts ?? [],
  };
  actor.metadata.version = "2";
  actor.status = {
    state: "ACTOR_STATE_RUNNING",
    lastAssignedGeneration: 0,
    workerAssignment: { sandboxRuntime: f.config.runtime },
  };
  const observation = {
    state: "ACTOR_STATE_RUNNING",
    version: "2",
    hasWorkerAssignment: true,
    lastAssignedGeneration: 0,
  };
  await f.database.client.begin(async (sql) => {
    await sql`UPDATE kabiro.runtime_attempt
      SET state='create-intended',atespace=${f.atespace},actor_uid=${actor.metadata.uid},
        observation=${JSON.stringify(observation)}::jsonb,
        meta=jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${actor.metadata.name}::text,'bindingIntent',${JSON.stringify(bound)}::jsonb,'createAttemptedAt',${actor.metadata.createTime}::text)
      WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    if (sessionID)
      await sql`UPDATE kabiro.change SET session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='working',session_created_by=${f.userID},session_updated_at=now(),meta=meta || jsonb_build_object('sessionCreatedAt', now()::text) WHERE id=${f.changeID}`;
  });
  return actor.metadata.uid;
}

test(
  "native teardown refuses unresolved Coding without deleting the Actor",
  () =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const sql = f.database.client;
        const actorUID = crypto.randomUUID();
        let nativeCalls = 0;
        await sql.begin(async (tx) => {
          await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta,provision_intent)
          VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${actorUID},
            jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent',${JSON.stringify({ ...f.config, actorSelector: substrateActorSelector("owned-native-secret", f.attemptID) })}::jsonb,'createAttemptedAt',now()::text),
            ${JSON.stringify({ configuration: { connection: f.config.connection } })}::jsonb)`;
          await tx`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
          await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id='ses_owned_unresolved',session_state='working',session_created_by=${f.userID},session_updated_at=now(),meta=meta || jsonb_build_object('sessionCreatedAt', now()::text) WHERE id=${f.changeID}`;
        });
        const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
          configuration: {
            ...nativeInstallationFixture(),
            database: f.config.database,
            connection: f.config.connection,
          },
          call: async () => {
            nativeCalls++;
            throw new Error("Unsettled input must not call Substrate");
          },
          forge: envForgejoClient(),
        });
        await expect(runtime.stop(f.attemptID)).rejects.toThrow("queued work");
        expect(
          (
            await sql`SELECT session_state AS state,session_stop_pending AS stop_pending FROM kabiro.change WHERE id=${f.changeID}`
          )[0],
        ).toEqual({ state: "stopped", stop_pending: true });
        expect(nativeCalls).toBe(0);
        expect(
          (
            await sql`SELECT actor_uid,state,deleted_at FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`
          )[0],
        ).toEqual({ actor_uid: actorUID, state: "ready", deleted_at: null });
      },
    ),
  60_000,
);

test.each(["idle", "working", "uncertain-turn"] as const)(
  "Workspace Pause suspends idle Actor cleanly and refuses active Coding: %s",
  (coding) =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const sql = f.database.client;
        const calls: string[] = [];
        let actor: NativeActor | undefined;
        const runtime = await f.controller(async (method) => {
          calls.push(method);
          if (method === "GetAtespace") return f.space;
          if (method === "GetActorTemplate") return f.template;
          if (!actor) throw new Error("Actor unavailable");
          if (method === "GetActor") return structuredClone(actor);
          if (method === "SuspendActor") {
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
                      snapshotUri: `s3://owned/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${uuid}`,
                    },
                  },
                },
              ],
            };
            return { actor: structuredClone(actor) };
          }
          throw new Error(`Ordinary Pause cannot dispatch ${method}`);
        });
        actor = f.actor();
        const originalUID = await seedRunningActor(
          f,
          actor,
          coding === "working" ? "ses_owned_pause_guard" : undefined,
        );
        if (coding === "uncertain-turn") {
          const [approval] = await sql<
            { revision: string }[]
          >`SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND approved_requirement_revision_id IS NOT NULL`;
          if (!approval) throw new Error("Requirement approval missing");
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
            {
              mode: "build",
              modelId: "owned-pause-guard",
              requirementRevisionId: approval.revision,
            },
          );
          await sql`UPDATE kabiro.agent_turn SET state='dispatching',owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE id=${turn.id}`;
          await sql`UPDATE kabiro.agent_turn SET state='uncertain',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn.id}`;
        }
        const lifecycle = createWorkspaceLifecycle(f.database, runtime);
        const command = { workspaceID: f.workspaceID, requestID: crypto.randomUUID() };
        if (coding !== "idle") {
          await expect(lifecycle.pause(f.userID, command)).rejects.toThrow("Stop Coding before");
          expect(calls).not.toContain("SuspendActor");
        } else {
          expect(await lifecycle.pause(f.userID, command)).toMatchObject({
            state: "paused",
            native: { actorUID: originalUID, state: "ACTOR_STATE_SUSPENDED" },
          });
          expect(await lifecycle.pause(f.userID, command)).toMatchObject({ state: "paused" });
          expect(calls.filter((m) => m === "SuspendActor")).toHaveLength(1);
        }
        expect(calls).not.toContain("DeleteActor");
      },
    ),
  60_000,
);
