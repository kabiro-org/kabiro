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
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("idle compute records Pause before execution and leaves Workspace source/approval intact", async () => {
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  let idle: ReturnType<typeof createIdleCompute> | undefined;
  try {
    const owned = await fixture(undefined, undefined, database);
    let pauses = 0;
    idle = createIdleCompute(
      database,
      { claimIdle: () => true, releaseIdle: () => {} },
      {
        async pause(attemptID) {
          expect(attemptID).toBe(owned.attemptID);
          const [intent] = await database.client<Array<{ state: string; stopped: boolean }>>`
          SELECT state,state IN ('stopping','stopped') AS stopped FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
          expect(intent).toEqual({ state: "pausing", stopped: false });
          pauses++;
        },
      },
      1,
      1,
      0,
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
    // Keep the oldest 64 candidates busy. A bounded sweep must eventually reach the idle tail.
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
    INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,
      created_by,updated_at,atespace,meta)
      SELECT id,${owned.projectID},workspace_id,1,${"a".repeat(40)},'create-intended',${owned.userID},
        updated_at,'fa-' || replace(id::text,'-',''),
        jsonb_build_object(
          'parentConnectorTokenHash',${"b".repeat(64)}::text,
          'createIntendedAt',now()::text,
          'actorName','runtime-' || replace(id::text,'-',''),
          'bindingIntent','{}'::jsonb
        )
      FROM prepared`;
    await database.client`UPDATE kabiro.runtime_attempt SET state='ready'
      WHERE project_id=${owned.projectID} AND id<>${owned.attemptID}`;
    await idle.close();
    const checked = new Set<string>();
    idle = createIdleCompute(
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
    );
    await idle.sweep();
    await idle.sweep();
    expect(checked.has(tail)).toBe(true);
    expect(checked.size).toBe(65);
  } finally {
    await idle?.close();
    await database.client.end({ timeout: 2 });
    await processFixture.dispose();
  }
}, 60_000);

test("idle Pause waits for Build admission and retains pending, working and uncertain work", async () => {
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  const admitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let idle: ReturnType<typeof createIdleCompute> | undefined;
  let admission: Promise<unknown> | undefined;
  try {
    const owned = await fixture(undefined, undefined, database);
    let claims = 0;
    idle = createIdleCompute(
      database,
      {
        claimIdle() {
          claims++;
          return true;
        },
        releaseIdle() {},
      },
      {
        async pause() {
          throw new Error("Active work must not stop");
        },
      },
      1,
      1,
      0,
    );
    await database.client`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
    await idle.sweep();
    expect(claims).toBe(0);
    await database.client`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
    const commandId = crypto.randomUUID();
    admission = database.client.begin(async (sql) => {
      await createChangeAdmission(database, buildModelID).admitIn(
        sql,
        owned.changeID,
        owned.userID,
        {
          kind: "change-prompt",
          commandId,
          text: "Owned retained background implementation",
        },
      );
      admitted.resolve();
      await release.promise;
    });
    await admitted.promise;
    const sweep = idle.sweep();
    await Bun.sleep(50);
    expect(claims).toBe(0);
    release.resolve();
    await admission;
    await sweep;
    expect(claims).toBe(0);
    await database.client`UPDATE kabiro.agent_turn SET state='dispatching',owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE command_id=${commandId}`;
    await database.client`UPDATE kabiro.agent_turn SET state='uncertain',owner_token=NULL,owner_expires_at=NULL WHERE command_id=${commandId}`;
    await idle.sweep();
    expect(claims).toBe(0);
    const [attempt] = await database.client<
      Array<{ state: string }>
    >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
    expect(attempt?.state).toBe("ready");
  } finally {
    release.resolve();
    await admission?.catch(() => undefined);
    await idle?.close();
    await database.client.end({ timeout: 2 });
    await processFixture.dispose();
  }
}, 30_000);

test("failed idle intent rolls back and releases its ephemeral dispatch gate", async () => {
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  let idle: ReturnType<typeof createIdleCompute> | undefined;
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client.unsafe(
      "CREATE FUNCTION kabiro.owned_idle_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned idle intent failure'; END $$; CREATE TRIGGER owned_idle_failure BEFORE UPDATE OF state ON kabiro.runtime_attempt FOR EACH ROW EXECUTE FUNCTION kabiro.owned_idle_failure()",
    );
    let released = 0;
    idle = createIdleCompute(
      database,
      {
        claimIdle: () => true,
        releaseIdle: () => {
          released++;
        },
      },
      {
        async pause() {
          throw new Error("Uncommitted intent cannot stop compute");
        },
      },
      1,
      1,
      0,
    );
    await expect(idle.sweep()).rejects.toMatchObject({
      cause: { message: "Owned idle intent failure" },
    });
    expect(released).toBe(1);
    const [attempt] = await database.client<Array<{ state: string; stopped: boolean }>>`
      SELECT state,state IN ('stopping','stopped') AS stopped FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
    expect(attempt).toEqual({ state: "ready", stopped: false });
  } finally {
    await idle?.close();
    await database.client.end({ timeout: 2 });
    await processFixture.dispose();
  }
}, 30_000);

test.each([
  "pending",
  "capacity-wait",
  "accounting-wait",
  "recent-verdict",
  "old-verdict",
] as const)(
  "idle review demand preserves active/recent Verification without starving capacity: %s",
  async (kind) => {
    const host = await kabiroProcess();
    const database = host.connect();
    let idle: ReturnType<typeof createIdleCompute> | undefined;
    try {
      const owned = await fixture(undefined, undefined, database);
      const verificationID = crypto.randomUUID();
      const runnerUUID = crypto.randomUUID();
      const jobHandle = `owned-idle-${verificationID}`;
      const pending = ["pending", "capacity-wait", "accounting-wait"].includes(kind);
      await database.client`INSERT INTO kabiro.verification
        (id,change_id,commit_sha,pull_request_number,action_run_id,
          state,updated_at,completed_at,created_by,meta)
        VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,
          ${pending ? "pending" : "failed"},
          CASE WHEN ${kind === "recent-verdict"} THEN now() ELSE now()-interval '2 hours' END,
          CASE WHEN ${pending} THEN NULL ELSE now() END,${owned.userID},
          ${JSON.stringify({ runnerUuid: runnerUUID, runnerToken: "owned-runner-token", runnerJobHandle: jobHandle })}::jsonb)`;
      if (kind === "capacity-wait" || kind === "accounting-wait") {
        const attemptID = runtimeIdentity(verificationID, 1).attemptID;
        const atespaceUID = crypto.randomUUID();
        const templateUID = crypto.randomUUID();
        await database.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.runtime_attempt(
            id,project_id,generation,revision,state,
            created_by,isolated_kind,verification_id,atespace,meta,provision_intent,provision_resources)
            VALUES(${attemptID},${owned.projectID},1,${"a".repeat(40)},'create-intended',
              ${owned.userID},'verification',${verificationID},${`fa-${attemptID.replaceAll("-", "")}`},
              jsonb_build_object(
                'parentConnectorTokenHash',${"b".repeat(64)}::text,
                'createIntendedAt',now()::text,
                'actorName',${`runtime-${attemptID.replaceAll("-", "")}`}::text,
                'bindingIntent',${JSON.stringify({
                  projectID: owned.projectID,
                  generation: 1,
                  verificationID,
                  atespaceUID,
                  templateUID,
                  templateVersion: "1",
                  templateSHA256: "d".repeat(64),
                })}::jsonb
              ),
              jsonb_build_object(
                'configuration',jsonb_build_object('projectID',${owned.projectID}::text,'database',current_database()),
                'revision',${"a".repeat(40)}::text,'runnerUUID',${runnerUUID}::text,'jobHandle',${jobHandle}::text,
                'templateSHA256',${"d".repeat(64)}::text),
              jsonb_build_object(
                'atespace',jsonb_build_object('attemptedAt',to_jsonb(now()),'value',${JSON.stringify({ metadata: { uid: atespaceUID } })}::text::jsonb),
                'policy',jsonb_build_object('attemptedAt',to_jsonb(now()),'value','{}'::jsonb),
                'template',jsonb_build_object('attemptedAt',to_jsonb(now()),'value',${JSON.stringify({ metadata: { uid: templateUID, version: "1" } })}::text::jsonb)))`;
          await sql`UPDATE kabiro.verification SET runtime_attempt_id=${attemptID} WHERE id=${verificationID}`;
          await sql`UPDATE kabiro.runtime_attempt SET state='starting',
            meta=meta || jsonb_build_object('computeWaitReason',${kind === "capacity-wait" ? "compute-capacity" : "accounting-incomplete"}::text)
            WHERE id=${attemptID}`;
        });
      }
      let claims = 0;
      let pauses = 0;
      let canClaim = true;
      idle = createIdleCompute(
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
            const [intent] = await database.client`SELECT state
              FROM kabiro.runtime_attempt WHERE id=${id}`;
            expect(intent).toEqual({ state: "pausing" });
            pauses++;
          },
        },
        1,
        1,
        60_000,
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
    } finally {
      await idle?.close();
      await database.client.end({ timeout: 2 });
      await host.dispose();
    }
  },
  15_000,
);

