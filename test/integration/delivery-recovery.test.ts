import { expect, test } from "bun:test";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { runtimeIdentity } from "#domain/runtime/identity";
import { createForgejoClient } from "#forge/forge";
import { createChangeController } from "../../apps/kabiro/src/change/controller";
import { deliveryViewSchema } from "../../apps/kabiro/src/delivery/contracts";
import { createDeliveryController } from "../../apps/kabiro/src/delivery/controller";
import { retryPromotion } from "../../apps/kabiro/src/delivery/promotion-retry";
import { retryVerificationBootstrap } from "../../apps/kabiro/src/delivery/verification-retry";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";

function rollbackRetryDatabase(database: ReturnType<typeof createDatabase>) {
  return {
    ...database,
    client: new Proxy(database.client, {
      get(target, property, receiver) {
        if (property === "begin")
          return (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
            target.begin(async (sql) => {
              await callback(sql);
              throw new Error("Owned retry transaction rollback");
            });
        return Reflect.get(target, property, receiver);
      },
    }),
  };
}

async function deliveryFixture() {
  const process = await kabiroProcess();
  const database = process.connect();
  let scope: Awaited<ReturnType<typeof candidateReviewFixture>> | undefined;
  let jobs: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  const controllers = new Set<ReturnType<typeof createDeliveryController>>();
  try {
    const owned = await candidateReviewFixture(undefined, database);
    scope = owned;
    const sha = owned.commit;
    await database.client`DELETE FROM kabiro.candidate_review WHERE id=${owned.reviewID}`;
    await database.client`DELETE FROM kabiro.verification WHERE id=${owned.verificationID}`;
    await database.client`UPDATE kabiro.project SET repository_url = 'https://owned-build.kabiro.invalid/owned/build.git'
      WHERE id = ${owned.projectID}`;
    jobs = await nativeJobsFixture(database, owned.projectID);
    const native = jobs;
    await database.client`INSERT INTO kabiro.operation(
      id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, result, created_by, completed_at)
      SELECT ${crypto.randomUUID()}, 'delivery.pull_request', 'change', id::text,
        'delivery.pull_request:' || ${crypto.randomUUID()}, NULL, 'succeeded',
        jsonb_build_object(
          'changeId', id::text, 'repositoryOwner', 'owned', 'repositoryName', 'build',
          'baseBranch', 'main', 'headBranch', branch_name, 'commitSha', ${sha}::text,
          'firstHeadSha', ${sha}::text, 'title', 'Owned', 'body', ''
        ),
        jsonb_build_object('number', 1, 'url', 'http://forge.invalid/pr/1'),
        created_by, now()
      FROM kabiro.change WHERE id = ${owned.changeID}`;
    let head = sha;
    let base = "a".repeat(40);
    let status = "failure";
    const forge = {
      ...createForgejoClient({ apiURL: "http://127.0.0.1:9/api/v1/", token: "owned-unused" }),
      getPullRequest: async () => ({
        number: 1,
        url: "http://forge.invalid/pr/1",
        headSha: head,
        merged: false,
        state: "open",
        baseBranch: "main",
        baseSha: base,
        headBranch: "kabiro/owned",
      }),
      getDefaultBranch: async () => ({ name: "main", headSha: base }),
      getFile: async () => "owned protected workflow",
      listActionRuns: async () => [
        {
          id: 1,
          workflowID: "kabiro-verification.yml",
          event: "pull_request",
          status,
          commitSha: head,
          url: "http://forge.invalid/run/1",
        },
      ],
      diagnoseVerification: async () => ({
        kind: "check-failed" as const,
        summary: "Owned checks failed at the exact candidate.",
        jobs: [
          {
            id: 8,
            attempt: 1,
            name: "Checks",
            step: 1,
            stepName: "test",
            output: "Owned regression assertion failed.",
          },
        ],
      }),
    };
    return {
      process,
      database,
      owned,
      native,
      controllers,
      sha,
      forge,
      async approvedMerge(state: "pending" | "succeeded" = "succeeded") {
        await database.client`INSERT INTO kabiro.verification(
          id,change_id,commit_sha,pull_request_number,state,action_run_id,created_by,completed_at)
          VALUES(${owned.verificationID},${owned.changeID},${sha},1,
            'succeeded',1,${owned.userID},now())`;
        await database.client`INSERT INTO kabiro.candidate_review(
          id,verification_id,change_id,commit_sha,base_sha,created_by)
          VALUES(${owned.reviewID},${owned.verificationID},${owned.changeID},${sha},
            ${"a".repeat(40)},${owned.userID})`;
        const turn = await owned.activeReview();
        await owned.turns.settle(
          turn.id,
          turn.ownerToken,
          "completed",
          "Exact candidate passed",
          async (sql) => {
            await sql`UPDATE kabiro.candidate_review SET state='passed',result=${JSON.stringify({
              verdict: "passed",
              summary: "Owned exact source observation",
              criteria: [{ criterion: 1, status: "passed", evidence: "Owned candidate checked" }],
              findings: [],
              ui: "not-applicable",
            })}::jsonb,completed_at=now() WHERE id=${owned.reviewID}`;
            await sql`UPDATE kabiro.change_agent_session SET state='committed'
            WHERE change_id=${owned.changeID}`;
          },
        );
        const approval = crypto.randomUUID();
        await database.client`INSERT INTO kabiro.delivery_approval(
          id,change_id,verification_id,candidate_review_id,commit_sha,approved_by)
          VALUES(${approval},${owned.changeID},${owned.verificationID},${owned.reviewID},${sha},${owned.userID})`;
        await database.client`INSERT INTO kabiro.operation(
          id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,result,created_by,completed_at)
          VALUES(${crypto.randomUUID()},'delivery.merge','change',${owned.changeID},
            ${`delivery.merge:${crypto.randomUUID()}`},
            ${state === "succeeded" ? null : `delivery.merge:${owned.changeID}`},
            ${state},
            jsonb_build_object(
              'changeId',${owned.changeID}::text,'commitSha',${sha}::text,'baseSha',${"a".repeat(40)}::text,
              'pullRequestNumber',1,'approvalId',${approval}::text,'deliveryPolicyId',NULL::text
            ),
            CASE WHEN ${state}='succeeded' THEN jsonb_build_object('mergeSha',${sha}::text) ELSE NULL END,
            ${owned.userID},
            CASE WHEN ${state}='succeeded' THEN now() ELSE NULL END)`;
        await database.client`UPDATE kabiro.change SET state='delivering' WHERE id=${owned.changeID}`;
      },
      setHead(value: string) {
        head = value;
      },
      setBase(value: string) {
        base = value;
      },
      setStatus(value: string) {
        status = value;
      },
      async close() {
        try {
          for (const controller of controllers) await controller.close();
          await native.close();
          await database.client.end({ timeout: 0 });
          await process.dispose();
        } finally {
          owned.restoreEnvironment();
        }
      },
    };
  } catch (cause) {
    try {
      await jobs?.close();
      await database.client.end({ timeout: 0 });
      await process.dispose();
    } finally {
      scope?.restoreEnvironment();
    }
    throw cause;
  }
}

test("failed Verification compute is visible while human editing fences reconciliation", async () => {
  const f = await deliveryFixture();
  const verificationID = crypto.randomUUID();
  const unavailable = async () => {
    throw new Error("Status reads must not start compute, inference or external mutations");
  };
  try {
    await f.database.client`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,result,created_by,completed_at)
      SELECT ${crypto.randomUUID()},'delivery.branch_create','change',id::text,
        'delivery.branch_create:' || ${crypto.randomUUID()},NULL,'succeeded',
        jsonb_build_object(
          'changeId',id::text,'repositoryOwner','owned','repositoryName','build',
          'branchName',branch_name,'startSha',base_sha,'attemptCount',1,'leaseGeneration',1,'reconcileAfter',NULL
        ),
        jsonb_build_object('observedHeadSha',base_sha),created_by,now()
      FROM kabiro.change WHERE id=${f.owned.changeID}`;
    await f.database.client`INSERT INTO kabiro.verification(
      id,change_id,commit_sha,pull_request_number,action_run_id,created_by,
      runner_uuid,runner_token,runner_job_handle)
      VALUES(${verificationID},${f.owned.changeID},${f.sha},1,1,
        ${f.owned.userID},${crypto.randomUUID()},'owned-unused','owned-startup-job')`;
    const attemptID = await f.native.startVerification(verificationID, f.owned.userID);
    await f.database
      .client`UPDATE kabiro.verification SET state='runner-starting' WHERE id=${verificationID}`;
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='failed',failure='no space left on device'
      WHERE id=${attemptID}`;
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.owned.userID},turn_id=NULL
      WHERE change_id=${f.owned.changeID}`;
    const config = {
      KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1",
      KABIRO_FORGEJO_TOKEN: "owned",
      KABIRO_FORGEJO_OWNER: "owned",
    };
    const previous = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]));
    let changes: ReturnType<typeof createChangeController>;
    try {
      Object.assign(process.env, config);
      changes = createChangeController(
        f.database,
        { stop: unavailable },
        undefined,
        undefined,
        f.forge,
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const delivery = createDeliveryController(
      f.database,
      {
        startVerification: unavailable,
        startStagingReplacement: unavailable,
        pause: unavailable,
        stop: unavailable,
      },
      { prompt: unavailable },
      unavailable,
      { client: f.forge, owner: "owned" },
    );
    f.controllers.add(delivery);
    const beforeReads = f.native.calls.length;
    for (const state of ["failed", "cleanup-failed", "stopped"] as const) {
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state WHERE id=${attemptID}`;
      expect(await delivery.get(f.owned.changeID)).toMatchObject({
        verificationState: "failed",
        verificationFailureKind: "execution-failed",
        verificationSummary: "no space left on device",
      });
      expect((await changes.get(f.owned.changeID))?.verificationState).toBe("failed");
      expect((await changes.list(f.owned.projectID, f.owned.userID))[0]?.verificationState).toBe(
        "failed",
      );
    }
    expect(f.native.calls).toHaveLength(beforeReads);
    // Only the explicit exact-job retry can select a successor. Reading the
    // human-owned checkout never cleans up, retries or rewrites the failed job.
    await f.native.stop(attemptID);
    await f.database.client`UPDATE kabiro.change_writer SET state='agent',user_id=NULL,
      turn_id=${f.owned.initial.id} WHERE change_id=${f.owned.changeID}`;
    await f.database.client`UPDATE kabiro.verification SET state='failed',completed_at=now(),
      diagnosis=${JSON.stringify({
        kind: "execution-failed",
        runtimeAttemptId: attemptID,
        summary: "no space left on device",
        jobs: [],
      })}::jsonb WHERE id=${verificationID}`;
    const commandID = crypto.randomUUID();
    const [beforeRetry] = await f.database
      .client`SELECT * FROM kabiro.verification WHERE id=${verificationID}`;
    if (!beforeRetry) throw new Error("Missing exact failed Verification");
    await expect(
      retryVerificationBootstrap(
        rollbackRetryDatabase(f.database),
        f.owned.changeID,
        f.owned.userID,
        commandID,
        verificationID,
        attemptID,
      ),
    ).rejects.toThrow("Owned retry transaction rollback");
    expect(
      (await f.database.client`SELECT * FROM kabiro.verification WHERE id=${verificationID}`)[0],
    ).toEqual(beforeRetry);
    expect(
      await f.database
        .client`SELECT id FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${commandID}`,
    ).toHaveLength(0);
    await retryVerificationBootstrap(
      f.database,
      f.owned.changeID,
      f.owned.userID,
      commandID,
      verificationID,
      attemptID,
    );
    const [reset] = await f.database
      .client`SELECT * FROM kabiro.verification WHERE id=${verificationID}`;
    expect(reset).toMatchObject({
      state: "pending",
      runtime_attempt_id: null,
      runner_uuid: null,
      runner_token: null,
      summary: null,
      diagnosis: null,
      completed_at: null,
    });
    for (const field of [
      "id",
      "change_id",
      "commit_sha",
      "action_run_id",
      "action_run_url",
      "workflow_id",
      "pull_request_number",
      "runner_id",
      "runner_job_handle",
      "repair_prompted_at",
      "created_by",
      "created_at",
    ])
      expect(reset?.[field]).toEqual(beforeRetry[field]);
    const [receipt] = await f.database
      .client`SELECT actor_id,payload->'input' AS input,payload->'result' AS result
        FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${commandID}`;
    expect(receipt).toMatchObject({
      actor_id: f.owned.userID,
      input: { changeID: f.owned.changeID, verificationID, runtimeAttemptID: attemptID },
      result: {
        verificationID,
        runtimeAttemptID: attemptID,
        actionRunID: "1",
        state: "failed",
        diagnosis: beforeRetry["diagnosis"],
      },
    });
    expect(
      await retryVerificationBootstrap(
        f.database,
        f.owned.changeID,
        f.owned.userID,
        commandID,
        verificationID,
        attemptID,
      ),
    ).toBe(false);
    await expect(
      retryVerificationBootstrap(
        f.database,
        f.owned.changeID,
        f.owned.userID,
        commandID,
        verificationID,
        crypto.randomUUID(),
      ),
    ).rejects.toThrow("Checks retry changed target");
    await f.database.client`UPDATE kabiro.verification SET runner_uuid=${crypto.randomUUID()},
      runner_token='owned-retry-token' WHERE id=${verificationID}`;
    const replacementID = await f.native.startVerification(verificationID, f.owned.userID);
    expect(replacementID).toBe(runtimeIdentity(verificationID, 2).attemptID);
    await f.database
      .client`UPDATE kabiro.verification SET state='runner-starting' WHERE id=${verificationID}`;
    await f.database.client`UPDATE kabiro.change_writer SET state='human',user_id=${f.owned.userID},
      turn_id=NULL WHERE change_id=${f.owned.changeID}`;
    const afterRetry = f.native.calls.length;
    expect(await delivery.get(f.owned.changeID)).toMatchObject({
      verificationState: "runner-starting",
      verificationSummary: null,
      verificationFailureKind: null,
      verificationPreparationFailure: null,
    });
    expect((await changes.get(f.owned.changeID))?.verificationState).toBe("runner-starting");
    const deliveryRead = async () => deliveryViewSchema.parse(await delivery.get(f.owned.changeID));
    // A predecessor's wait never describes the current exact Verification Attempt.
    await f.database.client`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,state,payload)
      VALUES(${crypto.randomUUID()},'runtime.compute_wait','runtime_attempt',${attemptID},
        ${`runtime.compute_wait:${attemptID}`},'waiting',jsonb_build_object('reason','compute-capacity'))`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database.client`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,state,payload)
      VALUES(${crypto.randomUUID()},'runtime.compute_wait','runtime_attempt',${replacementID},
        ${`runtime.compute_wait:${replacementID}`},'waiting',jsonb_build_object('reason','compute-capacity'))`;
    // Taking over editing makes an automatic check wait inactive.
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database.client`UPDATE kabiro.change_writer SET state='agent',user_id=NULL,
      turn_id=${f.owned.initial.id} WHERE change_id=${f.owned.changeID}`;
    for (const state of ["pending", "runner-starting"] as const) {
      await f.database
        .client`UPDATE kabiro.verification SET state=${state}::kabiro.verification_state WHERE id=${verificationID}`;
      expect(await deliveryRead()).toMatchObject({
        verificationId: verificationID,
        verificationState: state,
        verificationComputeWait: true,
        verificationPreparationFailure: undefined,
        verificationFailureKind: undefined,
        verificationSummary: undefined,
        checksStopId: undefined,
        checksRetryAttemptId: undefined,
        approvedAt: undefined,
      });
    }
    // A capacity-only wait promises continuation only while its commissioning
    // principal still has current account and Project authority.
    await f.database.client`DELETE FROM kabiro.project_membership
      WHERE project_id=${f.owned.projectID} AND user_id=${f.owned.userID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${f.owned.userID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(true);
    await f.database.client`UPDATE kabiro.account_access SET disabled_at=now()
      WHERE user_id=${f.owned.userID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`UPDATE kabiro.account_access SET disabled_at=NULL,directory_disabled_at=now()
      WHERE user_id=${f.owned.userID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database.client`UPDATE kabiro.account_access SET directory_disabled_at=NULL
      WHERE user_id=${f.owned.userID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(true);
    await f.database
      .client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${f.owned.userID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${f.owned.projectID},${f.owned.userID},'developer',${f.owned.userID})`;
    expect((await deliveryRead()).verificationComputeWait).toBe(true);
    // A retained wait row cannot promise a fresh start after readiness.
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET ready_at=now() WHERE id=${replacementID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET ready_at=NULL WHERE id=${replacementID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(true);
    // Read projection only. Stop, cancellation and inactive work do not promise an automatic start.
    const checksStopID = crypto.randomUUID();
    await f.database
      .client`UPDATE kabiro.change_agent_session SET state='stopped',stop_pending=true,stop_id=${checksStopID}
      WHERE change_id=${f.owned.changeID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`UPDATE kabiro.change_agent_session SET stop_pending=false WHERE change_id=${f.owned.changeID}`;
    expect(await deliveryRead()).toMatchObject({
      verificationComputeWait: false,
      checksStopId: checksStopID,
    });
    await f.database.client`UPDATE kabiro.change_agent_session SET state='committed',stop_id=NULL
      WHERE change_id=${f.owned.changeID}`;
    await f.database
      .client`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.owned.changeID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`UPDATE kabiro.change SET cancel_requested_at=NULL,state='failed' WHERE id=${f.owned.changeID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database.client`UPDATE kabiro.change SET state='active' WHERE id=${f.owned.changeID}`;
    await f.database.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${f.owned.ticketID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database.client`UPDATE kabiro.ticket SET trashed_at=NULL WHERE id=${f.owned.ticketID}`;
    await f.database.client`UPDATE kabiro.operation
      SET payload=jsonb_set(payload,'{reason}',to_jsonb('accounting-incomplete'::text))
      WHERE kind='runtime.compute_wait' AND scope_type='runtime_attempt' AND scope_id=${replacementID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database.client`UPDATE kabiro.operation
      SET payload=jsonb_set(payload,'{reason}',to_jsonb('compute-capacity'::text))
      WHERE kind='runtime.compute_wait' AND scope_type='runtime_attempt' AND scope_id=${replacementID}`;
    for (const state of ["running", "cancelled", "succeeded"] as const) {
      await f.database
        .client`UPDATE kabiro.verification SET state=${state}::kabiro.verification_state,
        completed_at=CASE WHEN ${state !== "running"} THEN now() END WHERE id=${verificationID}`;
      expect((await deliveryRead()).verificationComputeWait).toBe(false);
    }
    await f.database
      .client`UPDATE kabiro.verification SET state='runner-starting',completed_at=NULL WHERE id=${verificationID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(true);
    for (const state of ["failed", "cleanup-failed", "stopped"] as const) {
      await f.database.client`UPDATE kabiro.runtime_attempt
        SET state=${state}::kabiro.runtime_attempt_state,failure='Check environment could not start'
        WHERE id=${replacementID}`;
      expect(await deliveryRead()).toMatchObject({
        verificationState: "failed",
        verificationComputeWait: false,
        verificationFailureKind: "execution-failed",
        verificationSummary: "Check environment could not start",
      });
    }
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='starting',failure=NULL
      WHERE id=${replacementID}`;
    const preparationIssue = "Native WorkerPool capacity refused preparation before dispatch";
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET failure=${preparationIssue} WHERE id=${replacementID}`;
    expect(await delivery.get(f.owned.changeID)).toMatchObject({
      verificationState: "runner-starting",
      verificationFailureKind: null,
      verificationPreparationFailure: preparationIssue,
      verificationComputeWait: false,
    });
    // Historical diagnostics must not override actual readiness or check outcomes.
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacementID}`;
    expect(await delivery.get(f.owned.changeID)).toMatchObject({
      verificationState: "runner-starting",
      verificationPreparationFailure: null,
      verificationComputeWait: false,
    });
    // A native check result remains authoritative even if cleanup later fails.
    await f.database
      .client`UPDATE kabiro.verification SET state='succeeded',summary='Exact checks passed',completed_at=now() WHERE id=${verificationID}`;
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='cleanup-failed',failure='cleanup failed' WHERE id=${replacementID}`;
    expect(await delivery.get(f.owned.changeID)).toMatchObject({
      verificationState: "succeeded",
      verificationSummary: "Exact checks passed",
      verificationFailureKind: null,
      verificationComputeWait: false,
    });
    expect((await changes.get(f.owned.changeID))?.verificationState).toBe("succeeded");
    expect((await changes.list(f.owned.projectID, f.owned.userID))[0]?.verificationState).toBe(
      "succeeded",
    );
    // Test the independent read-projection fences before final Stop. This exact
    // Attempt can never clear Stop to resume the later projection scenarios.
    await f.database.client`UPDATE kabiro.verification
      SET state='runner-starting',summary=NULL,completed_at=NULL WHERE id=${verificationID}`;
    await f.database.client`UPDATE kabiro.runtime_attempt
      SET state='starting',failure=NULL,ready_at=NULL WHERE id=${replacementID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(true);
    await f.database.client`UPDATE kabiro.runtime_attempt
      SET state='stopping',stop_intended_at=now() WHERE id=${replacementID}`;
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    const [finalStop] = await f.database.client`
      SELECT state,stop_intended_at::text FROM kabiro.runtime_attempt WHERE id=${replacementID}`;
    expect(finalStop?.["state"]).toBe("stopping");
    await expect(
      f.database.client`UPDATE kabiro.runtime_attempt SET stop_intended_at=NULL
        WHERE id=${replacementID}`.execute(),
    ).rejects.toThrow("Final Stop intent cannot be cleared or reopen execution");
    await expect(
      f.database.client`UPDATE kabiro.runtime_attempt SET state='starting'
        WHERE id=${replacementID}`.execute(),
    ).rejects.toThrow("Final Stop intent cannot be cleared or reopen execution");
    expect(
      (
        await f.database.client`
          SELECT state,stop_intended_at::text FROM kabiro.runtime_attempt WHERE id=${replacementID}`
      )[0],
    ).toEqual(finalStop);
    expect((await deliveryRead()).verificationComputeWait).toBe(false);
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.owned.userID},turn_id=NULL
      WHERE change_id=${f.owned.changeID}`;
    const [writer] = await f.database
      .client`SELECT state,user_id FROM kabiro.change_writer WHERE change_id=${f.owned.changeID}`;
    expect(writer).toEqual({ state: "human", user_id: f.owned.userID });
    const [original] = await f.database
      .client`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
    expect(original).toEqual({ state: "stopped", failure: "no space left on device" });
    expect(
      await f.database
        .client`SELECT id FROM kabiro.runtime_attempt WHERE verification_id=${verificationID}`,
    ).toHaveLength(2);
    expect(
      await f.database
        .client`SELECT id FROM kabiro.delivery_approval WHERE change_id=${f.owned.changeID}`,
    ).toHaveLength(0);
    expect(f.native.calls).toHaveLength(afterRetry);
  } finally {
    await f.close();
  }
}, 180_000);

test("failed exact Verification requests one bounded repair on the same Change", async () => {
  const f = await deliveryFixture();
  const prompts: Array<{
    changeID: string;
    text: string;
    userID: string;
    commandID: string;
    repair: boolean | undefined;
  }> = [];
  try {
    const controller = createDeliveryController(
      f.database,
      {
        startVerification: async () => {
          throw new Error("Completed failed run must not start compute");
        },
        startStagingReplacement: async () => null,
        pause: async () => {
          throw new Error("Failed Verification must not pause Coding compute");
        },
        stop: async () => null,
      },
      {
        prompt: async (changeID, text, userID, commandID, repair) => {
          prompts.push({ changeID, text, userID, commandID, repair });
        },
      },
      async () => {},
      { client: f.forge, owner: "owned" },
    );
    f.controllers.add(controller);
    await controller.reconcile(f.owned.changeID);
    await controller.reconcile(f.owned.changeID);
    const [verification] = await f.database.client<
      { id: string; state: string; sha: string; repaired: boolean }[]
    >`
      SELECT id, state, commit_sha AS sha, repair_prompted_at IS NOT NULL AS repaired
      FROM kabiro.verification WHERE change_id = ${f.owned.changeID}`;
    expect(verification).toMatchObject({ state: "failed", sha: f.sha, repaired: true });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      changeID: f.owned.changeID,
      userID: f.owned.userID,
      commandID: verification?.id,
      repair: true,
    });
    expect(prompts[0]?.text).toContain(f.sha.slice(0, 12));
    expect(prompts[0]?.text).toContain("without committing or pushing");
    expect(
      await f.database
        .client`SELECT id FROM kabiro.delivery_approval WHERE change_id = ${f.owned.changeID}`,
    ).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 60_000);

test.each(["failure", "success"] as const)(
  "exact %s Verification waits for compute cleanup and runner revocation before its handoff",
  async (status) => {
    const f = await deliveryFixture();
    const verificationID = crypto.randomUUID();
    const repairs: string[] = [];
    const reviews: string[] = [];
    const stops: string[] = [];
    let runnerRevoked = false;
    try {
      f.setStatus(status);
      await f.database.client`INSERT INTO kabiro.verification(
        id,change_id,commit_sha,pull_request_number,action_run_id,created_by,
        runner_id,runner_uuid,runner_token,runner_job_handle)
        VALUES(${verificationID},${f.owned.changeID},${f.sha},1,1,
          ${f.owned.userID},27,${crypto.randomUUID()},'owned-unused','owned-cleanup-job')`;
      const attemptID = await f.native.startVerification(verificationID, f.owned.userID);
      await f.database.client`UPDATE kabiro.verification SET state='running'
        WHERE id=${verificationID}`;
      const controller = createDeliveryController(
        f.database,
        {
          startVerification: async () => {
            throw new Error("Completed checks must not commission more compute");
          },
          startStagingReplacement: async () => null,
          pause: async () => {
            throw new Error("Verification handoff must not pause Coding compute");
          },
          stop: async (id) => {
            stops.push(id);
            await f.database.client`UPDATE kabiro.runtime_attempt
              SET stop_intended_at=COALESCE(stop_intended_at,now()),state='stopping'
              WHERE id=${id}`;
            return null;
          },
        },
        {
          prompt: async (_changeID, _text, _userID, commandID) => {
            repairs.push(commandID);
          },
          review: async (_changeID, reviewID) => {
            reviews.push(reviewID);
          },
        },
        async () => {},
        {
          client: {
            ...f.forge,
            deleteRunner: async () => {
              if (!runnerRevoked) throw new Error("Owned runner revocation is unconfirmed");
            },
            observeVerification: async () => ({
              status: "success",
              complete: false,
              jobs: [],
              changes: null,
            }),
          } as unknown as ReturnType<typeof createForgejoClient>,
          owner: "owned",
        },
      );
      f.controllers.add(controller);
      try {
        for (const state of ["ready", "stop-intended", "stopping", "cleanup-failed"] as const) {
          if (state === "stop-intended" || state === "cleanup-failed") {
            // These formerly seeded states would reopen an irreversibly
            // stopping Attempt. Reject them at the DB, not at later handoff.
            await expect(
              f.database.client`UPDATE kabiro.runtime_attempt SET state=${state}
                WHERE id=${attemptID}`.execute(),
            ).rejects.toThrow("Final Stop intent cannot be cleared or reopen execution");
            if (state === "cleanup-failed")
              await f.database.client`UPDATE kabiro.runtime_attempt
                SET failure='Owned cleanup unconfirmed' WHERE id=${attemptID}`;
          } else {
            await f.database.client`UPDATE kabiro.runtime_attempt SET state=${state}
              WHERE id=${attemptID}`;
          }
          await controller.reconcile(f.owned.changeID);
          expect(repairs).toEqual([]);
          expect(reviews).toEqual([]);
          expect(
            await f.database.client`SELECT id FROM kabiro.verification
              WHERE id=${verificationID} AND state=${status === "success" ? "succeeded" : "failed"}
                AND repair_prompted_at IS NULL AND runner_id=27`,
          ).toHaveLength(1);
        }
        await f.database.client`UPDATE kabiro.runtime_attempt SET state='stopped'
          WHERE id=${attemptID}`;
        await controller.reconcile(f.owned.changeID);
        expect(repairs).toEqual([]);
        expect(reviews).toEqual([]);
        runnerRevoked = true;
        await controller.reconcile(f.owned.changeID);
        expect(repairs).toEqual([]);
        expect(reviews).toEqual([]);
        expect(
          await f.database.client`SELECT id FROM kabiro.runtime_attempt
          WHERE id=${attemptID} AND atespace IS NOT NULL AND deleted_at IS NULL`,
        ).toHaveLength(1);
        await f.native.stop(attemptID);
        await controller.reconcile(f.owned.changeID);
        if (status === "failure") await controller.reconcile(f.owned.changeID);
        expect(repairs).toEqual(status === "failure" ? [verificationID] : []);
        expect(reviews).toHaveLength(status === "success" ? 1 : 0);
        expect(stops).toEqual([attemptID]);
      } finally {
        await controller.close();
      }
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.each(["head", "base"] as const)(
  "exact human delivery rejects moving %s",
  async (moved) => {
    const f = await deliveryFixture();
    try {
      f.setStatus("success");
      const controller = createDeliveryController(
        f.database,
        {
          startVerification: async () => null,
          startStagingReplacement: async () => null,
          pause: async () => {
            throw new Error("A moving candidate must not pause Coding compute");
          },
          stop: async () => null,
        },
        {
          prompt: async () => {
            throw new Error("Green run must not repair");
          },
        },
        async () => {},
        { client: f.forge, owner: "owned" },
      );
      f.controllers.add(controller);
      await controller.reconcile(f.owned.changeID);
      if (moved === "head") f.setHead("e".repeat(40));
      else f.setBase("e".repeat(40));
      await expect(controller.approve(f.owned.changeID, f.owned.userID)).rejects.toThrow(
        "Current commit is not eligible for delivery",
      );
      expect(
        await f.database
          .client`SELECT id FROM kabiro.delivery_approval WHERE change_id = ${f.owned.changeID}`,
      ).toHaveLength(0);
      expect(
        await f.database
          .client`SELECT id FROM kabiro.operation WHERE kind='delivery.merge' AND scope_type='change' AND scope_id = ${f.owned.changeID}`,
      ).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.each(["pending", "succeeded"] as const)(
  "first Delivery creates one Promotion without a previous Staging after a %s merge",
  async (state) => {
    const f = await deliveryFixture();
    try {
      await f.approvedMerge(state);
      if (state === "succeeded") f.setBase(f.sha);
      const merges: string[] = [];
      const starts: string[] = [];
      const controller = createDeliveryController(
        f.database,
        {
          startVerification: async () => null,
          startStagingReplacement: async (id, userID) => {
            starts.push(id);
            await f.native.startStaging(userID, id);
            return null;
          },
          pause: async () => {
            throw new Error("Starting Promotion must not pause Coding before readiness");
          },
          stop: async () => null,
        },
        { prompt: async () => null },
        async () => {},
        {
          client: {
            ...f.forge,
            mergeFastForward: async (_repository, _number, commit) => {
              merges.push(commit);
              f.setBase(commit);
              return { name: "main", headSha: commit };
            },
          },
          owner: "owned",
        },
      );
      f.controllers.add(controller);
      expect(
        await f.database.client`SELECT scope_id AS project_id FROM kabiro.operation
          WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id=${f.owned.projectID}`,
      ).toHaveLength(0);
      await controller.reconcile(f.owned.changeID);
      const promotions = await f.database.client`
        SELECT id,payload->>'commitSha' AS commit_sha,
          payload->>'previousRuntimeAttemptId' AS previous_runtime_attempt_id,
          payload->>'replacementRuntimeAttemptId' AS replacement_runtime_attempt_id,
          state,(payload->>'ordinal')::integer AS ordinal
        FROM kabiro.operation
        WHERE kind='delivery.promotion' AND scope_type='change' AND scope_id=${f.owned.changeID}`;
      expect(promotions).toHaveLength(1);
      expect(promotions[0]).toMatchObject({
        commit_sha: f.sha,
        previous_runtime_attempt_id: null,
        state: "starting",
        ordinal: 1,
      });
      expect(promotions[0]?.["replacement_runtime_attempt_id"]).toBeString();
      expect(starts).toEqual([promotions[0]?.["id"]]);
      expect(merges).toEqual(state === "pending" ? [f.sha] : []);
      const savedMerge = await f.database.client`
        SELECT * FROM kabiro.operation
        WHERE kind='delivery.merge' AND scope_type='change' AND scope_id=${f.owned.changeID}`;
      await controller.reconcile(f.owned.changeID);
      expect(
        await f.database.client`SELECT id FROM kabiro.operation
          WHERE kind='delivery.promotion' AND scope_type='change' AND scope_id=${f.owned.changeID}`,
      ).toHaveLength(1);
      expect(starts).toEqual([promotions[0]?.["id"]]);
      expect(
        await f.database.client`SELECT * FROM kabiro.operation
          WHERE kind='delivery.merge' AND scope_type='change' AND scope_id=${f.owned.changeID}`,
      ).toEqual(savedMerge);
      const [preview] = await f.database.client`
        SELECT payload->>'revision' AS revision,payload->>'runtimeAttemptId' AS runtime_attempt_id
        FROM kabiro.operation
        WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id=${f.owned.projectID}`;
      expect(preview).toEqual({ revision: f.sha, runtime_attempt_id: null });
    } finally {
      await f.close();
    }
  },
  60_000,
);

test("promotion retains the healthy Staging while starting, then retries only owned cleanup", async () => {
  const f = await deliveryFixture();
  try {
    await f.database
      .client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,state,payload)
      VALUES(${crypto.randomUUID()},'delivery.staging_preview','project',${f.owned.projectID},
        ${`delivery.staging_preview:${f.owned.projectID}`},'pending',
        ${JSON.stringify({ projectId: f.owned.projectID, revision: "a".repeat(40), runtimeAttemptId: null })}::jsonb)`;
    const previous = await f.native.startStaging(f.owned.userID);
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${previous}`;
    await f.approvedMerge();
    const promotion = crypto.randomUUID();
    await f.database.client`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,created_by)
      VALUES(${promotion},'delivery.promotion','change',${f.owned.changeID},
        ${`delivery.promotion:${f.owned.changeID}:1`},${`delivery.promotion:${f.owned.projectID}`},'pending',
        jsonb_build_object(
          'changeId',${f.owned.changeID}::text,'projectId',${f.owned.projectID}::text,
          'commitSha',${f.sha}::text,'previousRuntimeAttemptId',${previous}::text,
          'replacementRuntimeAttemptId',NULL::text,'ordinal',1,
          'supersedesId',NULL::text,'retryCommandId',NULL::text
        ),${f.owned.userID})`;
    const replacement = await f.native.startStaging(f.owned.userID, promotion);
    const stopped: string[] = [];
    const paused: string[] = [];
    const retired: string[] = [];
    let failed = false;
    const controller = createDeliveryController(
      f.database,
      {
        startVerification: async () => null,
        startStagingReplacement: async () => null,
        pause: async (id) => {
          expect(id).toBe(f.owned.attemptID);
          paused.push(id);
          return null;
        },
        stop: async (id) => {
          expect(id).not.toBe(f.owned.attemptID);
          stopped.push(id);
          if (!failed) {
            failed = true;
            throw new Error("Owned cleanup response lost");
          }
          await f.native.stop(id);
          return null;
        },
      },
      { prompt: async () => null },
      async (id) => {
        retired.push(id);
      },
      {
        client: f.forge,
        owner: "owned",
      },
    );
    f.controllers.add(controller);
    await controller.reconcile(f.owned.changeID);
    const [before] = await f.database.client<
      { id: string }[]
    >`SELECT payload->>'runtimeAttemptId' AS id FROM kabiro.operation WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id = ${f.owned.projectID}`;
    expect(before?.id).toBe(previous);
    expect(stopped).toEqual([]);
    expect(paused).toEqual([]);
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state = 'ready' WHERE id = ${replacement}`;
    await controller.reconcile(f.owned.changeID);
    const [switched] = await f.database.client<
      { id: string; sha: string }[]
    >`SELECT payload->>'runtimeAttemptId' AS id, payload->>'revision' AS sha FROM kabiro.operation WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id = ${f.owned.projectID}`;
    expect(switched).toEqual({ id: replacement, sha: f.sha });
    expect((await controller.get(f.owned.changeID))?.["cleanupError"]).toBe(
      "Owned cleanup response lost",
    );
    await controller.reconcile(f.owned.changeID);
    expect((await controller.get(f.owned.changeID))?.["cleanupError"]).toBeNull();
    expect(stopped).toEqual([previous, previous]);
    expect(paused).toEqual([f.owned.attemptID]);
    expect(stopped).not.toContain(replacement);
    expect(retired).toEqual([f.owned.changeID]);
    const [deleted] = await f.database.client`
      SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt
      WHERE id=${previous}`;
    expect(deleted).toEqual({ confirmed: true });
  } finally {
    await f.close();
  }
}, 60_000);

test("failed Promotion retry preserves its original attempt and admits one new exact-commit Start", async () => {
  const f = await deliveryFixture();
  try {
    const promotion = crypto.randomUUID();
    const command = crypto.randomUUID();
    const replacement = runtimeIdentity(command, 1).attemptID;
    await f.database
      .client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,state,payload)
      VALUES(${crypto.randomUUID()},'delivery.staging_preview','project',${f.owned.projectID},
        ${`delivery.staging_preview:${f.owned.projectID}`},'pending',
        ${JSON.stringify({ projectId: f.owned.projectID, revision: "a".repeat(40), runtimeAttemptId: null })}::jsonb)`;
    const previous = await f.native.startStaging(f.owned.userID);
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${previous}`;
    await f.approvedMerge();
    await f.database.client`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,created_by)
      VALUES(${promotion},'delivery.promotion','change',${f.owned.changeID},
        ${`delivery.promotion:${f.owned.changeID}:1`},${`delivery.promotion:${f.owned.projectID}`},'pending',
        jsonb_build_object(
          'changeId',${f.owned.changeID}::text,'projectId',${f.owned.projectID}::text,
          'commitSha',${f.sha}::text,'previousRuntimeAttemptId',${previous}::text,
          'replacementRuntimeAttemptId',NULL::text,'ordinal',1,
          'supersedesId',NULL::text,'retryCommandId',NULL::text
        ),${f.owned.userID})`;
    const failed = await f.native.startStaging(f.owned.userID, promotion);
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='failed',
      failure='missing Main-Preview configuration' WHERE id=${failed}`;
    await f.database.client`UPDATE kabiro.operation SET state='failed',active_key=NULL,
      error='Replacement Staging failed before readiness',completed_at=now() WHERE id=${promotion}`;
    const [original] = await f.database
      .client`SELECT * FROM kabiro.operation WHERE id=${promotion}`;
    if (!original) throw new Error("Missing original failed Promotion fixture");
    const starts: string[] = [];
    const stops: string[] = [];
    const pauses: string[] = [];
    const controller = createDeliveryController(
      f.database,
      {
        startVerification: async () => {
          throw new Error("Retry must not repeat Verification");
        },
        startStagingReplacement: async (id, userID) => {
          const [intent] = await f.database.client`SELECT payload->>'commitSha' AS commit_sha,
            payload->>'previousRuntimeAttemptId' AS previous_runtime_attempt_id
            FROM kabiro.operation WHERE id=${id} AND kind='delivery.promotion'`;
          expect(intent).toMatchObject({
            commit_sha: f.sha,
            previous_runtime_attempt_id: previous,
          });
          const [receipt] = await f.database
            .client`SELECT actor_id,payload->'input' AS input,payload->'result' AS result
              FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${id}`;
          expect(receipt).toMatchObject({
            actor_id: f.owned.userID,
            input: { changeID: f.owned.changeID, promotionID: promotion },
            result: { promotionID: id },
          });
          starts.push(id);
          expect(await f.native.startStaging(userID, id)).toBe(replacement);
          return null;
        },
        pause: async (id) => {
          expect(id).toBe(f.owned.attemptID);
          pauses.push(id);
          return null;
        },
        stop: async (id) => {
          expect(id).not.toBe(f.owned.attemptID);
          stops.push(id);
          await f.native.stop(id);
          return null;
        },
      },
      {
        prompt: async () => {
          throw new Error("Retry must not repeat Coding or Review");
        },
      },
      async () => {},
      { client: f.forge, owner: "owned" },
    );
    f.controllers.add(controller);
    expect(typeof controller.retryPromotion).toBe("function");
    for (const state of ["starting", "ready", "pausing", "stopping", "cleanup-failed"]) {
      await f.database.client`UPDATE kabiro.runtime_attempt
        SET state=${state}::kabiro.runtime_attempt_state WHERE id=${failed}`;
      await expect(
        controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion),
      ).rejects.toThrow("cleanup are confirmed");
    }
    // A terminal product state alone cannot confirm original Actor deletion.
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${failed}`;
    await expect(
      controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion),
    ).rejects.toThrow("cleanup are confirmed");
    await f.native.stop(failed);
    await f.database.client`UPDATE kabiro.operation
      SET state='attached', payload=jsonb_set(payload,'{runtimeAttemptId}',to_jsonb(${failed}::text)), updated_at=now()
      WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id=${f.owned.projectID}`;
    await expect(
      controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion),
    ).rejects.toThrow("Main Preview changed");
    await f.database.client`UPDATE kabiro.operation
      SET state='attached', payload=jsonb_set(payload,'{runtimeAttemptId}',to_jsonb(${previous}::text)), updated_at=now()
      WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id=${f.owned.projectID}`;
    f.setBase("e".repeat(40));
    await expect(
      controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion),
    ).rejects.toThrow("default branch");
    expect(starts).toEqual([]);
    f.setBase(f.sha);
    await expect(
      retryPromotion(
        rollbackRetryDatabase(f.database),
        f.owned.changeID,
        f.owned.userID,
        command,
        promotion,
        async () => f.sha,
      ),
    ).rejects.toThrow("Owned retry transaction rollback");
    expect(
      await f.database
        .client`SELECT id FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${command}`,
    ).toHaveLength(0);
    expect(
      await f.database
        .client`SELECT id FROM kabiro.operation WHERE id=${command} AND kind='delivery.promotion'`,
    ).toHaveLength(0);
    expect(
      (await f.database.client`SELECT * FROM kabiro.operation WHERE id=${promotion}`)[0],
    ).toEqual(original);
    expect(starts).toEqual([]);
    await Promise.all([
      controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion),
      controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion),
    ]);
    await controller.reconcile(f.owned.changeID);
    await eventually(
      () => controller.get(f.owned.changeID),
      (row) => row?.["promotionState"] === "starting",
      "The explicit native Promotion retry did not retain its replacement",
    );
    expect(starts).toEqual([command]);
    expect((await controller.get(f.owned.changeID))?.["promotionId"]).toBe(command);
    expect((await controller.get(f.owned.changeID))?.["promotionState"]).toBe("starting");
    expect(
      (await f.database.client`SELECT * FROM kabiro.operation WHERE id=${promotion}`)[0],
    ).toEqual(original);
    expect(
      (
        await f.database
          .client`SELECT payload->>'runtimeAttemptId' AS runtime_attempt_id FROM kabiro.operation
      WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id=${f.owned.projectID}`
      )[0]?.["runtime_attempt_id"],
    ).toBe(previous);
    expect(stops).toEqual([]);
    expect(pauses).toEqual([]);
    await controller.retryPromotion(f.owned.changeID, f.owned.userID, command, promotion);
    expect(starts).toEqual([command]);
    await expect(
      controller.retryPromotion(f.owned.changeID, f.owned.userID, crypto.randomUUID(), promotion),
    ).rejects.toThrow("Promotion changed");
    await expect(
      controller.retryPromotion(f.owned.changeID, f.owned.userID, command, command),
    ).rejects.toThrow("retry changed target");
    const resetOriginal = async () => {
      await f.database
        .client`UPDATE kabiro.operation SET state='pending',active_key=${`delivery.promotion:${f.owned.projectID}`},completed_at=NULL
        WHERE id=${promotion}`;
    };
    await expect(resetOriginal()).rejects.toThrow("operation_active_key_key");
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacement}`;
    await controller.reconcile(f.owned.changeID);
    expect((await controller.get(f.owned.changeID))?.["promotionState"]).toBe("succeeded");
    expect(
      (
        await f.database
          .client`SELECT payload->>'runtimeAttemptId' AS runtime_attempt_id FROM kabiro.operation
      WHERE kind='delivery.staging_preview' AND scope_type='project' AND scope_id=${f.owned.projectID}`
      )[0]?.["runtime_attempt_id"],
    ).toBe(replacement);
    expect(stops).not.toContain(failed);
    expect(stops).toEqual([previous]);
    expect(pauses).toEqual([f.owned.attemptID]);
    expect(
      (await f.database.client`SELECT * FROM kabiro.operation WHERE id=${promotion}`)[0],
    ).toEqual(original);
    expect([
      ...(await f.database
        .client`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${failed}`),
    ]).toMatchObject([{ state: "stopped", failure: "missing Main-Preview configuration" }]);
  } finally {
    await f.close();
  }
}, 60_000);
