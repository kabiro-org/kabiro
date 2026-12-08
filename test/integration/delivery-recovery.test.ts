import { expect, test } from "bun:test";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { runtimeIdentity } from "#domain/runtime/identity";
import { createForgejoClient } from "#forge/forge";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { deliveryViewSchema } from "../../apps/kabiro/src/coding/delivery/contracts";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { retryPromotion } from "../../apps/kabiro/src/coding/delivery/promotion-retry";
import { retryVerificationBootstrap } from "../../apps/kabiro/src/coding/delivery/verification-retry";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";

type DeliveryFixture = Awaited<ReturnType<typeof deliveryFixture>>;
type DeliveryRuntimeArg = Parameters<typeof createDeliveryController>[1];
type DeliveryAgentArg = Parameters<typeof createDeliveryController>[2];

const uid = () => crypto.randomUUID();

function rollbackRetryDatabase(database: ReturnType<typeof createDatabase>) {
  return {
    ...database,
    client: new Proxy(database.client, {
      get(target, property, receiver) {
        if (property === "begin") {
          return (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
            target.begin(async (sql) => {
              await callback(sql);
              throw new Error("Owned retry transaction rollback");
            });
        }
        return Reflect.get(target, property, receiver);
      },
    }),
  };
}

async function deliveryFixture() {
  const process = await kabiroProcess();
  const database = process.connect();
  const sql = database.client;
  let scope: Awaited<ReturnType<typeof candidateReviewFixture>> | undefined;
  let jobs: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  const controllers = new Set<ReturnType<typeof createDeliveryController>>();
  try {
    const owned = await candidateReviewFixture(undefined, database);
    scope = owned;
    const sha = owned.commit;
    await sql`DELETE FROM kabiro.candidate_review WHERE id=${owned.reviewID}`;
    await sql`DELETE FROM kabiro.verification WHERE id=${owned.verificationID}`;
    await sql`UPDATE kabiro.project SET repository_url = 'https://owned-build.kabiro.invalid/owned/build.git' WHERE id = ${owned.projectID}`;
    jobs = await nativeJobsFixture(database, owned.projectID);
    const native = jobs;
    await sql`INSERT INTO kabiro.operation(
      id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, result, created_by, completed_at)
      SELECT ${uid()}, 'delivery.pull_request', 'change', id::text,
        'delivery.pull_request:' || ${uid()}, NULL, 'succeeded',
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
      sql,
      owned,
      native,
      controllers,
      sha,
      forge,
      controller(
        runtime: Partial<DeliveryRuntimeArg> = {},
        agent: DeliveryAgentArg = { prompt: async () => null },
        retireBranch: (changeID: string) => Promise<void> = async () => {},
        client: unknown = forge,
      ) {
        const ctl = createDeliveryController(
          database,
          {
            startVerification: async () => null,
            startStagingReplacement: async () => null,
            pause: async () => null,
            stop: async () => null,
            ...runtime,
          },
          agent,
          retireBranch,
          { client: client as ReturnType<typeof createForgejoClient>, owner: "owned" },
        );
        controllers.add(ctl);
        return ctl;
      },
      async approvedMerge(state: "pending" | "succeeded" = "succeeded") {
        await sql`INSERT INTO kabiro.verification(
          id,change_id,commit_sha,pull_request_number,state,action_run_id,created_by,completed_at)
          VALUES(${owned.verificationID},${owned.changeID},${sha},1,'succeeded',1,${owned.userID},now())`;
        await sql`INSERT INTO kabiro.candidate_review(
          id,verification_id,change_id,commit_sha,base_sha,created_by)
          VALUES(${owned.reviewID},${owned.verificationID},${owned.changeID},${sha},${"a".repeat(40)},${owned.userID})`;
        const turn = await owned.activeReview();
        await owned.turns.settle(
          turn.id,
          turn.ownerToken,
          "completed",
          "Exact candidate passed",
          async (tx) => {
            await tx`UPDATE kabiro.candidate_review SET state='passed',result=${JSON.stringify({
              verdict: "passed",
              summary: "Owned exact source observation",
              criteria: [{ criterion: 1, status: "passed", evidence: "Owned candidate checked" }],
              findings: [],
              ui: "not-applicable",
            })}::jsonb,completed_at=now() WHERE id=${owned.reviewID}`;
            await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
          },
        );
        const approval = uid();
        await sql`INSERT INTO kabiro.delivery_approval(
          id,change_id,verification_id,candidate_review_id,commit_sha,approved_by)
          VALUES(${approval},${owned.changeID},${owned.verificationID},${owned.reviewID},${sha},${owned.userID})`;
        await sql`INSERT INTO kabiro.operation(
          id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,result,created_by,completed_at)
          VALUES(${uid()},'delivery.merge','change',${owned.changeID},
            ${`delivery.merge:${uid()}`},${state === "succeeded" ? null : `delivery.merge:${owned.changeID}`},${state},
            jsonb_build_object(
              'changeId',${owned.changeID}::text,'commitSha',${sha}::text,'baseSha',${"a".repeat(40)}::text,
              'pullRequestNumber',1,'approvalId',${approval}::text
            ),
            CASE WHEN ${state}='succeeded' THEN jsonb_build_object('mergeSha',${sha}::text) ELSE NULL END,
            ${owned.userID},CASE WHEN ${state}='succeeded' THEN now() ELSE NULL END)`;
        await sql`UPDATE kabiro.change SET state='delivering' WHERE id=${owned.changeID}`;
      },
      async seedPromotion(promotion: string) {
        await sql`UPDATE kabiro.project
          SET staging_preview=${JSON.stringify({ state: "pending", revision: "a".repeat(40), runtimeAttemptId: null })}::jsonb, updated_at=now()
          WHERE id=${owned.projectID}`;
        const previous = await native.startStaging(owned.userID);
        await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${previous}`;
        await this.approvedMerge();
        await sql`INSERT INTO kabiro.staging_promotion(
          id,change_id,project_id,ordinal,commit_sha,previous_runtime_attempt_id,replacement_runtime_attempt_id,
          supersedes_id,retry_command_id,state,active_key,idempotency_key,created_by)
          VALUES(${promotion},${owned.changeID},${owned.projectID},1,${sha},${previous},NULL,
            NULL,NULL,'pending',${`delivery.promotion:${owned.projectID}`},${`delivery.promotion:${owned.changeID}:1`},${owned.userID})`;
        return previous;
      },
      previewAttempt: async () =>
        (
          await sql<{ id: string }[]>`
            SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id FROM kabiro.project WHERE id=${owned.projectID}`
        )[0]?.id,
      setHead(v: string) {
        head = v;
      },
      setBase(v: string) {
        base = v;
      },
      setStatus(v: string) {
        status = v;
      },
      async close() {
        try {
          for (const c of controllers) await c.close();
          await native.close();
          await sql.end({ timeout: 0 });
          await process.dispose();
        } finally {
          owned.restoreEnvironment();
        }
      },
    };
  } catch (cause) {
    try {
      await jobs?.close();
      await sql.end({ timeout: 0 });
      await process.dispose();
    } finally {
      scope?.restoreEnvironment();
    }
    throw cause;
  }
}