test.each([
  { kind: "workspace" as const, ageSeconds: 240, expectRetry: true },
  { kind: "staging" as const, ageSeconds: 240, expectRetry: true },
  { kind: "workspace" as const, ageSeconds: 60, expectRetry: false },
])(
  "idle sweep reconciles stalled pausing attempts only after 180s ($kind, age=$ageSeconds s)",
  async ({ kind, ageSeconds, expectRetry }) => {
    const processFixture = await kabiroProcess();
    const database = processFixture.connect();
    let idle: ReturnType<typeof createIdleCompute> | undefined;
    try {
      const owned = await fixture(undefined, undefined, database);
      let targetID = owned.attemptID;
      if (kind === "staging") {
        targetID = crypto.randomUUID();
        const stagingOwnerID = crypto.randomUUID();
        await database.client`INSERT INTO kabiro.runtime_attempt(
          id,project_id,isolated_owner_id,isolated_kind,generation,revision,state,created_by,updated_at,atespace,meta)
          VALUES(${targetID},${owned.projectID},${stagingOwnerID},'staging',1,${"a".repeat(40)},'pausing',${owned.userID},
            now() - make_interval(secs => ${ageSeconds}),${`fa-${targetID.replaceAll("-", "")}`},
            ${JSON.stringify({
              parentConnectorTokenHash: "b".repeat(64),
              createIntendedAt: new Date().toISOString(),
              actorName: `runtime-${targetID.replaceAll("-", "")}`,
              bindingIntent: {},
            })}::jsonb)`;
      } else {
        await database.client`UPDATE kabiro.runtime_attempt
          SET state='pausing', updated_at=now() - make_interval(secs => ${ageSeconds})
          WHERE id=${owned.attemptID}`;
      }
      const retried: string[] = [];
      idle = createIdleCompute(
        database,
        { claimIdle: () => false, releaseIdle: () => {} },
        {
          pause: async () => {},
          recoverAttempt: async (id) => {
            retried.push(id);
            await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${id}`;
          },
        },
        60_000,
        60_000,
      );
      await idle.sweep();
      expect(retried).toEqual(expectRetry ? [targetID] : []);
    } finally {
      await idle?.close();
      await database.client.end({ timeout: 2 });
      await processFixture.dispose();
    }
  },
  25_000,
);

test("preemptIdleAttemptForCapacity prioritizes idle personal > staging > ticket and protects busy sandboxes", async () => {
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const excludeID = crypto.randomUUID();

    // Add a personal workspace + ready attempt (Tier 1) and a staging ready attempt (Tier 2).
    // The fixture already provides an idle ticket workspace + ready attempt (owned.attemptID, Tier 3).
    const personalUserID = crypto.randomUUID();
    const personalWorkspaceID = crypto.randomUUID();
    const personalAttemptID = crypto.randomUUID();
    const stagingOwnerID = crypto.randomUUID();
    const stagingAttemptID = crypto.randomUUID();
    const metaFor = (id: string) =>
      JSON.stringify({
        parentConnectorTokenHash: "b".repeat(64),
        createIntendedAt: new Date().toISOString(),
        actorName: `runtime-${id.replaceAll("-", "")}`,
        bindingIntent: {},
      });

    await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
        VALUES(${personalUserID},'preempt-personal',${`${personalUserID}@preempt.test`},true)`;
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
        VALUES(${personalWorkspaceID},${owned.projectID},'personal',${personalUserID},'main',${"a".repeat(40)},${personalUserID})`;
    await database.client`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,created_by,updated_at,atespace,meta)
        VALUES(${personalAttemptID},${owned.projectID},${personalWorkspaceID},1,${"a".repeat(40)},'ready',${personalUserID},now(),${`fa-${personalAttemptID.replaceAll("-", "")}`},${metaFor(personalAttemptID)}::jsonb)`;
    await database.client`INSERT INTO kabiro.runtime_attempt(id,project_id,isolated_owner_id,isolated_kind,generation,revision,state,created_by,updated_at,atespace,meta)
        VALUES(${stagingAttemptID},${owned.projectID},${stagingOwnerID},'staging',1,${"a".repeat(40)},'ready',${owned.userID},now() - interval '5 minutes',${`fa-${stagingAttemptID.replaceAll("-", "")}`},${metaFor(stagingAttemptID)}::jsonb)`;
    // Make ticket attempt oldest to prove tier priority beats age.
    await database.client`UPDATE kabiro.runtime_attempt SET updated_at=now() - interval '10 minutes' WHERE id=${owned.attemptID}`;

    const paused: string[] = [];
    const controller = {
      async pause(id: string) {
        paused.push(id);
        await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${id}`;
      },
    };

    // Mark personal workspace busy with an active coding session prompt -> must skip to staging!
    const codingSessionID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.workspace_coding_session(id,workspace_id,runtime_attempt_id,opencode_session_id,state,active_prompt_id)
        VALUES(${codingSessionID},${personalWorkspaceID},${personalAttemptID},'oc-sess-1','working','prompt-1')`;

    expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(true);
    expect(paused).toEqual([stagingAttemptID]);

    // Now finish the personal coding session so personal becomes idle -> must pick personal before ticket!
    await database.client`UPDATE kabiro.workspace_coding_session SET state='idle',active_prompt_id=NULL WHERE id=${codingSessionID}`;
    expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(true);
    expect(paused).toEqual([stagingAttemptID, personalAttemptID]);

    // Now only ticket attempt remains. Mark ticket busy with an active verification -> must NOT preempt!
    const verificationID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,created_by)
        VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,'running',${owned.userID})`;
    expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(false);
    expect(paused).toEqual([stagingAttemptID, personalAttemptID]);

    // Finish verification, then mark active candidate_review -> still must NOT preempt!
    await database.client`UPDATE kabiro.verification SET state='succeeded' WHERE id=${verificationID}`;
    const reviewID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,state)
        VALUES(${reviewID},${verificationID},${owned.changeID},${"a".repeat(40)},${"a".repeat(40)},${owned.userID},'running')`;
    expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(false);

    // Complete candidate_review -> ticket is now idle and gets preempted!
    await database.client`UPDATE kabiro.candidate_review SET state='passed',completed_at=now() WHERE id=${reviewID}`;
    expect(await preemptIdleAttemptForCapacity(database, controller, excludeID)).toBe(true);
    expect(paused).toEqual([stagingAttemptID, personalAttemptID, owned.attemptID]);
  } finally {
    await database.client.end({ timeout: 2 });
    await processFixture.dispose();
  }
}, 30_000);

test.each([
  "disconnected",
  "staging-claim-rejected",
  "staging-delivering",
  "staging-promotion-starting",
  "rollback-clears-failure",
  "rollback-releases-on-flicker",
] as const)(
  "preemptIdleAttemptForCapacity enforces connector, staging promotion, and rollback safety: %s",
  async (scenario) => {
    const processFixture = await kabiroProcess();
    const database = processFixture.connect();
    try {
      const owned = await fixture(undefined, undefined, database);
      const excludeID = crypto.randomUUID();
      const stagingOwnerID = crypto.randomUUID();
      const stagingAttemptID = crypto.randomUUID();
      await database.client`INSERT INTO kabiro.runtime_attempt(
        id,project_id,isolated_owner_id,isolated_kind,generation,revision,state,created_by,updated_at,atespace,meta)
        VALUES(${stagingAttemptID},${owned.projectID},${stagingOwnerID},'staging',1,${"a".repeat(40)},'ready',${owned.userID},
          now() - interval '5 minutes',${`fa-${stagingAttemptID.replaceAll("-", "")}`},
          ${JSON.stringify({
            parentConnectorTokenHash: "b".repeat(64),
            createIntendedAt: new Date().toISOString(),
            actorName: `runtime-${stagingAttemptID.replaceAll("-", "")}`,
            bindingIntent: {},
          })}::jsonb)`;
      // Keep ticket attempt out of the way so we test the target candidate directly.
      if (scenario.startsWith("staging-")) {
        await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${owned.attemptID}`;
      } else {
        await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${stagingAttemptID}`;
      }

      if (scenario === "disconnected") {
        let claimCalls = 0;
        const result = await preemptIdleAttemptForCapacity(
          database,
          { pause: async () => {} },
          excludeID,
          {
            hub: {
              connected: () => false,
              claimIdle: () => {
                claimCalls++;
                return true;
              },
              releaseIdle: () => {},
            },
          },
        );
        expect(result).toBe(false);
        expect(claimCalls).toBe(0);
        return;
      }

      if (scenario === "staging-claim-rejected") {
        let claimCalls = 0;
        const result = await preemptIdleAttemptForCapacity(
          database,
          { pause: async () => {} },
          excludeID,
          {
            hub: {
              connected: () => true,
              claimIdle: (id) => {
                expect(id).toBe(stagingAttemptID);
                claimCalls++;
                return false;
              },
              releaseIdle: () => {},
            },
          },
        );
        expect(result).toBe(false);
        expect(claimCalls).toBe(1);
        return;
      }

      if (scenario === "staging-delivering" || scenario === "staging-promotion-starting") {
        if (scenario === "staging-delivering") {
          await database.client`UPDATE kabiro.change SET state='delivering' WHERE id=${owned.changeID}`;
        } else {
          await database.client`UPDATE kabiro.change
            SET staging_promotions = ${JSON.stringify([
              {
                id: crypto.randomUUID(),
                ordinal: 1,
                commitSha: "a".repeat(40),
                previousRuntimeAttemptId: null,
                replacementRuntimeAttemptId: stagingAttemptID,
                supersedesId: null,
                retryCommandId: null,
                state: "starting",
                lastError: null,
                activeKey: null,
                idempotencyKey: "promo-1",
                createdBy: owned.userID,
                requestedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                completedAt: null,
              },
            ])}::jsonb
            WHERE id=${owned.changeID}`;
        }
        expect(
          await preemptIdleAttemptForCapacity(database, { pause: async () => {} }, excludeID, {
            hub: {
              connected: () => true,
              claimIdle: () => true,
              releaseIdle: () => {},
            },
          }),
        ).toBe(false);
        return;
      }

      let connected = true;
      let released = 0;
      const result = await preemptIdleAttemptForCapacity(
        database,
        {
          async pause(id) {
            await database.client`UPDATE kabiro.runtime_attempt SET failure='transient pause error' WHERE id=${id}`;
            if (scenario === "rollback-releases-on-flicker") connected = false;
            throw new Error("transient pause error");
          },
        },
        excludeID,
        {
          hub: {
            connected: () => connected,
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
      if (scenario === "rollback-clears-failure") {
        expect(row).toEqual({ state: "ready", failure: null });
      } else {
        expect(row?.state).toBe("pausing");
      }
    } finally {
      await database.client.end({ timeout: 2 });
      await processFixture.dispose();
    }
  },
  30_000,
);
