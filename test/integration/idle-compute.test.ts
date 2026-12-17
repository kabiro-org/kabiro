import { expect, test } from "bun:test";
import { runtimeIdentity } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  createIdleCompute,
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
  preemptIdleAttemptForCapacity,
} from "../../apps/kabiro/src/coding/runtime/idle";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  seedUser,
  type TestDb,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";

type Db = TestDb;
type Owned = Awaited<ReturnType<typeof fixture>>;

const attemptMeta = (id: string) =>
  JSON.stringify({
    parentConnectorTokenHash: "b".repeat(64),
    actorName: `runtime-${id.replaceAll("-", "")}`,
    bindingIntent: {},
  });

async function seedStagingAttempt(db: Db, owned: Owned, ageSeconds = 300) {
  const id = crypto.randomUUID();
  await db.client`INSERT INTO kabiro.runtime_attempt(
    id,project_id,isolated_owner_id,isolated_kind,generation,revision,state,created_by,updated_at,atespace,meta)
    VALUES(${id},${owned.projectID},${crypto.randomUUID()},'staging',1,${"a".repeat(40)},'ready',${owned.userID},
      now() - make_interval(secs => ${ageSeconds}),${`fa-${id.replaceAll("-", "")}`},${attemptMeta(id)}::text::jsonb)`;
  return id;
}

async function withIdleHost<T>(
  run: (ctx: {
    database: Db;
    owned: Owned;
    track: (idle: ReturnType<typeof createIdleCompute>) => ReturnType<typeof createIdleCompute>;
  }) => Promise<T>,
): Promise<T> {
  return withTestDb(
    async (database) => {
      const tracked: ReturnType<typeof createIdleCompute>[] = [];
      try {
        const owned = await fixture(undefined, undefined, database);
        return await run({
          database,
          owned,
          track: (idle) => {
            tracked.push(idle);
            return idle;
          },
        });
      } finally {
        for (const idle of tracked) await idle.close();
      }
    },
    { endTimeout: 2 },
  );
}

