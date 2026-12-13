import { describe, expect, test } from "bun:test";
import { hashConnectorToken, runtimeConnectorTokens } from "#domain/runtime";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { ensureConversationIn } from "../../apps/kabiro/src/agents/conversations/store";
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
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { observe } from "../fixtures/pinned-opencode";
import { substrateFixture } from "../fixtures/substrate";

type Owned = Awaited<ReturnType<typeof fixture>>;
const stopOf = (owned: Pick<Owned, "database" | "hub">) =>
  createChangeAgentStop(owned.database, owned.hub);
const admit = (owned: Owned, text: string, commandId = crypto.randomUUID()) =>
  createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
    kind: "change-prompt",
    commandId,
    text,
  });

async function pendingStop(owned: Owned) {
  const [row] = await owned.database.client<
    Array<{ id: string; pending: boolean; dispatched: boolean }>
  >`SELECT meta->>'sessionStopId' AS id, session_stop_pending AS pending,
      COALESCE((meta->>'sessionStopDispatched')::boolean, false) AS dispatched
    FROM kabiro.change WHERE id = ${owned.changeID}`;
  if (!row) throw new Error("Owned Session required");
  return row;
}

const clearSession = (owned: Owned) =>
  owned.database
    .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;

async function savedStop(owned: Owned, dispatched: boolean) {
  const stop = stopOf(owned);
  await stop.persist(owned.changeID);
  const [row] = await owned.database.client<Array<{ stopID: string }>>`
    UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionStopDispatched', ${dispatched}::boolean)
    WHERE id=${owned.changeID} RETURNING meta->>'sessionStopId' AS "stopID"`;
  if (!row) throw new Error("Owned Stop required");
  return { stop, stopID: row.stopID };
}

