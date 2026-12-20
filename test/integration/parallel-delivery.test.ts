import { describe, expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import { runtimeIdentity } from "#domain/runtime";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { deliveryViewSchema } from "../../apps/kabiro/src/coding/delivery/contracts";
import { createChangeIntegration } from "../../apps/kabiro/src/coding/delivery/integration";
import { retryDeliveryStep } from "../../apps/kabiro/src/coding/delivery/retry";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import {
  deliveryPromotionJson as promotionRow,
  mockDelivery,
  seedChangePullRequest as seedRetainedPR,
  seedVerification,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";

const [main, integrated] = [sha("e"), sha("f")];

describe("Parallel delivery coordination, integration & recovery", () => {
  test(
    "integration merges main, handles conflicts, and Delivery approval merges fast-forward & promotes staging",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
        const actions: string[] = [];
        f.hub.parentOperation = async (_attempt, msg) => {
          actions.push(msg.action);
          return { commitSHA: integrated, remoteSHA: integrated };
        };
        const integration = createChangeIntegration(
          f.database,
          f.hub,
          {
            prompt: async () => {
              throw new Error("Clean Git needs no inference");
            },
          },
          { startPersisted: async () => null },
        );
        expect(await integration.reconcile(f.changeID, main)).toBe(true);
        expect(actions).toEqual(["git-prepare-integration", "git-push"]);
        expect(
          (
            await sql`SELECT head_sha AS head, integration_base_sha AS "integrationBase", failure FROM kabiro.change WHERE id=${f.changeID}`
          )[0],
        ).toEqual({ head: integrated, integrationBase: main, failure: null });

        // Old review is rejected after integration; new verification/review is admitted.
        await expect(
          createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID),
        ).rejects.toThrow("current verified candidate");
        const [v2, r2] = [uid(), uid()];
        await seedVerification(sql, f.changeID, integrated, f.userID, {
          id: v2,
          state: "succeeded",
        });
        await sql`UPDATE kabiro.verification SET review_id=${r2},review_state='pending',review_base_sha=${main},review_created_by=${f.userID},review_repair_command_id=${uid()} WHERE id=${v2}`;
        const reviewTurn = await f.activeReview(r2);
        await f.turns.settle(reviewTurn.id, "completed", "Passed", async (tx) => {
          await tx.execute(
            expression`UPDATE kabiro.verification SET review_state='passed',review_result=${JSON.stringify({ verdict: "passed", delivery: "ordinary", summary: "Checked", criteria: [{ criterion: 1, status: "passed", evidence: "Ok" }], findings: [], ui: "not-applicable" })}::text::jsonb,review_completed_at=now() WHERE review_id=${r2}`,
          );
          await tx.execute(
            expression`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`,
          );
        });

        // Git conflict prompts repair.
        const prompts: string[] = [];
        f.hub.parentOperation = async () => {
          throw new RuntimeParentOperationError(
            "git-prepare-integration",
            "integration has conflicts",
          );
        };
        const conflictIntegration = createChangeIntegration(
          f.database,
          f.hub,
          { prompt: async (_c, t) => void prompts.push(t) },
          { startPersisted: async () => null },
        );
        expect(await conflictIntegration.reconcile(f.changeID, sha("9"))).toBe(false);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("Git reported conflicts");
        await sql`UPDATE kabiro.change SET failure=NULL WHERE id=${f.changeID}`;

        // Delivery approval merges fast-forward, promotes staging preview, and retires branch.
        await seedRetainedPR(sql, f.changeID, integrated, { title: "Owned PR" });
        let [merged, retired] = [false, false];
        const replacementID = uid();
        const ctl = await mockDelivery(
          f.database,
          {
            getDefaultBranch: async () => ({ name: "main", headSha: merged ? integrated : main }),
            getPullRequest: async () => ({
              number: 1,
              url: "https://forge.invalid/owned/repo/pulls/1",
              headSha: integrated,
              merged,
            }),
            mergeFastForward: async () => {
              merged = true;
              return { headSha: integrated };
            },
          },
          {
            runtime: {
              startStagingReplacement: async (promoID) => {
                await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,generation,revision,isolated_kind,isolated_owner_id,state,created_by,atespace,actor_name)
                VALUES(${replacementID},${f.projectID},1,${integrated},'staging',${promoID},'ready',${f.userID},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${replacementID.replaceAll("-", "")}`})`;
                await sql`UPDATE kabiro.change SET staging_promotion=staging_promotion || jsonb_build_object('replacementRuntimeAttemptId',${replacementID}::text) WHERE id=${f.changeID} AND staging_promotion->>'id'=${promoID}`;
                return { id: replacementID, state: "ready" } as never;
              },
            },
            retireBranch: async () => {
              retired = true;
            },
          },
        );
        try {
          await ctl.approve(f.changeID, f.userID);
          await ctl.reconcile(f.changeID);
          expect([merged, retired]).toEqual([true, true]);
          expect(
            (
              await sql<{ state: string }[]>`SELECT state FROM kabiro.change WHERE id=${f.changeID}`
            )[0]?.state,
          ).toBe("delivered");
          expect(deliveryViewSchema.parse(await ctl.get(f.changeID)).promotionState).toBe(
            "succeeded",
          );
        } finally {
          await ctl.close();
        }
      }),
    60_000,
  );

  test(
    "retryVerificationBootstrap resets failed queued environment and retryPromotion advances ordinal",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const native = await nativeJobsFixture(f.database, f.projectID);
        try {
          const sql = f.database.client;
          const commitSha = f.commit;
          await sql`UPDATE kabiro.verification SET review_id=NULL,review_state=NULL,review_result=NULL,review_turn_id=NULL WHERE review_id=${f.reviewID}`;
          await sql`DELETE FROM kabiro.verification WHERE id=${f.verificationID}`;
          await sql`UPDATE kabiro.change SET head_sha=${commitSha},state='active',session_state='committed' WHERE id=${f.changeID}`;
          const verificationID = await seedVerification(sql, f.changeID, commitSha, f.userID, {
            state: "pending",
            runnerUuid: uid(),
            runnerToken: "tok",
            runnerJobHandle: "job-1",
          });
          const attemptID = await native.startVerification(verificationID, f.userID);
          await native.stop(attemptID);
          await sql`UPDATE kabiro.verification SET state='failed',completed_at=now(),
          diagnosis=${JSON.stringify({ kind: "execution-failed", runtimeAttemptId: attemptID, summary: "no space", jobs: [] })}::text::jsonb
          WHERE id=${verificationID}`;

          expect(
            await retryDeliveryStep(f.database, f.changeID, f.userID, uid(), {
              kind: "bootstrap",
              verificationID,
              runtimeAttemptID: attemptID,
            }),
          ).toBe(true);
          expect(
            (
              await sql`SELECT state, runtime_attempt_id AS "runtimeAttemptId" FROM kabiro.verification WHERE id=${verificationID}`
            )[0],
          ).toEqual({ state: "pending", runtimeAttemptId: null });

          await sql`UPDATE kabiro.verification SET runner_uuid=${uid()}, runner_token='tok-2' WHERE id=${verificationID}`;
          expect(await native.startVerification(verificationID, f.userID)).toBe(
            runtimeIdentity(verificationID, 2).attemptID,
          );

          const [promoID, failedReplacementID] = [uid(), uid()];
          await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,generation,revision,isolated_kind,isolated_owner_id,state,created_by,atespace,actor_name)
          VALUES(${failedReplacementID},${f.projectID},1,${commitSha},'staging',${promoID},'stopped',${f.userID},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${failedReplacementID.replaceAll("-", "")}`})`;
          const promoJson = JSON.stringify({
            ...JSON.parse(
              promotionRow({
                id: promoID,
                changeID: f.changeID,
                commitSha,
                state: "failed",
                userID: f.userID,
              }),
            ),
            replacementRuntimeAttemptId: failedReplacementID,
          });
          await sql`UPDATE kabiro.change
            SET state='delivering',
                delivery_approval=COALESCE(delivery_approval, ${JSON.stringify({ id: uid(), verificationId: uid(), commitSha, approvedBy: f.userID, approvedAt: new Date().toISOString(), candidateReviewId: null })}::jsonb),
                pull_request_number=COALESCE(pull_request_number, 1),
                merge_id=${uid()}, merge_sha=${commitSha}, merge_state='succeeded',
                staging_promotion=${promoJson}::text::jsonb
            WHERE id=${f.changeID}`;

          const retryCmd = uid();
          const retryPromo = () =>
            retryDeliveryStep(f.database, f.changeID, f.userID, retryCmd, {
              kind: "promotion",
              promotionID: promoID,
              defaultHead: async () => commitSha,
            });
          expect([await retryPromo(), await retryPromo()]).toEqual([true, false]);
          expect(
            (
              await sql`SELECT staging_promotion->>'id' AS id, (staging_promotion->>'ordinal')::int AS ordinal, staging_promotion->>'state' AS state FROM kabiro.change WHERE id=${f.changeID}`
            )[0],
          ).toEqual({ id: retryCmd, ordinal: 2, state: "pending" });
        } finally {
          await native.close();
        }
      }),
    60_000,
  );
});