test(
  "idle compute pauses ready workspaces under singleflight, paginates fairly, and leaves Workspace source/approval intact",
  () =>
    withIdleHost(async ({ database, owned, track }) => {
      let pauses = 0;
      let idle = track(
        createIdleCompute(
          database,
          { claimIdle: () => true, releaseIdle: () => {} },
          {
            async pause(attemptID) {
              expect(attemptID).toBe(owned.attemptID);
              await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${attemptID}`;
              pauses++;
            },
          },
          1,
          1,
          0,
        ),
      );
      await Promise.all([idle.sweep(), idle.sweep()]);
      expect(pauses).toBe(1);
      expect(
        await database.client`SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`,
      ).toHaveLength(1);
      expect(
        await database.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${owned.ticketID} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(1);
      expect(executionIdleMS({})).toBe(15 * 60_000);
      expect(executionQuietMS({})).toBe(5 * 60_000);
      expect(executionQuietMS({ KABIRO_EXECUTION_IDLE_MINUTES: "1" })).toBe(60_000);
      expect(executionReviewMS({})).toBe(10 * 60_000);
      expect(executionIdleMS({ KABIRO_EXECUTION_IDLE_MINUTES: "0" })).toBe(0);
      expect(() => executionIdleMS({ KABIRO_EXECUTION_IDLE_MINUTES: "1441" })).toThrow("0–1440");

      const tail = crypto.randomUUID();
      await database.client`WITH users AS (
      INSERT INTO auth."user"(id,name,email,email_verified)
      SELECT gen_random_uuid(),'fairness-' || n,${owned.projectID} || '-' || n || '@fairness.test',true
      FROM generate_series(1,65) n RETURNING id,name
    ), workspaces AS (
      INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      SELECT gen_random_uuid(),${owned.projectID},'personal',users.id,'main',${"a".repeat(40)},${owned.userID} FROM users
      RETURNING id,owner_user_id
    ), prepared AS (
      SELECT CASE WHEN users.name='fairness-65' THEN ${tail}::uuid ELSE gen_random_uuid() END AS id,
        workspaces.id AS workspace_id,
        CASE WHEN users.name='fairness-65' THEN now() ELSE now()-interval '1 minute' END AS updated_at
      FROM workspaces JOIN users ON users.id=workspaces.owner_user_id
    )
    INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,created_by,updated_at,atespace,meta)
      SELECT id,${owned.projectID},workspace_id,1,${"a".repeat(40)},'ready',${owned.userID},
        updated_at,'fa-' || replace(id::text,'-',''),
        jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'actorName','runtime-' || replace(id::text,'-',''),'bindingIntent','{}'::jsonb)
      FROM prepared`;
      await idle.close();
      const checked = new Set<string>();
      idle = track(
        createIdleCompute(
          database,
          {
            claimIdle(id) {
              checked.add(id);
              return id === tail;
            },
            releaseIdle() {},
          },
          {
            async pause(id) {
              expect(id).toBe(tail);
            },
          },
          1,
          1,
          0,
        ),
      );
      await idle.sweep();
      await idle.sweep();
      expect(checked.has(tail)).toBe(true);
      expect(checked.size).toBe(65);
    }),
  60_000,
);

test(
  "idle Pause retains pending, working, dispatching and running work",
  () =>
    withIdleHost(async ({ database, owned, track }) => {
      let claims = 0;
      const idle = track(
        createIdleCompute(
          database,
          {
            claimIdle: () => {
              claims++;
              return true;
            },
            releaseIdle: () => {},
          },
          {
            async pause() {
              throw new Error("Active work must not stop");
            },
          },
          1,
          1,
          0,
        ),
      );
      await database.client`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
      await idle.sweep();
      expect(claims).toBe(0);
      await database.client`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
      const commandId = crypto.randomUUID();
      await createChangeAdmission(database, buildModelID).admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId,
        text: "Owned retained background implementation",
      });
      await idle.sweep();
      expect(claims).toBe(0);
      await database.client`UPDATE kabiro.agent_turn SET state='dispatching',owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE command_id=${commandId}`;
      await idle.sweep();
      expect(claims).toBe(0);
      await database.client`UPDATE kabiro.agent_turn SET state='running',owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE command_id=${commandId}`;
      await idle.sweep();
      expect(claims).toBe(0);
      const [attempt] = await database.client<
        Array<{ state: string }>
      >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
      expect(attempt?.state).toBe("ready");
    }),
  30_000,
);

test.each([
  "pending",
  "capacity-wait",
  "accounting-wait",
  "recent-verdict",
  "old-verdict",
] as const)(
  "idle review demand preserves active/recent Verification without starving capacity: %s",
  (kind) =>
    withIdleHost(async ({ database, owned, track }) => {
      const [verificationID, runnerUUID] = [crypto.randomUUID(), crypto.randomUUID()];
      const jobHandle = `owned-idle-${verificationID}`;
      const pending = ["pending", "capacity-wait", "accounting-wait"].includes(kind);
      await database.client`INSERT INTO kabiro.verification
        (id,change_id,commit_sha,pull_request_number,action_run_id,state,updated_at,completed_at,created_by,meta)
        VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,${pending ? "pending" : "failed"},
          CASE WHEN ${kind === "recent-verdict"} THEN now() ELSE now()-interval '2 hours' END,
          CASE WHEN ${pending} THEN NULL ELSE now() END,${owned.userID},
          ${JSON.stringify({ runnerUuid: runnerUUID, runnerToken: "owned-runner-token", runnerJobHandle: jobHandle })}::text::jsonb)`;
      if (kind === "capacity-wait" || kind === "accounting-wait") {
        const attemptID = runtimeIdentity(verificationID, 1).attemptID;
        const [atespaceUID, templateUID] = [crypto.randomUUID(), crypto.randomUUID()];
        await database.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.runtime_attempt(
            id,project_id,generation,revision,state,created_by,isolated_kind,verification_id,atespace,meta,provision_intent)
            VALUES(${attemptID},${owned.projectID},1,${"a".repeat(40)},'starting',
              ${owned.userID},'verification',${verificationID},${`fa-${attemptID.replaceAll("-", "")}`},
              jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'actorName',${`runtime-${attemptID.replaceAll("-", "")}`}::text,
                'computeWaitReason',${kind === "capacity-wait" ? "compute-capacity" : "accounting-incomplete"}::text,
                'bindingIntent',${JSON.stringify({ projectID: owned.projectID, generation: 1, verificationID, atespaceUID, templateUID, templateVersion: "1", templateSHA256: "d".repeat(64) })}::text::jsonb),
              jsonb_build_object('configuration',jsonb_build_object('projectID',${owned.projectID}::text,'database',current_database()),'revision',${"a".repeat(40)}::text,'runnerUUID',${runnerUUID}::text,'jobHandle',${jobHandle}::text,'templateSHA256',${"d".repeat(64)}::text))`;
          await sql`UPDATE kabiro.verification SET runtime_attempt_id=${attemptID} WHERE id=${verificationID}`;
        });
      }
      let claims = 0;
      let pauses = 0;
      let canClaim = true;
      const idle = track(
        createIdleCompute(
          database,
          {
            claimIdle: () => {
              claims++;
              return canClaim;
            },
            releaseIdle: () => {},
          },
          {
            pause: async (id) => {
              expect(id).toBe(owned.attemptID);
              pauses++;
            },
          },
          1,
          1,
          60_000,
        ),
      );
      if (kind === "capacity-wait") {
        await database.client`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
        await idle.sweep();
        expect(claims).toBe(0);
        await database.client`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
        canClaim = false;
        await idle.sweep();
        expect(claims).toBe(1);
        expect(pauses).toBe(0);
        canClaim = true;
        claims = 0;
      }
      await idle.sweep();
      const pausesWhenIdle = kind === "old-verdict" || kind === "capacity-wait";
      expect(claims).toBe(pausesWhenIdle ? 1 : 0);
      expect(pauses).toBe(pausesWhenIdle ? 1 : 0);
    }),
  15_000,
);