describe("Agent Stop", () => {
  test.each(["before Session", "retained Session"] as const)(
    "Stop during startup (%s) blocks late dispatch and permits resume after confirmation",
    async (boundary) => {
      await withOwnedResource(kabiroProcess, async (process) => {
        const database = process.connect();
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        let controller: ReturnType<Owned["controller"]> | undefined;
        try {
          const target = await fixture(undefined, undefined, database);
          await database.client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${target.attemptID}`;
          if (boundary === "before Session") await clearSession(target);
          controller = target.controller(async () => {
            entered.resolve();
            await release.promise;
            await database.client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${target.attemptID}`;
            return null;
          });
          const commandID = crypto.randomUUID();
          await controller.start(target.changeID, target.userID, commandID);
          await entered.promise;
          await controller.stop(target.changeID);
          expect((await target.turn(commandID))?.state).toBe("stopped");
          release.resolve();
          await controller.shutdown();
          expect([target.requests(), target.commitCalls.length]).toEqual([0, 0]);
          if (boundary === "retained Session") {
            expect((await pendingStop(target)).pending).toBe(true);
            await eventually(
              () => stopOf(target).confirm(target.changeID),
              Boolean,
              "Stop did not settle",
            );
          }
          const resumed = await createChangeAdmission(database, buildModelID).admit(
            target.changeID,
            target.userID,
            boundary === "before Session"
              ? { kind: "change-start", commandId: crypto.randomUUID() }
              : {
                  kind: "change-prompt",
                  commandId: crypto.randomUUID(),
                  text: "Resume after Stop",
                },
          );
          expect(resumed.turn.state).toBe("pending");
        } finally {
          release.resolve();
          await controller?.shutdown();
          await database.client.end({ timeout: 0 });
        }
      });
    },
    30_000,
  );

  test("missing Session cannot release a stopped turn already assigned to OpenCode", () =>
    withOwnedResource(fixture, async (owned) => {
      await clearSession(owned);
      const admission = createChangeAdmission(owned.database, buildModelID);
      const original = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: crypto.randomUUID(),
      });
      await owned.database
        .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${original.turn.id}`;
      await stopOf(owned).persist(owned.changeID);
      await expect(
        admission.admit(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: crypto.randomUUID(),
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        message: "The previous Agent writer has not been safely released",
      });
      expect((await owned.turn(original.turn.commandId))?.state).toBe("stopped");
    }));

  test("Stop barrier blocks concurrent Build admission and coalesces confirmations", () =>
    withOwnedResource(fixture, async (owned) => {
      await owned.database.client.begin((sql) =>
        ensureConversationIn(sql, owned.projectID, owned.ticketID, owned.userID),
      );
      const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const request = owned.hub.request.bind(owned.hub);
      let interrupts = 0;
      owned.hub.request = async (attempt, channel, input, path) => {
        if (new URL(input.url).pathname.endsWith("/interrupt")) {
          interrupts += 1;
          entered.resolve();
          await release.promise;
        }
        return request(attempt, channel, input, path);
      };
      let stopped: Promise<unknown> | undefined;
      try {
        stopped = owned.controller().stop(owned.changeID);
        await entered.promise;
        const blockedCmd = crypto.randomUUID();
        await expect(
          owned
            .controller()
            .prompt(owned.changeID, "Blocked during Stop", owned.userID, blockedCmd),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(await owned.turn(blockedCmd)).toBeUndefined();
        expect(
          await Promise.all(Array.from({ length: 4 }, () => stopOf(owned).confirm(owned.changeID))),
        ).toEqual([false, false, false, false]);
        expect(interrupts).toBe(1);
        release.resolve();
        await stopped;
        expect((await pendingStop(owned)).pending).toBe(false);
        expect((await admit(owned, "Resume after Stop")).turn.state).toBe("pending");
      } finally {
        release.resolve();
        await stopped?.catch(() => undefined);
        owned.release();
      }
    }));

  test("unknown interrupt outcome blocks admission without replay until runtime stops", () =>
    withOwnedResource(fixture, async (owned) => {
      const request = owned.hub.request.bind(owned.hub);
      let interrupts = 0;
      owned.hub.request = async (attempt, channel, input, path) => {
        if (new URL(input.url).pathname.endsWith("/interrupt")) {
          interrupts += 1;
          throw new Error("Owned response loss");
        }
        return request(attempt, channel, input, path);
      };
      const stop = stopOf(owned);
      await stop.persist(owned.changeID);
      await expect(stop.confirm(owned.changeID)).rejects.toThrow("Transport");
      expect(await pendingStop(owned)).toMatchObject({ dispatched: true, pending: true });
      await expect(admit(owned, "Blocked during uncertain Stop")).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await stop.confirm(owned.changeID)).toBe(false);
      await owned.database
        .client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
      expect(await stop.confirm(owned.changeID)).toBe(true);
      expect([interrupts, (await pendingStop(owned)).pending]).toEqual([1, false]);
    }));
});

describe("Agent Stop lifecycle", () => {
  test.each(["stopped", "paused"] as const)(
    "%s compute settles retained Stop offline and records interrupted usage",
    (runtimeState) =>
      withOwnedResource(fixture, async (owned) => {
        const connected = owned.hub.connected;
        owned.hub.connected = () => false;
        try {
          const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
            owned.changeID,
            owned.userID,
            { kind: "change-repair", commandId: crypto.randomUUID(), text: "Retained repair" },
          );
          await owned.database
            .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
          await owned.database
            .client`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${admitted.turn.id} WHERE id=${owned.changeID}`;
          const stop = stopOf(owned);
          await stop.persist(owned.changeID);
          await owned.database
            .client`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${owned.attemptID}`;
          const opID = `turn:${admitted.turn.id}`;
          await createUsageJournal(owned.database).begin({
            id: opID,
            projectID: owned.projectID,
            userID: owned.userID,
            purpose: "coding",
            engine: "opencode",
            provider: "openai",
            model: buildModelID,
            rate: null,
          });
          expect(await stop.confirm(owned.changeID)).toBe(true);
          expect([owned.requests(), owned.interrupts(), owned.commitCalls.length]).toEqual([
            0, 0, 0,
          ]);
          const [op] = await owned.database.client<
            {
              outcome: string;
              settled: boolean;
              steps: number;
              has_unknown: boolean;
              known_nano_usd: string;
            }[]
          >`
            SELECT outcome,settled_at IS NOT NULL AS settled,steps,has_unknown,known_nano_usd::text AS known_nano_usd
            FROM kabiro.usage_operation WHERE id=${opID}`;
          expect(op).toEqual({
            outcome: "interrupted",
            settled: true,
            steps: 0,
            has_unknown: true,
            known_nano_usd: "0",
          });
        } finally {
          owned.hub.connected = connected;
        }
      }),
  );

  test.each([
    ["ready", "Ordered history has not proved"],
    ["disconnected", "Live Workspace status is unavailable"],
    ["session-missing", "OpenCode Session is not yet identifiable"],
    ["assigned-paused", "Paused compute retains assigned input"],
    ["generation-changed", "different Workspace generation"],
  ] as const)(
    "Stop recovery summary reports %s without triggering execution",
    (prerequisite, reason) =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        const connected = owned.hub.connected;
        try {
          if (prerequisite === "assigned-paused") {
            const admitted = await admit(owned, "Assigned input");
            await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
            await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${owned.attemptID}`;
          }
          if (prerequisite === "disconnected") owned.hub.connected = () => false;
          if (prerequisite === "session-missing")
            await sql`UPDATE kabiro.change SET opencode_session_id=NULL,meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', NULL::text) WHERE id=${owned.changeID}`;
          if (prerequisite === "generation-changed")
            await sql`UPDATE kabiro.change SET runtime_attempt_id=NULL WHERE id=${owned.changeID}`;
          const stop = stopOf(owned);
          await stop.persist(owned.changeID);
          if (prerequisite === "ready")
            await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionStopDispatched', true) WHERE id=${owned.changeID}`;
          const [row] = await sql<Array<{ stopID: string; sessionID: string | null }>>`
            SELECT meta->>'sessionStopId' AS "stopID", opencode_session_id AS "sessionID" FROM kabiro.change WHERE id=${owned.changeID}`;
          if (!row) throw new Error("Stop target required");
          await stop.recordUnconfirmed(owned.changeID, { ...row, attemptID: owned.attemptID });
          expect(await owned.controller().get(owned.changeID)).toMatchObject({
            state: "stopped",
            stopPending: true,
            lastError: expect.stringContaining(reason),
          });
          expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
        } finally {
          owned.hub.connected = connected;
        }
      }),
  );

  test("controller recovery confirms a saved unconfirmed Stop without replaying interruption", () =>
    withOwnedResource(fixture, async (owned) => {
      const request = owned.hub.request.bind(owned.hub);
      owned.hub.request = async (...args) =>
        new URL(args[2].url).pathname.endsWith("/message")
          ? Response.json({ data: [], cursor: {} })
          : request(...args);
      const controller = owned.controller();
      try {
        const { stop, stopID } = await savedStop(owned, true);
        await stop.recordUnconfirmed(owned.changeID, {
          stopID,
          attemptID: owned.attemptID,
          sessionID: owned.sessionID,
        });
        await controller.recover();
        await eventually(
          () => controller.get(owned.changeID),
          (c) => !c.stopPending,
          "Stop did not settle",
        );
        expect(await controller.get(owned.changeID)).toMatchObject({
          stopPending: false,
          lastError: null,
        });
        expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      } finally {
        await controller.shutdown();
        owned.hub.request = request;
      }
    }));
});

