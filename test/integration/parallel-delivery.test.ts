import { afterAll, describe, expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import { createDatabase } from "#db/client";
import { runtimeIdentity } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { deliveryViewSchema } from "../../apps/kabiro/src/coding/delivery/contracts";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import {
  createChangeIntegration,
  createDeliveryCoordination,
} from "../../apps/kabiro/src/coding/delivery/integration";
import { retryDeliveryStep } from "../../apps/kabiro/src/coding/delivery/retry";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { candidateReviewFixture as sharedCandidateReviewFixture } from "../fixtures/candidate-review";
import {
  deliveryPromotionJson as promotionRow,
  type SqlExecutor,
  seedApprovalAndMerge as seedApprovalAndMergeRow,
  seedChangePullRequest as seedRetainedPR,
  seedVerification,
  sha,
  uid,
  withEnv,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { ownedTestDatabase, resolveTestPostgres } from "../fixtures/postgres-server";

type Fixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type DeliveryRuntime = Parameters<typeof createDeliveryController>[1];
type DeliveryAgent = Parameters<typeof createDeliveryController>[2];

const [baseSHA, main, integrated] = [sha("a"), sha("e"), sha("f")];
const forbid = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};

let postgresServer: ReturnType<typeof resolveTestPostgres> | undefined;
afterAll(async () => {
  await (await postgresServer)?.dispose();
}, 60_000);

async function candidateReviewFixture(canonical?: string) {
  postgresServer ??= resolveTestPostgres();
  const target = await ownedTestDatabase((await postgresServer).identity, uid());
  const database = await withEnv({ DATABASE_URL: target.url }, async () => createDatabase());
  let owned: Awaited<ReturnType<typeof sharedCandidateReviewFixture>> | undefined;
  async function dispose() {
    try {
      await owned?.shutdown();
    } finally {
      owned?.restoreEnvironment();
      await database.client.end({ timeout: 1 });
      await target.dispose();
    }
  }
  try {
    owned = await sharedCandidateReviewFixture(canonical, database);
    return { ...owned, dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

const withFixture = <T>(fn: (f: Fixture) => Promise<T>) =>
  withOwnedResource(candidateReviewFixture, fn);

const makeController = (
  f: Fixture,
  opts: {
    forge: unknown;
    runtime?: Partial<DeliveryRuntime>;
    agent?: DeliveryAgent;
    integration?: Parameters<typeof createDeliveryController>[5];
    retireBranch?: (changeID: string) => Promise<void>;
  },
) =>
  createDeliveryController(
    f.database,
    {
      startVerification: async () => null,
      startStagingReplacement: async () => null,
      pause: async () => null,
      stop: async () => null,
      ...opts.runtime,
    },
    opts.agent ?? { prompt: async () => {} },
    opts.retireBranch ?? (async () => {}),
    { owner: "owned", client: opts.forge as ForgeClient },
    opts.integration,
  );

async function passingReview(f: Fixture) {
  const turn = await f.activeReview();
  await f.turns.settle(turn.id, "completed", "Passed", async (tx) => {
    await tx.execute(
      expression`UPDATE kabiro.candidate_review SET state='passed',result=${JSON.stringify({
        verdict: "passed",
        delivery: "ordinary",
        summary: "Checked exact candidate",
        criteria: [{ criterion: 1, status: "passed", evidence: "Verified" }],
        findings: [],
        ui: "not-applicable",
      })}::text::jsonb,completed_at=now() WHERE id=${f.reviewID}`,
    );
    await tx.execute(
      expression`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`,
    );
  });
}

async function seedAdditionalChange(f: Fixture, commitSha = sha("d")) {
  const sql = f.database.client;
  const ticketID = uid();
  const revID = uid();
  const changeID = uid();
  await sql`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
    VALUES(${ticketID},${f.projectID},'Second ticket','Desc','in-progress',${f.userID})`;
  await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
    VALUES(${revID},${ticketID},'requirement',1,'{}','d',${f.userID})`;
  await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revID} WHERE id=${ticketID}`;
  await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,head_sha,state,session_state,created_by)
    VALUES(${changeID},${f.projectID},${ticketID},${revID},${`kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`},${baseSHA},${commitSha},'active','committed',${f.userID})`;
  return { ticketID, changeID };
}

const seedApprovalAndMerge = (
  sql: SqlExecutor,
  f: Fixture,
  state: "pending" | "succeeded",
  changeState?: "delivering",
) =>
  seedApprovalAndMergeRow(sql, {
    changeID: f.changeID,
    verificationID: f.verificationID,
    commitSha: f.commit,
    baseSha: baseSHA,
    userID: f.userID,
    candidateReviewID: f.reviewID,
    mergeState: state,
    ...(changeState ? { changeState } : {}),
  });

describe("Parallel delivery coordination and integration", () => {
  test(
    "Project Delivery slot is exclusive, releases on waiting/blocked changes, and fences unsettled promotions",
    () =>
      withFixture(async (f) => {
        const sql = f.database.client;
        const other = await seedAdditionalChange(f);
        const queue = createDeliveryCoordination(f.database);
        const claims = await Promise.all([
          queue.claim(f.projectID, f.changeID),
          queue.claim(f.projectID, other.changeID),
        ]);
        expect(claims.filter(Boolean)).toHaveLength(1);
        await queue.release(claims[0] ? f.changeID : other.changeID);
        expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
        await queue.release(other.changeID);

        // Waiting change can be bypassed by another candidate.
        await queue.claim(f.projectID, f.changeID);
        await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', head_sha) WHERE id=${f.changeID}`;
        expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
        await queue.release(other.changeID);

        // Unsettled promotion fences other changes from claiming delivery.
        await seedApprovalAndMerge(sql, f, "succeeded", "delivering");
        await sql`UPDATE kabiro.change SET staging_promotion=${promotionRow({
          id: uid(),
          changeID: f.changeID,
          commitSha: f.commit,
          state: "failed",
          userID: f.userID,
        })}::text::jsonb WHERE id=${f.changeID}`;
        await queue.release(f.changeID);
        expect(await queue.claim(f.projectID, other.changeID)).toBe(false);
      }),
    60_000,
  );

  test(
    "integration merges current main, updates head_sha/integration_base_sha, and handles conflicts",
    () =>
      withFixture(async (f) => {
        const sql = f.database.client;
        await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID);
        await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
        const actions: string[] = [];
        f.hub.parentOperation = async (_attempt, msg) => {
          actions.push(msg.action);
          return { commitSHA: integrated, remoteSHA: integrated };
        };
        const integration = createChangeIntegration(
          f.database,
          f.hub,
          { prompt: forbid("Clean Git needs no inference") },
          { startPersisted: async () => null },
        );
        expect(await integration.reconcile(f.changeID, main)).toBe(true);
        expect(actions).toEqual(["git-prepare-integration", "git-push"]);
        const [updated] = await sql<
          { head: string; integrationBase: string; failure: string | null }[]
        >`SELECT head_sha AS head, integration_base_sha AS "integrationBase", failure FROM kabiro.change WHERE id=${f.changeID}`;
        expect(updated).toEqual({ head: integrated, integrationBase: main, failure: null });

        // Old review is rejected after integration; new verification/review is admitted.
        await expect(
          createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID),
        ).rejects.toThrow("current verified candidate");
        const [v2, r2] = [uid(), uid()];
        await seedVerification(sql, f.changeID, integrated, f.userID, {
          id: v2,
          state: "succeeded",
        });
        await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
          VALUES(${r2},${v2},${f.changeID},${integrated},${main},${f.userID})`;
        const reviewAdmitted = await createReviewAdmission(f.database)(f.changeID, r2, f.userID);
        expect(reviewAdmitted.replayed).toBe(false);
        await sql`UPDATE kabiro.agent_turn SET state='completed' WHERE id=${reviewAdmitted.turn.id}`;

        // Git conflict records failure and prompts repair.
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
          {
            prompt: async (_cid, text) => {
              prompts.push(text);
            },
          },
          { startPersisted: async () => null },
        );
        expect(await conflictIntegration.reconcile(f.changeID, sha("9"))).toBe(false);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("Git reported conflicts");
      }),
    60_000,
  );

  test(
    "Delivery approval merges fast-forward, promotes staging preview, and cleans up resources",
    () =>
      withFixture(async (f) => {
        const sql = f.database.client;
        await passingReview(f);
        await seedRetainedPR(sql, f.changeID, f.commit, { title: "Owned PR" });
        let merged = false;
        let retired = false;
        const forge = {
          getDefaultBranch: async () => ({ name: "main", headSha: merged ? f.commit : baseSHA }),
          getPullRequest: async () => ({
            number: 1,
            url: "https://forge.invalid/owned/repo/pulls/1",
            headSha: f.commit,
            merged,
          }),
          mergeFastForward: async () => {
            merged = true;
            return { headSha: f.commit };
          },
          deleteRunner: async () => {},
        };
        const replacementID = uid();
        const ctl = makeController(f, {
          forge,
          runtime: {
            startStagingReplacement: async (promoID) => {
              await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,generation,revision,isolated_kind,isolated_owner_id,state,created_by,atespace,actor_name)
                VALUES(${replacementID},${f.projectID},1,${f.commit},'staging',${promoID},'ready',${f.userID},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${replacementID.replaceAll("-", "")}`})`;
              await sql`UPDATE kabiro.change SET staging_promotion=staging_promotion || jsonb_build_object('replacementRuntimeAttemptId',${replacementID}::text)
                WHERE id=${f.changeID} AND staging_promotion->>'id'=${promoID}`;
              return { id: replacementID, state: "ready" } as Awaited<
                ReturnType<DeliveryRuntime["startStagingReplacement"]>
              >;
            },
          },
          retireBranch: async () => {
            retired = true;
          },
        });
        await ctl.approve(f.changeID, f.userID);
        await ctl.reconcile(f.changeID);
        expect(merged).toBe(true);
        expect(retired).toBe(true);
        const [ch] = await sql<
          { state: string }[]
        >`SELECT state FROM kabiro.change WHERE id=${f.changeID}`;
        expect(ch?.state).toBe("delivered");
        const view = deliveryViewSchema.parse(await ctl.get(f.changeID));
        expect(view.promotionState).toBe("succeeded");
        await ctl.close();
      }),
    60_000,
  );
});

describe("Delivery recovery, verification bootstrap and promotion retry", () => {
  test(
    "retryVerificationBootstrap resets failed queued environment and retryPromotion advances ordinal",
    () =>
      withFixture(async (f) => {
        const native = await nativeJobsFixture(f.database, f.projectID);
        try {
          const sql = f.database.client;
          const commitSha = f.commit;
          await sql`DELETE FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
          await sql`DELETE FROM kabiro.verification WHERE id=${f.verificationID}`;
          await sql`UPDATE kabiro.change SET head_sha=${commitSha},state='active',session_state='committed' WHERE id=${f.changeID}`;
          const verificationID = uid();
          await seedVerification(sql, f.changeID, commitSha, f.userID, {
            id: verificationID,
            state: "pending",
            meta: { runnerUuid: uid(), runnerToken: "tok", runnerJobHandle: "job-1" },
          });
          const attemptID = await native.startVerification(verificationID, f.userID);
          await native.stop(attemptID);
          await sql`UPDATE kabiro.verification SET state='failed',completed_at=now(),
            meta=meta || jsonb_build_object('diagnosis',${JSON.stringify({ kind: "execution-failed", runtimeAttemptId: attemptID, summary: "no space", jobs: [] })}::text::jsonb)
            WHERE id=${verificationID}`;

          expect(
            await retryDeliveryStep(f.database, f.changeID, f.userID, uid(), {
              kind: "bootstrap",
              verificationID,
              runtimeAttemptID: attemptID,
            }),
          ).toBe(true);
          const [reset] = await sql<{ state: string; runtimeAttemptId: string | null }[]>`
            SELECT state, runtime_attempt_id AS "runtimeAttemptId" FROM kabiro.verification WHERE id=${verificationID}`;
          expect(reset).toEqual({ state: "pending", runtimeAttemptId: null });

          await sql`UPDATE kabiro.verification SET meta=meta || jsonb_build_object('runnerUuid',${uid()}::text,'runnerToken','tok-2') WHERE id=${verificationID}`;
          expect(await native.startVerification(verificationID, f.userID)).toBe(
            runtimeIdentity(verificationID, 2).attemptID,
          );

          const promoID = uid();
          const failedReplacementID = uid();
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
          const mergeMeta = JSON.stringify({
            merge: {
              id: uid(),
              approvalId: uid(),
              commitSha,
              baseSha: baseSHA,
              pullRequestNumber: 1,
              mergeSha: commitSha,
              state: "succeeded",
            },
          });
          await sql`UPDATE kabiro.change SET state='delivering',
            meta=meta || ${mergeMeta}::text::jsonb,
            staging_promotion=${promoJson}::text::jsonb WHERE id=${f.changeID}`;

          const retryCmd = uid();
          expect(
            await retryDeliveryStep(f.database, f.changeID, f.userID, retryCmd, {
              kind: "promotion",
              promotionID: promoID,
              defaultHead: async () => commitSha,
            }),
          ).toBe(true);
          expect(
            await retryDeliveryStep(f.database, f.changeID, f.userID, retryCmd, {
              kind: "promotion",
              promotionID: promoID,
              defaultHead: async () => commitSha,
            }),
          ).toBe(false);
          const [retried] = await sql<{ id: string; ordinal: number; state: string }[]>`
            SELECT staging_promotion->>'id' AS id, (staging_promotion->>'ordinal')::int AS ordinal, staging_promotion->>'state' AS state
            FROM kabiro.change WHERE id=${f.changeID}`;
          expect(retried).toEqual({ id: retryCmd, ordinal: 2, state: "pending" });
        } finally {
          await native.close();
        }
      }),
    60_000,
  );
});