test(
  "preemptIdleAttemptForCapacity prioritizes idle personal > staging > ticket and protects busy sandboxes",
  () =>
    withIdleHost(async ({ database, owned }) => {
      const excludeID = crypto.randomUUID();
      const [personalWorkspaceID, personalAttemptID] = [uid(), uid()];
      const personalUserID = await seedUser(database.client, { name: "preempt-personal" });
      await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${personalWorkspaceID},${owned.projectID},'personal',${personalUserID},'main',${"a".repeat(40)},${personalUserID})`;
      await database.client`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,created_by,updated_at,atespace,meta)
      VALUES(${personalAttemptID},${owned.projectID},${personalWorkspaceID},1,${"a".repeat(40)},'ready',${personalUserID},now(),${`fa-${personalAttemptID.replaceAll("-", "")}`},${attemptMeta(personalAttemptID)}::text::jsonb)`;
      const stagingAttemptID = await seedStagingAttempt(database, owned);
      await database.client`UPDATE kabiro.runtime_attempt SET updated_at=now() - interval '10 minutes' WHERE id=${owned.attemptID}`;

      const paused: string[] = [];
      const controller = {
        async pause(id: string) {
          paused.push(id);
          await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${id}`;
        },
      };

      const codingSessionID = crypto.randomUUID();
      await database.client`INSERT INTO kabiro.workspace_coding_session(id,workspace_id,runtime_attempt_id,opencode_session_id,state,active_prompt_id)
      VALUES(${codingSessionID},${personalWorkspaceID},${personalAttemptID},'oc-sess-1','working','prompt-1')`;
      expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(true);
      expect(paused).toEqual([stagingAttemptID]);

      await database.client`UPDATE kabiro.workspace_coding_session SET state='idle',active_prompt_id=NULL WHERE id=${codingSessionID}`;
      expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(true);
      expect(paused).toEqual([stagingAttemptID, personalAttemptID]);

      const verificationID = crypto.randomUUID();
      await database.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,created_by)
      VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,'running',${owned.userID})`;
      expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(false);
      expect(paused).toEqual([stagingAttemptID, personalAttemptID]);

      await database.client`UPDATE kabiro.verification SET state='succeeded' WHERE id=${verificationID}`;
      const reviewID = crypto.randomUUID();
      await database.client`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,state)
      VALUES(${reviewID},${verificationID},${owned.changeID},${"a".repeat(40)},${"a".repeat(40)},${owned.userID},'running')`;
      expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(false);

      await database.client`UPDATE kabiro.candidate_review SET state='passed',completed_at=now() WHERE id=${reviewID}`;
      expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(true);
      expect(paused).toEqual([stagingAttemptID, personalAttemptID, owned.attemptID]);
    }),
  30_000,
);

test.each([
  "disconnected",
  "staging-claim-rejected",
  "staging-delivering",
  "staging-promotion-starting",
  "pause-error-releases-claim",
] as const)(
  "preemptIdleAttemptForCapacity enforces connector, staging promotion, and error release safety: %s",
  (scenario) =>
    withIdleHost(async ({ database, owned }) => {
      const excludeID = crypto.randomUUID();
      const stagingAttemptID = await seedStagingAttempt(database, owned);
      await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${scenario.startsWith("staging-") ? owned.attemptID : stagingAttemptID}`;

      if (scenario === "disconnected" || scenario === "staging-claim-rejected") {
        let claimCalls = 0;
        const result = await preemptIdleAttemptForCapacity(
          database,
          { pause: async () => {} },
          excludeID,
          {
            hub: {
              connected: () => scenario !== "disconnected",
              claimIdle: (id) => {
                if (scenario === "staging-claim-rejected") expect(id).toBe(stagingAttemptID);
                claimCalls++;
                return scenario === "disconnected";
              },
              releaseIdle: () => {},
            },
          },
        );
        expect(result).toBe(false);
        expect(claimCalls).toBe(scenario === "disconnected" ? 0 : 1);
        return;
      }

      if (scenario === "staging-delivering" || scenario === "staging-promotion-starting") {
        if (scenario === "staging-delivering") {
          await database.client`UPDATE kabiro.change SET state='delivering' WHERE id=${owned.changeID}`;
        } else {
          await database.client`UPDATE kabiro.change
            SET staging_promotion = ${JSON.stringify({
              id: crypto.randomUUID(),
              ordinal: 1,
              commitSha: "a".repeat(40),
              previousRuntimeAttemptId: null,
              replacementRuntimeAttemptId: stagingAttemptID,
              state: "starting",
              lastError: null,
              createdBy: owned.userID,
              requestedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              completedAt: null,
            })}::text::jsonb WHERE id=${owned.changeID}`;
        }
        expect(
          await preemptIdleAttemptForCapacity(database, { pause: async () => {} }, excludeID, {
            hub: { connected: () => true, claimIdle: () => true, releaseIdle: () => {} },
          }),
        ).toBe(false);
        return;
      }

      let released = 0;
      const result = await preemptIdleAttemptForCapacity(
        database,
        {
          async pause() {
            throw new Error("transient pause error");
          },
        },
        excludeID,
        {
          hub: {
            connected: () => true,
            claimIdle: () => true,
            releaseIdle: () => {
              released++;
            },
          },
        },
      );
      expect(result).toBe(false);
      expect(released).toBe(1);
      const [row] = await database.client<Array<{ state: string; failure: string | null }>>`
        SELECT state, failure FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
      expect(row).toEqual({ state: "ready", failure: null });
    }),
  30_000,
);

test(
  "submitted Change idle sweep enforces review/verification warmth, failed-pause retry, and active-work guards",
  () =>
    withOwnedResource(
      () => candidateReviewFixture(),
      async (f) => {
        const paused: string[] = [];
        let [releases, rejectPause, activeUse] = [0, false, false];
        const makeIdle = (reviewMS = 0) =>
          createIdleCompute(
            f.database,
            { claimIdle: () => !activeUse, releaseIdle: () => void releases++ },
            {
              async pause(id) {
                paused.push(id);
                if (rejectPause) throw new Error("Owned Pause unavailable");
              },
            },
            1,
            1,
            reviewMS,
          );
        const warm = makeIdle(30 * 60_000);
        const cold = makeIdle(0);
        try {
          // Stays warm during review window and active Verification
          await warm.sweep();
          expect(paused).toEqual([]);
          await f.database
            .client`UPDATE kabiro.change SET meta=meta||jsonb_build_object('committedAt',(now()-interval '31 minutes')::text), session_updated_at=now()-interval '31 minutes' WHERE id=${f.changeID}`;
          await f.database
            .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,created_by,state)
            SELECT ${uid()},${f.changeID},${"a".repeat(40)},1,created_by,'pending' FROM kabiro.change WHERE id=${f.changeID}`;
          await warm.sweep();
          expect(paused).toEqual([]);
          await f.database
            .client`UPDATE kabiro.verification SET state='cancelled',completed_at=now(),updated_at=now()-interval '31 minutes' WHERE change_id=${f.changeID}`;

          // Failed Pause releases idle claim; retry succeeds under singleflight
          rejectPause = true;
          await expect(cold.sweep()).rejects.toThrow("Owned Pause unavailable");
          expect(releases).toBe(1);
          rejectPause = false;
          paused.length = 0;
          await Promise.all([cold.sweep(), cold.sweep()]);
          expect(paused).toEqual([f.attemptID]);

          // Active use or newly admitted pending work blocks idle pause
          paused.length = 0;
          activeUse = true;
          await cold.sweep();
          expect(paused).toEqual([]);
          activeUse = false;
          await createChangeAdmission(f.database, buildModelID).admit(f.changeID, f.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "New commission",
          });
          await cold.sweep();
          expect(paused).toEqual([]);
        } finally {
          await warm.close();
          await cold.close();
        }
      },
    ),
  30_000,
);