describe("Unconfirmed review Stop", () => {
  test(
    "review startup failure before readiness marks review incomplete and settles Stop cleanly",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const controller = f.controller(async () => {
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
          return null;
        });
        await f.database
          .client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
        await controller.review(f.changeID, f.reviewID, f.userID);
        const turn = await observe(
          () => f.turn(f.reviewID),
          (t) => t?.state === "failed",
          "Review did not fail",
        );
        await observe(
          () =>
            f.database
              .client`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`,
          (rows) => rows[0]?.["state"] === "failed",
        );
        expect(await f.review()).toMatchObject({
          state: "incomplete",
          result: null,
          turnID: turn?.id,
        });
        const stop = stopOf(f);
        await stop.persist(f.changeID);
        expect(await f.turn(f.reviewID)).toEqual(turn);
        expect([f.requests(), f.interrupts()]).toEqual([0, 0]);
      }),
    30_000,
  );

  test.each(["completed", "superseded", "cancelled"] as const)(
    "late review startup failure preserves a %s review",
    (boundary) =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const controller = f.controller(async () => {
          entered.resolve();
          await release.promise;
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
          return null;
        });
        try {
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
          await controller.review(f.changeID, f.reviewID, f.userID);
          await entered.promise;
          if (boundary === "completed")
            await f.database
              .client`UPDATE kabiro.candidate_review SET state='passed',result='{"verdict":"passed","summary":"Retained"}'::jsonb,completed_at=now() WHERE id=${f.reviewID}`;
          if (boundary === "superseded")
            await f.database
              .client`INSERT INTO kabiro.candidate_review(id,verification_id,ordinal,supersedes_id,change_id,commit_sha,base_sha,created_by) SELECT ${crypto.randomUUID()},verification_id,ordinal+1,id,change_id,commit_sha,base_sha,created_by FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
          if (boundary === "cancelled")
            await f.database
              .client`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
          const before = await f.review();
          release.resolve();
          await observe(
            () =>
              f.database
                .client`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`,
            (rows) => rows[0]?.["state"] === "failed",
          );
          expect(await f.review()).toEqual(before);
        } finally {
          release.resolve();
        }
      }),
  );
});