async function withDelivery<T>(fn: (f: DeliveryFixture) => Promise<T>) {
  const f = await deliveryFixture();
  try {
    return await fn(f);
  } finally {
    await f.close();
  }
}

test(
  "failed Verification compute is visible while human editing fences reconciliation",
  () =>
    withDelivery(async (f) => {
      const { sql, owned } = f;
      const verificationID = uid();
      const unavailable = async () => {
        throw new Error("Status reads must not start compute, inference or external mutations");
      };
      await sql`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,result,created_by,completed_at)
      SELECT ${uid()},'delivery.branch_create','change',id::text,
        'delivery.branch_create:' || ${uid()},NULL,'succeeded',
        jsonb_build_object(
          'changeId',id::text,'repositoryOwner','owned','repositoryName','build',
          'branchName',branch_name,'startSha',base_sha,'attemptCount',1,'leaseGeneration',1,'reconcileAfter',NULL
        ),
        jsonb_build_object('observedHeadSha',base_sha),created_by,now()
      FROM kabiro.change WHERE id=${owned.changeID}`;
      await sql`INSERT INTO kabiro.verification(
      id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
      VALUES(${verificationID},${owned.changeID},${f.sha},1,1,${owned.userID},
        ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-unused", runnerJobHandle: "owned-startup-job" })}::jsonb)`;
      const attemptID = await f.native.startVerification(verificationID, owned.userID);
      await sql`UPDATE kabiro.verification SET state='runner-starting' WHERE id=${verificationID}`;
      await sql`UPDATE kabiro.runtime_attempt SET state='failed',failure='no space left on device' WHERE id=${attemptID}`;
      await sql`UPDATE kabiro.change SET writer_state='human',writer_user_id=${owned.userID},meta=meta || jsonb_build_object('writerTurnId', NULL::text) WHERE id=${owned.changeID}`;
      const config = {
        KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1",
        KABIRO_FORGEJO_TOKEN: "owned",
        KABIRO_FORGEJO_OWNER: "owned",
      };
      const previous = Object.fromEntries(Object.keys(config).map((k) => [k, process.env[k]]));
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
        for (const [k, v] of Object.entries(previous)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      const delivery = f.controller(
        {
          startVerification: unavailable,
          startStagingReplacement: unavailable,
          pause: unavailable,
          stop: unavailable,
        },
        { prompt: unavailable },
        unavailable,
      );
      const beforeReads = f.native.calls.length;
      for (const state of ["failed", "cleanup-failed", "stopped"] as const) {
        await sql`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state WHERE id=${attemptID}`;
        expect(await delivery.get(owned.changeID)).toMatchObject({
          verificationState: "failed",
          verificationFailureKind: "execution-failed",
          verificationSummary: "no space left on device",
        });
        expect((await changes.get(owned.changeID))?.verificationState).toBe("failed");
        expect((await changes.list(owned.projectID, owned.userID))[0]?.verificationState).toBe(
          "failed",
        );
      }
      expect(f.native.calls).toHaveLength(beforeReads);
      await f.native.stop(attemptID);
      await sql`UPDATE kabiro.change SET writer_state='agent',writer_user_id=NULL,meta=meta || jsonb_build_object('writerTurnId', ${owned.initial.id}::text) WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.verification SET state='failed',completed_at=now(),
      meta=meta||jsonb_build_object('diagnosis',${JSON.stringify({ kind: "execution-failed", runtimeAttemptId: attemptID, summary: "no space left on device", jobs: [] })}::jsonb)
      WHERE id=${verificationID}`;
      const commandID = uid();
      const [beforeRetry] = await sql`SELECT * FROM kabiro.verification WHERE id=${verificationID}`;
      if (!beforeRetry) throw new Error("Missing exact failed Verification");
      await expect(
        retryVerificationBootstrap(
          rollbackRetryDatabase(f.database),
          owned.changeID,
          owned.userID,
          commandID,
          verificationID,
          attemptID,
        ),
      ).rejects.toThrow("Owned retry transaction rollback");
      expect((await sql`SELECT * FROM kabiro.verification WHERE id=${verificationID}`)[0]).toEqual(
        beforeRetry,
      );
      expect(
        await sql`SELECT id FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${commandID}`,
      ).toHaveLength(0);
      await retryVerificationBootstrap(
        f.database,
        owned.changeID,
        owned.userID,
        commandID,
        verificationID,
        attemptID,
      );
      const [reset] = await sql`SELECT * FROM kabiro.verification WHERE id=${verificationID}`;
      expect(reset).toMatchObject({
        state: "pending",
        runtime_attempt_id: null,
        summary: null,
        completed_at: null,
        meta: {
          runnerUuid: null,
          runnerToken: null,
          diagnosis: null,
        },
      });
      for (const field of [
        "id",
        "change_id",
        "commit_sha",
        "action_run_id",
        "action_run_url",
        "workflow_id",
        "pull_request_number",
        "created_by",
        "created_at",
      ])
        expect(reset?.[field]).toEqual(beforeRetry[field]);
      const beforeMeta = (beforeRetry["meta"] ?? {}) as Record<string, unknown>;
      const resetMeta = (reset?.["meta"] ?? {}) as Record<string, unknown>;
      for (const field of ["runnerId", "runnerJobHandle", "repairPromptedAt"])
        expect(resetMeta[field]).toEqual(beforeMeta[field]);
      const [receipt] = await sql`
      SELECT actor_id,payload->'input' AS input,payload->'result' AS result
      FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${commandID}`;
      expect(receipt).toMatchObject({
        actor_id: owned.userID,
        input: { changeID: owned.changeID, verificationID, runtimeAttemptID: attemptID },
        result: {
          verificationID,
          runtimeAttemptID: attemptID,
          actionRunID: "1",
          state: "failed",
          diagnosis: beforeMeta["diagnosis"],
        },
      });
      expect(
        await retryVerificationBootstrap(
          f.database,
          owned.changeID,
          owned.userID,
          commandID,
          verificationID,
          attemptID,
        ),
      ).toBe(false);
      await expect(
        retryVerificationBootstrap(
          f.database,
          owned.changeID,
          owned.userID,
          commandID,
          verificationID,
          uid(),
        ),
      ).rejects.toThrow("Checks retry changed target");
      await sql`UPDATE kabiro.verification SET meta=meta||jsonb_build_object('runnerUuid',${uid()}::text,'runnerToken','owned-retry-token') WHERE id=${verificationID}`;
      const replacementID = await f.native.startVerification(verificationID, owned.userID);
      expect(replacementID).toBe(runtimeIdentity(verificationID, 2).attemptID);
      await sql`UPDATE kabiro.verification SET state='runner-starting' WHERE id=${verificationID}`;
      await sql`UPDATE kabiro.change SET writer_state='human',writer_user_id=${owned.userID},meta=meta || jsonb_build_object('writerTurnId', NULL::text) WHERE id=${owned.changeID}`;
      const afterRetry = f.native.calls.length;
      expect(await delivery.get(owned.changeID)).toMatchObject({
        verificationState: "runner-starting",
        verificationSummary: null,
        verificationFailureKind: null,
        verificationPreparationFailure: null,
      });
      expect((await changes.get(owned.changeID))?.verificationState).toBe("runner-starting");
      const deliveryRead = async () => deliveryViewSchema.parse(await delivery.get(owned.changeID));
      const expectWait = async (expected: boolean) =>
        expect((await deliveryRead()).verificationComputeWait).toBe(expected);
      await sql`UPDATE kabiro.runtime_attempt SET meta=meta || '{"computeWaitReason":"compute-capacity"}'::jsonb WHERE id=${attemptID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.runtime_attempt SET meta=meta || '{"computeWaitReason":"compute-capacity"}'::jsonb WHERE id=${replacementID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.change SET writer_state='agent',writer_user_id=NULL,meta=meta || jsonb_build_object('writerTurnId', ${owned.initial.id}::text) WHERE id=${owned.changeID}`;
      for (const state of ["pending", "runner-starting"] as const) {
        await sql`UPDATE kabiro.verification SET state=${state}::kabiro.verification_state WHERE id=${verificationID}`;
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
      await sql`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${owned.userID}`;
      await expectWait(true);
      await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${owned.userID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.account_access SET disabled_at=NULL,directory_disabled_at=now() WHERE user_id=${owned.userID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.account_access SET directory_disabled_at=NULL WHERE user_id=${owned.userID}`;
      await expectWait(true);
      await sql`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${owned.userID}`;
      await expectWait(false);
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${owned.userID},'developer',${owned.userID})`;
      await expectWait(true);
      await sql`UPDATE kabiro.runtime_attempt SET ready_at=now() WHERE id=${replacementID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.runtime_attempt SET ready_at=NULL WHERE id=${replacementID}`;
      await expectWait(true);
      const checksStopID = uid();
      await sql`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${checksStopID}::text) WHERE id=${owned.changeID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.change SET session_stop_pending=false WHERE id=${owned.changeID}`;
      expect(await deliveryRead()).toMatchObject({
        verificationComputeWait: false,
        checksStopId: checksStopID,
      });
      await sql`UPDATE kabiro.change SET session_state='committed',meta=meta || jsonb_build_object('sessionStopId', NULL::text) WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${owned.changeID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.change SET cancel_requested_at=NULL,state='failed' WHERE id=${owned.changeID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.change SET state='active' WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${owned.ticketID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.ticket SET trashed_at=NULL WHERE id=${owned.ticketID}`;
      await sql`UPDATE kabiro.runtime_attempt SET meta=meta || '{"computeWaitReason":"accounting-incomplete"}'::jsonb WHERE id=${replacementID}`;
      await expectWait(false);
      await sql`UPDATE kabiro.runtime_attempt SET meta=meta || '{"computeWaitReason":"compute-capacity"}'::jsonb WHERE id=${replacementID}`;
      for (const state of ["running", "cancelled", "succeeded"] as const) {
        await sql`UPDATE kabiro.verification SET state=${state}::kabiro.verification_state,
        completed_at=CASE WHEN ${state !== "running"} THEN now() END WHERE id=${verificationID}`;
        await expectWait(false);
      }
      await sql`UPDATE kabiro.verification SET state='runner-starting',completed_at=NULL WHERE id=${verificationID}`;
      await expectWait(true);
      for (const state of ["failed", "cleanup-failed", "stopped"] as const) {
        await sql`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state,failure='Check environment could not start' WHERE id=${replacementID}`;
        expect(await deliveryRead()).toMatchObject({
          verificationState: "failed",
          verificationComputeWait: false,
          verificationFailureKind: "execution-failed",
          verificationSummary: "Check environment could not start",
        });
      }
      const preparationIssue = "Native WorkerPool capacity refused preparation before dispatch";
      await sql`UPDATE kabiro.runtime_attempt SET state='starting',failure=${preparationIssue} WHERE id=${replacementID}`;
      expect(await delivery.get(owned.changeID)).toMatchObject({
        verificationState: "runner-starting",
        verificationFailureKind: null,
        verificationPreparationFailure: preparationIssue,
        verificationComputeWait: false,
      });
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacementID}`;
      expect(await delivery.get(owned.changeID)).toMatchObject({
        verificationState: "runner-starting",
        verificationPreparationFailure: null,
        verificationComputeWait: false,
      });
      await sql`UPDATE kabiro.verification SET state='succeeded',summary='Exact checks passed',completed_at=now() WHERE id=${verificationID}`;
      await sql`UPDATE kabiro.runtime_attempt SET state='cleanup-failed',failure='cleanup failed' WHERE id=${replacementID}`;
      expect(await delivery.get(owned.changeID)).toMatchObject({
        verificationState: "succeeded",
        verificationSummary: "Exact checks passed",
        verificationFailureKind: null,
        verificationComputeWait: false,
      });
      expect((await changes.get(owned.changeID))?.verificationState).toBe("succeeded");
      expect((await changes.list(owned.projectID, owned.userID))[0]?.verificationState).toBe(
        "succeeded",
      );
      await sql`UPDATE kabiro.verification SET state='runner-starting',summary=NULL,completed_at=NULL WHERE id=${verificationID}`;
      await sql`UPDATE kabiro.runtime_attempt SET state='starting',failure=NULL,ready_at=NULL WHERE id=${replacementID}`;
      await expectWait(true);
      await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${replacementID}`;
      await expectWait(false);
      expect(
        (
          await sql`SELECT state,stop_intended_at::text FROM kabiro.runtime_attempt WHERE id=${replacementID}`
        )[0]?.["state"],
      ).toBe("stopping");
      await expectWait(false);
      await sql`UPDATE kabiro.change SET writer_state='human',writer_user_id=${owned.userID},meta=meta || jsonb_build_object('writerTurnId', NULL::text) WHERE id=${owned.changeID}`;
      expect(
        (
          await sql`SELECT writer_state AS state,writer_user_id AS user_id FROM kabiro.change WHERE id=${owned.changeID}`
        )[0],
      ).toEqual({ state: "human", user_id: owned.userID });
      expect(
        (await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${attemptID}`)[0],
      ).toEqual({ state: "stopped", failure: "no space left on device" });
      expect(
        await sql`SELECT id FROM kabiro.runtime_attempt WHERE verification_id=${verificationID}`,
      ).toHaveLength(2);
      expect(
        await sql`SELECT id FROM kabiro.delivery_approval WHERE change_id=${owned.changeID}`,
      ).toHaveLength(0);
      expect(f.native.calls).toHaveLength(afterRetry);
    }),
  180_000,
);

test(
  "failed exact Verification requests one bounded repair on the same Change",
  () =>
    withDelivery(async (f) => {
      const prompts: Array<{
        changeID: string;
        text: string;
        userID: string;
        commandID: string;
        repair: boolean | undefined;
      }> = [];
      const controller = f.controller(
        {
          startVerification: async () => {
            throw new Error("Completed failed run must not start compute");
          },
          pause: async () => {
            throw new Error("Failed Verification must not pause Coding compute");
          },
        },
        {
          prompt: async (changeID, text, userID, commandID, repair) => {
            prompts.push({ changeID, text, userID, commandID, repair });
          },
        },
      );
      await controller.reconcile(f.owned.changeID);
      await controller.reconcile(f.owned.changeID);
      const [verification] = await f.sql<
        {
          id: string;
          state: string;
          sha: string;
          repaired: boolean;
        }[]
      >`SELECT id, state, commit_sha AS sha, (meta->>'repairPromptedAt') IS NOT NULL AS repaired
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
        await f.sql`SELECT id FROM kabiro.delivery_approval WHERE change_id = ${f.owned.changeID}`,
      ).toHaveLength(0);
    }),
  60_000,
);

test.each(["failure", "success"] as const)(
  "exact %s Verification waits for compute cleanup and runner revocation before its handoff",
  (status) =>
    withDelivery(async (f) => {
      const { sql, owned } = f;
      const verificationID = uid();
      const repairs: string[] = [];
      const reviews: string[] = [];
      const stops: string[] = [];
      let runnerRevoked = false;
      f.setStatus(status);
      await sql`INSERT INTO kabiro.verification(
        id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
        VALUES(${verificationID},${owned.changeID},${f.sha},1,1,${owned.userID},
          ${JSON.stringify({ runnerId: 27, runnerUuid: uid(), runnerToken: "owned-unused", runnerJobHandle: "owned-cleanup-job" })}::jsonb)`;
      const attemptID = await f.native.startVerification(verificationID, owned.userID);
      await sql`UPDATE kabiro.verification SET state='running' WHERE id=${verificationID}`;
      const controller = f.controller(
        {
          startVerification: async () => {
            throw new Error("Completed checks must not commission more compute");
          },
          pause: async () => {
            throw new Error("Verification handoff must not pause Coding compute");
          },
          stop: async (id) => {
            stops.push(id);
            await sql`UPDATE kabiro.runtime_attempt SET stop_intended_at=COALESCE(stop_intended_at,now()),state='stopping' WHERE id=${id}`;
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
        },
      );
      for (const state of ["ready", "stop-intended", "stopping", "cleanup-failed"] as const) {
        await sql`UPDATE kabiro.runtime_attempt
          SET state=${state}, failure=${state === "cleanup-failed" ? "Owned cleanup unconfirmed" : null}
          WHERE id=${attemptID}`;
        await controller.reconcile(owned.changeID);
        expect(repairs).toEqual([]);
        expect(reviews).toEqual([]);
        expect(
          await sql`SELECT id FROM kabiro.verification
            WHERE id=${verificationID} AND state=${status === "success" ? "succeeded" : "failed"}
              AND (meta->>'repairPromptedAt') IS NULL AND (meta->>'runnerId')::bigint=27`,
        ).toHaveLength(1);
      }
      await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
      await controller.reconcile(owned.changeID);
      expect(repairs).toEqual([]);
      expect(reviews).toEqual([]);
      runnerRevoked = true;
      await controller.reconcile(owned.changeID);
      expect(repairs).toEqual([]);
      expect(reviews).toEqual([]);
      expect(
        await sql`SELECT id FROM kabiro.runtime_attempt WHERE id=${attemptID} AND atespace IS NOT NULL AND deleted_at IS NULL`,
      ).toHaveLength(1);
      await f.native.stop(attemptID);
      await controller.reconcile(owned.changeID);
      if (status === "failure") await controller.reconcile(owned.changeID);
      expect(repairs).toEqual(status === "failure" ? [verificationID] : []);
      expect(reviews).toHaveLength(status === "success" ? 1 : 0);
      expect(stops).toEqual([attemptID]);
    }),
  60_000,
);

test.each(["head", "base"] as const)(
  "exact human delivery rejects moving %s",
  (moved) =>
    withDelivery(async (f) => {
      f.setStatus("success");
      const controller = f.controller(
        {
          pause: async () => {
            throw new Error("A moving candidate must not pause Coding compute");
          },
        },
        {
          prompt: async () => {
            throw new Error("Green run must not repair");
          },
        },
      );
      await controller.reconcile(f.owned.changeID);
      if (moved === "head") f.setHead("e".repeat(40));
      else f.setBase("e".repeat(40));
      await expect(controller.approve(f.owned.changeID, f.owned.userID)).rejects.toThrow(
        "Current commit is not eligible for delivery",
      );
      expect(
        await f.sql`SELECT id FROM kabiro.delivery_approval WHERE change_id = ${f.owned.changeID}`,
      ).toHaveLength(0);
      expect(
        await f.sql`SELECT id FROM kabiro.operation WHERE kind='delivery.merge' AND scope_type='change' AND scope_id = ${f.owned.changeID}`,
      ).toHaveLength(0);
    }),
  60_000,
);

test.each(["pending", "succeeded"] as const)(
  "first Delivery creates one Promotion without a previous Staging after a %s merge",
  (state) =>
    withDelivery(async (f) => {
      await f.approvedMerge(state);
      if (state === "succeeded") f.setBase(f.sha);
      const merges: string[] = [];
      const starts: string[] = [];
      const controller = f.controller(
        {
          startStagingReplacement: async (id, userID) => {
            starts.push(id);
            await f.native.startStaging(userID, id);
            return null;
          },
          pause: async () => {
            throw new Error("Starting Promotion must not pause Coding before readiness");
          },
        },
        undefined,
        async () => {},
        {
          ...f.forge,
          mergeFastForward: async (_repo: unknown, _num: number, commit: string) => {
            merges.push(commit);
            f.setBase(commit);
            return { name: "main", headSha: commit };
          },
        },
      );
      expect(
        await f.sql`SELECT id FROM kabiro.project WHERE id=${f.owned.projectID} AND staging_preview IS NOT NULL`,
      ).toHaveLength(0);
      await controller.reconcile(f.owned.changeID);
      const promotions = await f.sql`
        SELECT id,commit_sha,previous_runtime_attempt_id,replacement_runtime_attempt_id,state,ordinal
        FROM kabiro.staging_promotion WHERE change_id=${f.owned.changeID}`;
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
      const mergeOp = () =>
        f.sql`SELECT * FROM kabiro.operation WHERE kind='delivery.merge' AND scope_type='change' AND scope_id=${f.owned.changeID}`;
      const savedMerge = await mergeOp();
      await controller.reconcile(f.owned.changeID);
      expect(
        await f.sql`SELECT id FROM kabiro.staging_promotion WHERE change_id=${f.owned.changeID}`,
      ).toHaveLength(1);
      expect(starts).toEqual([promotions[0]?.["id"]]);
      expect(await mergeOp()).toEqual(savedMerge);
      const [preview] = await f.sql`
        SELECT staging_preview->>'revision' AS revision,
          (staging_preview->>'runtimeAttemptId')::uuid AS runtime_attempt_id
        FROM kabiro.project WHERE id=${f.owned.projectID}`;
      expect(preview).toEqual({ revision: f.sha, runtime_attempt_id: null });
    }),
  60_000,
);

test(
  "promotion retains the healthy Staging while starting, then retries only owned cleanup",
  () =>
    withDelivery(async (f) => {
      const promotion = uid();
      const previous = await f.seedPromotion(promotion);
      const replacement = await f.native.startStaging(f.owned.userID, promotion);
      const stopped: string[] = [];
      const paused: string[] = [];
      const retired: string[] = [];
      let failed = false;
      const controller = f.controller(
        {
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
        undefined,
        async (id) => {
          retired.push(id);
        },
      );
      await controller.reconcile(f.owned.changeID);
      expect(await f.previewAttempt()).toBe(previous);
      expect(stopped).toEqual([]);
      expect(paused).toEqual([]);
      await f.sql`UPDATE kabiro.runtime_attempt SET state = 'ready' WHERE id = ${replacement}`;
      await controller.reconcile(f.owned.changeID);
      const [switched] = await f.sql<{ id: string; sha: string }[]>`
      SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id, staging_preview->>'revision' AS sha
      FROM kabiro.project WHERE id = ${f.owned.projectID}`;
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
      expect(
        (
          await f.sql`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${previous}`
        )[0],
      ).toEqual({ confirmed: true });
    }),
  60_000,
);

test(
  "failed Promotion retry preserves its original attempt and admits one new exact-commit Start",
  () =>
    withDelivery(async (f) => {
      const { sql, owned } = f;
      const [promotion, command] = [uid(), uid()];
      const replacement = runtimeIdentity(command, 1).attemptID;
      const previous = await f.seedPromotion(promotion);
      const failed = await f.native.startStaging(owned.userID, promotion);
      await sql`UPDATE kabiro.runtime_attempt SET state='failed',failure='missing Main-Preview configuration' WHERE id=${failed}`;
      await sql`UPDATE kabiro.staging_promotion SET state='failed',active_key=NULL,
      last_error='Replacement Staging failed before readiness',completed_at=now() WHERE id=${promotion}`;
      const [original] = await sql`SELECT * FROM kabiro.staging_promotion WHERE id=${promotion}`;
      if (!original) throw new Error("Missing original failed Promotion fixture");
      const starts: string[] = [];
      const stops: string[] = [];
      const pauses: string[] = [];
      const controller = f.controller(
        {
          startVerification: async () => {
            throw new Error("Retry must not repeat Verification");
          },
          startStagingReplacement: async (id, userID) => {
            const [intent] =
              await sql`SELECT commit_sha,previous_runtime_attempt_id FROM kabiro.staging_promotion WHERE id=${id}`;
            expect(intent).toMatchObject({
              commit_sha: f.sha,
              previous_runtime_attempt_id: previous,
            });
            const [receipt] = await sql`
            SELECT actor_id,payload->'input' AS input,payload->'result' AS result
            FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${id}`;
            expect(receipt).toMatchObject({
              actor_id: owned.userID,
              input: { changeID: owned.changeID, promotionID: promotion },
              result: { promotionID: id },
            });
            starts.push(id);
            expect(await f.native.startStaging(userID, id)).toBe(replacement);
            return null;
          },
          pause: async (id) => {
            expect(id).toBe(owned.attemptID);
            pauses.push(id);
            return null;
          },
          stop: async (id) => {
            expect(id).not.toBe(owned.attemptID);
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
      );
      expect(typeof controller.retryPromotion).toBe("function");
      for (const state of [
        "starting",
        "ready",
        "pausing",
        "stopping",
        "cleanup-failed",
        "failed",
      ]) {
        await sql`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state WHERE id=${failed}`;
        await expect(
          controller.retryPromotion(owned.changeID, owned.userID, command, promotion),
        ).rejects.toThrow("cleanup are confirmed");
      }
      await f.native.stop(failed);
      await sql`UPDATE kabiro.project
      SET staging_preview=COALESCE(staging_preview, '{}'::jsonb) || jsonb_build_object('state', 'attached', 'runtimeAttemptId', ${failed}::text), updated_at=now()
      WHERE id=${owned.projectID}`;
      await expect(
        controller.retryPromotion(owned.changeID, owned.userID, command, promotion),
      ).rejects.toThrow("Main Preview changed");
      await sql`UPDATE kabiro.project
      SET staging_preview=COALESCE(staging_preview, '{}'::jsonb) || jsonb_build_object('state', 'attached', 'runtimeAttemptId', ${previous}::text), updated_at=now()
      WHERE id=${owned.projectID}`;
      f.setBase("e".repeat(40));
      await expect(
        controller.retryPromotion(owned.changeID, owned.userID, command, promotion),
      ).rejects.toThrow("default branch");
      expect(starts).toEqual([]);
      f.setBase(f.sha);
      await expect(
        retryPromotion(
          rollbackRetryDatabase(f.database),
          owned.changeID,
          owned.userID,
          command,
          promotion,
          async () => f.sha,
        ),
      ).rejects.toThrow("Owned retry transaction rollback");
      expect(
        await sql`SELECT id FROM kabiro.audit_event WHERE kind='usage.policy_command' AND id=${command}`,
      ).toHaveLength(0);
      expect(await sql`SELECT id FROM kabiro.staging_promotion WHERE id=${command}`).toHaveLength(
        0,
      );
      expect((await sql`SELECT * FROM kabiro.staging_promotion WHERE id=${promotion}`)[0]).toEqual(
        original,
      );
      expect(starts).toEqual([]);
      await Promise.all([
        controller.retryPromotion(owned.changeID, owned.userID, command, promotion),
        controller.retryPromotion(owned.changeID, owned.userID, command, promotion),
      ]);
      await controller.reconcile(owned.changeID);
      await eventually(
        () => controller.get(owned.changeID),
        (row) => row?.["promotionState"] === "starting",
        "The explicit native Promotion retry did not retain its replacement",
      );
      expect(starts).toEqual([command]);
      expect(await controller.get(owned.changeID)).toMatchObject({
        promotionId: command,
        promotionState: "starting",
      });
      expect((await sql`SELECT * FROM kabiro.staging_promotion WHERE id=${promotion}`)[0]).toEqual(
        original,
      );
      expect(await f.previewAttempt()).toBe(previous);
      expect(stops).toEqual([]);
      expect(pauses).toEqual([]);
      await controller.retryPromotion(owned.changeID, owned.userID, command, promotion);
      expect(starts).toEqual([command]);
      await expect(
        controller.retryPromotion(owned.changeID, owned.userID, uid(), promotion),
      ).rejects.toThrow("Promotion changed");
      await expect(
        controller.retryPromotion(owned.changeID, owned.userID, command, command),
      ).rejects.toThrow("retry changed target");
      await expect(
        Promise.resolve(
          sql`UPDATE kabiro.staging_promotion SET state='pending',active_key=${`delivery.promotion:${owned.projectID}`},completed_at=NULL WHERE id=${promotion}`,
        ),
      ).rejects.toThrow("staging_promotion_active_key_key");
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacement}`;
      await controller.reconcile(owned.changeID);
      expect((await controller.get(owned.changeID))?.["promotionState"]).toBe("succeeded");
      expect(await f.previewAttempt()).toBe(replacement);
      expect(stops).not.toContain(failed);
      expect(stops).toEqual([previous]);
      expect(pauses).toEqual([owned.attemptID]);
      expect((await sql`SELECT * FROM kabiro.staging_promotion WHERE id=${promotion}`)[0]).toEqual(
        original,
      );
      expect([
        ...(await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${failed}`),
      ]).toMatchObject([{ state: "stopped", failure: "missing Main-Preview configuration" }]);
    }),
  60_000,
);
