import { describe, expect, test } from "bun:test";
import type { VerificationDiagnosis } from "#domain/agent-execution";
import { candidateReviewResultInput } from "#domain/review";
import type { createForgejoClient } from "#forge/forge";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createVerificationTools } from "../../apps/kabiro/src/agents/agent/verification-tools";
import {
  createDeliveryController,
  createDeliveryService,
} from "../../apps/kabiro/src/coding/delivery/controller";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import {
  type SqlExecutor,
  seedChangePullRequest,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { fixtureValue } from "../fixtures/value";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type ForgeClient = ReturnType<typeof createForgejoClient>;

const deliveryPassed = candidateReviewResultInput.parse({
  verdict: "passed",
  summary: "Approved behavior independently inspected.",
  criteria: [{ criterion: 1, status: "passed", evidence: "Observed exact candidate behavior." }],
  findings: [],
  ui: "not-applicable",
});

const deliveryChangesRequested = candidateReviewResultInput.parse({
  verdict: "changes-requested",
  summary: "Blocking defect found.",
  criteria: [{ criterion: 1, status: "failed", evidence: "Missing null check." }],
  findings: [
    {
      severity: "blocking",
      title: "Null crash on empty input",
      path: "src/app.ts",
      line: 12,
      explanation: "Throws TypeError when input is empty.",
      reproduction: "Call handler('')",
    },
  ],
  ui: "not-applicable",
});

const deliveryIncomplete = candidateReviewResultInput.parse({
  verdict: "incomplete",
  summary: "Could not inspect external service.",
  criteria: [{ criterion: 1, status: "unverified", evidence: "Service unavailable." }],
  findings: [],
  ui: "not-applicable",
});

const checkFailedDiagnosis = (summary: string): VerificationDiagnosis => ({
  kind: "check-failed",
  summary,
  jobs: [
    {
      id: 8,
      attempt: 2,
      name: "Validation",
      step: 1,
      stepName: "test",
      output: "Expected 200, received 500",
    },
  ],
});

const markStoppedChange = (sql: SqlExecutor, changeId: string, stopId: string) =>
  sql`UPDATE kabiro.change SET session_state='stopped', meta=meta || jsonb_build_object('sessionStopId', ${stopId}::text) WHERE id=${changeId}`;

async function setupDelivery(f: ReviewFixture) {
  const sql = f.database.client;
  const reviews: string[] = [];
  const corrections: string[] = [];
  await seedChangePullRequest(sql, f.changeID, f.commit, { title: "Candidate PR" });
  const forge = {
    getDefaultBranch: async () => ({ name: "main", headSha: sha("a") }),
    getPullRequest: async () => ({
      number: 1,
      url: "https://forge.invalid/owned/repo/pulls/1",
      headSha: f.commit,
      merged: false,
    }),
    getFile: async () => "name: verify\n",
    listActionRuns: async () => [],
    deleteRunner: async () => {},
  } as unknown as ForgeClient;

  const controller = createDeliveryController(
    f.database,
    {
      startVerification: async () => null,
      startStagingReplacement: async () => null,
      pause: async () => null,
      stop: async () => null,
    },
    {
      review: async (_cid, reviewID) => {
        reviews.push(reviewID);
      },
      prompt: async (_cid, text) => {
        corrections.push(text);
      },
    },
    async () => {},
    { owner: "owned", client: forge },
  );
  const service = createDeliveryService({
    access: createAccessController(f.database),
    controller,
  });

  async function complete(result: ReturnType<typeof candidateReviewResultInput.parse>) {
    const turn = await f.activeReview();
    await f.turns.settle(turn.id, turn.ownerToken, "completed", result.summary, async (tx) => {
      await tx`UPDATE kabiro.candidate_review SET state=${result.verdict}, result=${JSON.stringify(result)}::text::jsonb, completed_at=now() WHERE id=${f.reviewID}`;
      await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
    });
  }

  return {
    ...f,
    sql,
    controller,
    service,
    reviews,
    corrections,
    complete,
  };
}

const withDelivery = (fn: (f: Awaited<ReturnType<typeof setupDelivery>>) => Promise<void>) =>
  withOwnedResource(candidateReviewFixture, async (base) => {
    const f = await setupDelivery(base);
    try {
      await fn(f);
    } finally {
      await f.controller.close();
    }
  });

describe("Candidate review delivery gating", () => {
  test(
    "comments allow Delivery while open or implemented review Threads block until resolved",
    () =>
      withDelivery(async (f) => {
        await f.complete(deliveryPassed);
        const human = createVisualReviewController(f.database);
        await human.create(f.changeID, f.userID, {
          commandId: uid(),
          kind: "comment",
          body: "Looks good.",
        });
        const thread = await human.create(f.changeID, f.userID, {
          commandId: uid(),
          kind: "thread",
          body: "Check empty state.",
        });
        expect((await f.controller.get(f.changeID))?.["openReviewThreads"]).toBe(1);
        await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow(
          "open review Threads",
        );
        await f.sql`UPDATE kabiro.review_feedback SET state='implemented' WHERE id=${fixtureValue(thread.feedbackId, "thread.feedbackId")}`;
        await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow(
          "open review Threads",
        );
        await human.update(f.changeID, f.userID, {
          commandId: uid(),
          feedbackId: thread.feedbackId,
          expectedVersion: 1,
          action: "resolve",
        });
        await f.controller.approve(f.changeID, f.userID);
        expect((await f.controller.get(f.changeID))?.["approvedAt"]).toBeDefined();
      }),
    60_000,
  );

  test(
    "settled Stop resumes submitted checks and retryCandidateReview retries incomplete review",
    () =>
      withDelivery(async (f) => {
        const stopID = uid();
        await markStoppedChange(f.sql, f.changeID, stopID);
        expect(await f.service.get(f.userID, f.changeID)).toMatchObject({ checksStopId: stopID });

        await f.service.resumeChecks(f.userID, f.changeID, {
          commandId: uid(),
          verificationId: f.verificationID,
          stopId: stopID,
        });
        const [resumed] = await f.sql<{ state: string }[]>`
          SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`;
        expect(resumed?.state).toBe("committed");

        await f.complete(deliveryIncomplete);
        const retryCmd = uid();
        await f.service.retryReview(f.userID, f.changeID, {
          commandId: retryCmd,
          reviewId: f.reviewID,
        });
        await f.service.retryReview(f.userID, f.changeID, {
          commandId: retryCmd,
          reviewId: f.reviewID,
        });
        expect(f.reviews).toContain(retryCmd);
        const [newRev] = await f.sql<{ ordinal: number }[]>`
          SELECT ordinal FROM kabiro.candidate_review WHERE id=${retryCmd}`;
        expect(newRev?.ordinal).toBe(2);
      }),
    60_000,
  );

  test(
    "changes-requested review blocks Delivery and prompts automatic repair once",
    () =>
      withDelivery(async (f) => {
        await f.complete(deliveryChangesRequested);
        await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow(
          "not eligible for delivery",
        );
        await f.controller.reconcile(f.changeID);
        expect(f.corrections).toHaveLength(1);
        expect(f.corrections[0]).toContain("Null crash on empty input");
        await f.controller.reconcile(f.changeID);
        expect(f.corrections).toHaveLength(1);
      }),
    60_000,
  );
});

describe("Candidate review source tools and Verification diagnostics", () => {
  test(
    "candidate review source tools stay pinned to exact commit and never read checkout",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const files = new Map<string, string>([
          [`${sha("a")}:src/app.ts`, "export const add = (a: number, b: number) => a - b;\n"],
          [`${f.commit}:src/app.ts`, "export const add = (a: number, b: number) => a + b;\n"],
        ]);
        const forge = {
          listFiles: async (_repo: unknown, ref: string) => [
            { path: "src/app.ts", sha: ref, size: files.get(`${ref}:src/app.ts`)?.length ?? 0 },
          ],
          getFile: async (_repo: unknown, path: string, ref: string) =>
            files.get(`${ref}:${path}`) ?? "",
          getDefaultBranch: async () => ({ name: "main", headSha: sha("a") }),
        } as unknown as ForgeClient;

        const reviewCtl = createCandidateReviewController(f.database, forge);
        const turn = await f.activeReview();
        const readResult = await reviewCtl.call(
          turn.id,
          turn.ownerToken,
          {
            name: "review_read",
            arguments: { path: "src/app.ts", revision: "candidate", startLine: 1, lines: 20 },
          },
          1,
        );
        expect(JSON.stringify(readResult.content)).toContain("a + b");
        const baseResult = await reviewCtl.call(
          turn.id,
          turn.ownerToken,
          {
            name: "review_read",
            arguments: { path: "src/app.ts", revision: "base", startLine: 1, lines: 20 },
          },
          2,
        );
        expect(JSON.stringify(baseResult.content)).toContain("a - b");
      }),
    60_000,
  );

  test(
    "verification tools bind check output to the exact failed job and refuse review turns",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const tools = createVerificationTools(f.database, {
          readVerificationLog: async () => ({
            output: "line 1\nExpected 200, received 500\n",
            nextOffset: null,
          }),
        } as unknown as ForgeClient);
        const reviewTurn = await f.activeReview();
        expect(await tools.tools(reviewTurn.id)).toEqual([]);
        await expect(
          tools.call(reviewTurn.id, reviewTurn.ownerToken, {
            name: "verification_read",
            arguments: {
              verificationId: f.verificationID,
              jobId: 8,
              attempt: 2,
              step: 1,
              offset: 0,
            },
          }),
        ).rejects.toMatchObject({ code: "forbidden" });

        await f.turns.settle(
          reviewTurn.id,
          reviewTurn.ownerToken,
          "completed",
          "Review finished",
          async (tx) => {
            await tx`UPDATE kabiro.candidate_review SET state='incomplete', completed_at=now() WHERE id=${f.reviewID}`;
            await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
          },
        );
        const failedVerificationID = uid();
        const failedCommit = sha("e");
        const diag = checkFailedDiagnosis("Validation job failed");
        await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,
          action_run_id,created_by,state,summary,completed_at,meta)
          VALUES(${failedVerificationID},${f.changeID},${failedCommit},1,7,${f.userID},'failed',${diag.summary},now(),
            ${JSON.stringify({ diagnosis: diag })}::text::jsonb)`;
        const repair = await createChangeAdmission(f.database, buildModelID).admit(
          f.changeID,
          f.userID,
          {
            kind: "change-repair",
            commandId: failedVerificationID,
            text: "Fix the failed validation job.",
          },
        );
        const repairTurn = await f.turns.claimPending(repair.turn.id);
        if (!repairTurn?.ownerToken) throw new Error("Missing repair lease");
        await sql`UPDATE kabiro.change SET session_active_turn_id=${repairTurn.id} WHERE id=${f.changeID}`;
        expect((await tools.tools(repairTurn.id)).map((t) => t.name)).toEqual([
          "verification_read",
        ]);
        const result = await tools.call(repairTurn.id, repairTurn.ownerToken, {
          name: "verification_read",
          arguments: {
            verificationId: failedVerificationID,
            jobId: 8,
            attempt: 2,
            step: 1,
            offset: 0,
          },
        });
        expect(JSON.stringify(result.content)).toContain("Expected 200, received 500");
        await expect(
          tools.call(repairTurn.id, repairTurn.ownerToken, {
            name: "verification_read",
            arguments: {
              verificationId: failedVerificationID,
              jobId: 9,
              attempt: 2,
              step: 1,
              offset: 0,
            },
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }),
    60_000,
  );
});