describe("Retained Stop maintenance", () => {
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
          const uid = () => crypto.randomUUID();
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
            throw new SubstrateRPCError(
              "PermissionDenied",
              `Maintenance cannot dispatch ${method}`,
            );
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
                  meta=jsonb_build_object('parentConnectorTokenHash',${hashConnectorToken(tokens.parent)}::text,'createIntendedAt',now()::text,'actorName',${actor.metadata.name}::text,'bindingIntent',${JSON.stringify({ ...f.config, actorSelector: f.config.workerSelector })}::jsonb,'checkpoint',${paused ? JSON.stringify(snapshot) : null}::jsonb)
                WHERE id=${f.attemptID}`;
              await sql`UPDATE kabiro.runtime_attempt SET state=${paused ? "paused" : "ready"},ready_at=now() WHERE id=${f.attemptID}`;
              await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${`ses_owned_${f.changeID.replaceAll("-", "")}`},session_state='committed',session_created_by=${f.userID},session_updated_at=now(),meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', now()::text, 'sessionCreatedAt', now()::text) WHERE id=${f.changeID}`;
            });

            const admitPrompt = (text: string) =>
              createChangeAdmission(f.database, "owned-stopped-model").admit(f.changeID, f.userID, {
                kind: "change-prompt",
                commandId: uid(),
                text,
              });
            const admitted = await admitPrompt("Previously admitted input");
            await db`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${admitted.turn.id}`;
            await db`UPDATE kabiro.change SET session_state='working',session_active_turn_id=${admitted.turn.id} WHERE id=${f.changeID}`;
            await createChangeAgentStop(f.database, f.hub).persist(f.changeID);

            if (scenario === "active-knowledge")
              await db`UPDATE kabiro.project SET knowledge_state=jsonb_build_object('generations', jsonb_build_array(${JSON.stringify({ id: uid(), projectId: f.projectID, state: "pending", sourceCommitSha: "a".repeat(40), pageCount: null, failure: null, createdBy: f.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null })}::jsonb)) WHERE id=${f.projectID}`;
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
              await expect(admitPrompt("Blocked during maintenance")).rejects.toThrow();
              await finishInstallationMaintenance(f.database);
              await expect(
                admitPrompt("Pending Stop still blocks after maintenance"),
              ).rejects.toThrow();
              await expect(
                (await owner.forAttempt(f.attemptID))?.resume(f.userID),
              ).rejects.toThrow();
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
});
