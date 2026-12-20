import { describe, expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import { candidateReviewResultInput, type VisualReview } from "#domain/review";
import { runtimeIdentity } from "#domain/runtime";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createVerificationTools } from "../../apps/kabiro/src/agents/agent/verification-tools";
import { deliveryViewSchema } from "../../apps/kabiro/src/coding/delivery/contracts";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createChangeIntegration } from "../../apps/kabiro/src/coding/delivery/integration";
import { retryDeliveryStep } from "../../apps/kabiro/src/coding/delivery/retry";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { candidateReviewFixture, createBuildBrowserFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import {
  claimAndDispatchTurn,
  createNativeServerCaller,
  mockForge,
  deliveryPromotionJson as promotionRow,
  seedVerification,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

const webmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const sampleJpeg = () => {
  const b = new Uint8Array(32);
  b.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  return b;
};

const reviewResult = (
  verdict: "passed" | "changes-requested" | "incomplete",
  findings: unknown[] = [],
) =>
  candidateReviewResultInput.parse({
    verdict,
    summary: `Review ${verdict}.`,
    criteria: [
      {
        criterion: 1,
        status:
          verdict === "passed" ? "passed" : verdict === "incomplete" ? "unverified" : "failed",
        evidence: "Checked.",
      },
    ],
    findings,
    ui: "not-applicable",
  });

async function completeReview(
  f: Awaited<ReturnType<typeof candidateReviewFixture>>,
  result: ReturnType<typeof candidateReviewResultInput.parse>,
  reviewID = f.reviewID,
) {
  const turn = await f.activeReview(reviewID);
  await f.turns.settle(turn.id, "completed", result.summary, async (tx) => {
    await tx.execute(
      expression`UPDATE kabiro.verification SET review_state=${result.verdict}, review_result=${JSON.stringify(result)}::text::jsonb, review_completed_at=now() WHERE review_id=${reviewID}`,
    );
    await tx.execute(
      expression`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`,
    );
  });
}

describe("Candidate review, visual review, integration, delivery & verification tools", () => {
  test(
    "delivery gates threads, retries review, repairs changes-requested once, integrates main, merges fast-forward, and promotes staging",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const [reviews, corrections] = [[] as string[], [] as string[]];
        let [merged, retired] = [false, false];
        const [main, integrated, replacementID] = [sha("e"), sha("f"), uid()];
        let currentCommit = f.commit;
        await sql`UPDATE kabiro.change SET pull_request_number = 1, pull_request_url = 'https://forge.invalid/owned/review/pulls/1' WHERE id=${f.changeID}`;
        const ctl = createDeliveryController(
          f.database,
          {
            startVerification: async () => null,
            pause: async () => null,
            stop: async () => null,
            startStagingReplacement: async (promoID) => {
              await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,generation,revision,isolated_kind,isolated_owner_id,state,created_by,atespace,actor_name)
                VALUES(${replacementID},${f.projectID},1,${integrated},'staging',${promoID},'ready',${f.userID},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${replacementID.replaceAll("-", "")}`})`;
              await sql`UPDATE kabiro.change SET staging_promotion=staging_promotion || jsonb_build_object('replacementRuntimeAttemptId',${replacementID}::text) WHERE id=${f.changeID} AND staging_promotion->>'id'=${promoID}`;
              return { id: replacementID, state: "ready" } as never;
            },
          },
          {
            review: async (_cid, reviewID) => void reviews.push(reviewID),
            prompt: async (_cid, text) => void corrections.push(text),
          },
          async () => {
            retired = true;
          },
          {
            owner: "owned",
            client: mockForge({
              getDefaultBranch: async () => ({ name: "main", headSha: merged ? integrated : main }),
              getPullRequest: async () => ({
                number: 1,
                url: "https://forge.invalid/owned/repo/pulls/1",
                headSha: currentCommit,
                merged,
              }),
              mergeFastForward: async () => {
                merged = true;
                return { headSha: integrated };
              },
            }),
          },
        );
        try {
          await sql`UPDATE kabiro.change SET session_state='stopped' WHERE id=${f.changeID}`;
          await ctl.retryStepView(f.userID, f.changeID, uid(), { kind: "resume-checks" });
          await completeReview(f, reviewResult("incomplete"));
          const retryCmd = uid();
          for (let i = 0; i < 2; i++)
            await ctl.retryStepView(f.userID, f.changeID, retryCmd, {
              kind: "review",
              previousReviewID: f.reviewID,
            });
          expect(reviews).toContain(retryCmd);
          await completeReview(
            f,
            reviewResult("changes-requested", [
              {
                severity: "blocking",
                title: "Null crash on empty input",
                path: "src/app.ts",
                line: 12,
                explanation: "Throws TypeError.",
                reproduction: "handler('')",
              },
            ]),
            retryCmd,
          );
          await expect(ctl.approve(f.changeID, f.userID)).rejects.toThrow("not eligible");
          await ctl.reconcile(f.changeID);
          await ctl.reconcile(f.changeID);
          expect([
            corrections.length,
            corrections[0]?.includes("Null crash on empty input"),
          ]).toEqual([1, true]);

          const actions: string[] = [];
          f.hub.parentOperation = async (_a, msg) => {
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
          await expect(
            createReviewAdmission(f.database)(f.changeID, retryCmd, f.userID),
          ).rejects.toThrow("current verified candidate");

          const conflictPrompts: string[] = [];
          f.hub.parentOperation = async () => {
            throw new RuntimeParentOperationError(
              "git-prepare-integration",
              "integration has conflicts",
            );
          };
          expect(
            await createChangeIntegration(
              f.database,
              f.hub,
              { prompt: async (_c, t) => void conflictPrompts.push(t) },
              { startPersisted: async () => null },
            ).reconcile(f.changeID, sha("9")),
          ).toBe(false);
          expect(conflictPrompts[0]).toContain("Git reported conflicts");
          await sql`UPDATE kabiro.change SET failure=NULL WHERE id=${f.changeID}`;

          const [v2, r2] = [uid(), uid()];
          currentCommit = integrated;
          await seedVerification(sql, f.changeID, integrated, f.userID, {
            id: v2,
            state: "succeeded",
          });
          await sql`UPDATE kabiro.verification SET review_id=${r2},review_state='pending',review_base_sha=${main},review_created_by=${f.userID},review_repair_command_id=${uid()} WHERE id=${v2}`;
          await completeReview(f, reviewResult("passed"), r2);

          const human = createVisualReviewController(f.database);
          const thread = await human.create(f.changeID, f.userID, {
            commandId: uid(),
            kind: "thread",
            body: "Check empty state.",
          });
          await expect(ctl.approve(f.changeID, f.userID)).rejects.toThrow("open review Threads");
          await human.update(f.changeID, f.userID, {
            commandId: uid(),
            feedbackId: fixtureValue(thread.feedbackId, "feedbackId"),
            expectedVersion: 1,
            action: "resolve",
          });

          await ctl.approve(f.changeID, f.userID);
          await ctl.reconcile(f.changeID);
          expect([
            merged,
            retired,
            deliveryViewSchema.parse(await ctl.get(f.changeID)).promotionState,
          ]).toEqual([true, true, "succeeded"]);
        } finally {
          await ctl.close();
        }
      }),
    60_000,
  );

  test(
    "review source tools, visual feedback/media/recording lifecycle, verification_read, and bootstrap/promotion retry",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const files = new Map<string, string>([
          [`${sha("a")}:src/app.ts`, "export const add = (a: number, b: number) => a - b;\n"],
          [`${f.commit}:src/app.ts`, "export const add = (a: number, b: number) => a + b;\n"],
        ]);
        const forge = mockForge({
          listFiles: async (_r: unknown, ref: string) => [
            { path: "src/app.ts", sha: ref, size: files.get(`${ref}:src/app.ts`)?.length ?? 0 },
          ],
          getFile: async (_r: unknown, path: string, ref: string) =>
            files.get(`${ref}:${path}`) ?? "",
          readVerificationLog: async () => ({
            output: "line 1\nExpected 200, received 500\n",
            nextOffset: null,
          }),
        });
        const media = createReviewMedia(f.database, memoryPrivateObjects());
        const visual = createVisualReviewController(f.database, (id) => media.bytes(id));
        const reviewCtl = createCandidateReviewController(f.database, forge);
        const vTools = createVerificationTools(f.database, forge);

        // 1. Visual feedback server functions, optimistic versioning, revision dispatch & tools.
        const native = await createNativeServerCaller(
          {
            origin: "https://review.test",
            services: {
              review: {
                get: visual.get,
                create: visual.create,
                update: visual.update,
                send: (userID, changeID, input) =>
                  visual.dispatch(
                    changeID,
                    userID,
                    input,
                    async (tx, text, commandId) =>
                      (
                        await createChangeAdmission(f.database, buildModelID).admitIn(
                          tx,
                          changeID,
                          userID,
                          { kind: "change-prompt", commandId, text },
                        )
                      ).turn.id,
                  ),
              },
            } as KabiroServices,
            session: async () => ({ user: { id: f.userID } }),
            maintenance: async () => false,
          },
          undefined,
          "Review command result",
        );
        const outcome = z.object({
          feedbackId: z.string().nullish(),
          turnId: z.string().nullish(),
        });
        const feedbackId = fixtureValue(
          outcome.parse(
            await native("createReviewFeedback", {
              id: f.changeID,
              input: { commandId: uid(), kind: "thread", body: "The empty state loses the form." },
            }),
          ).feedbackId,
          "feedbackId",
        );
        expect(
          ((await native("getVisualReview", f.changeID)) as VisualReview).feedback,
        ).toHaveLength(1);
        await native("updateReviewFeedback", {
          id: f.changeID,
          input: {
            commandId: uid(),
            feedbackId,
            expectedVersion: 1,
            action: "reply",
            body: "Keep inputs.",
          },
        });
        await expect(
          native("updateReviewFeedback", {
            id: f.changeID,
            input: { commandId: uid(), feedbackId, expectedVersion: 1, action: "resolve" },
          }),
        ).rejects.toThrow("Reload");
        const revTurnId = fixtureValue(
          outcome.parse(
            await native("sendReviewRevision", {
              id: f.changeID,
              input: { commandId: uid(), feedback: [{ id: feedbackId, version: 2 }] },
            }),
          ).turnId,
          "turnId",
        );
        await claimAndDispatchTurn(f.database, revTurnId, {
          onPrep: async (id) => {
            await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${id}`;
            await sql`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
          },
        });
        expect(await visual.tools(revTurnId)).toHaveLength(3);
        const readRes = await visual.call(revTurnId, {
          name: "feedback_read",
          arguments: { feedbackId },
        });
        expect(readRes.content[0]?.type === "text" && readRes.content[0].text).toContain(
          "empty state",
        );
        await visual.call(revTurnId, { name: "feedback_implemented", arguments: { feedbackId } });
        await native("updateReviewFeedback", {
          id: f.changeID,
          input: { commandId: uid(), feedbackId, expectedVersion: 3, action: "resolve" },
        });
        expect((await visual.get(f.changeID, f.userID)).feedback[0]?.state).toBe("resolved");
        await f.turns.settle(revTurnId, "completed", "Done");
        await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;

        // 2. Review source reads, scenario timeline, recording range reads/stills/sweep, and browser recording capture.
        const turn = await f.activeReview();
        expect(
          JSON.stringify(
            (
              await reviewCtl.call(turn.id, {
                name: "review_read",
                arguments: { path: "src/app.ts", revision: "candidate", startLine: 1, lines: 20 },
              })
            ).content,
          ),
        ).toContain("a + b");
        expect(await vTools.tools(turn.id)).toEqual([]);

        const [browserSessionID, recID, orphanID] = [uid(), uid(), uid()];
        const cues = [
          {
            tMs: 120,
            kind: "click" as const,
            region: { x: 0.1, y: 0.2, width: 0.15, height: 0.08 },
            label: "Save",
          },
        ];
        await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,browser_session_id,kind,commit_sha,state,duration_ms) VALUES(${uid()},${f.changeID},${f.reviewID},${browserSessionID},'recording',${f.commit},'complete',8000)`;
        for (const mid of [recID, orphanID])
          await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state) VALUES(${mid},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
        const proof = await media.stage(recID, webmHeader);
        await f.database.db.transaction((tx) =>
          media.complete(proof, 1500, tx, "Unchanged frames shortened.", cues),
        );
        expect([
          (await media.read(f.changeID, f.userID, recID, null)).status,
          (await media.read(f.changeID, f.userID, recID, "bytes=0-3")).status,
          (await media.read(f.changeID, f.userID, recID, "bytes=999-1000")).status,
        ]).toEqual([200, 206, 416]);
        expect((await visual.get(f.changeID, f.userID)).cues).toEqual(cues);
        const [stillID, jpeg] = [uid(), sampleJpeg()];
        await Promise.all(
          [0, 1].map(() =>
            media.still(
              f.changeID,
              f.userID,
              { source: "preview", attemptId: f.attemptID },
              jpeg,
              stillID,
            ),
          ),
        );
        await media.stage(orphanID, new Uint8Array([1, 2, 3]));
        expect([
          await media.sweep(),
          (await media.read(f.changeID, f.userID, orphanID, null)).status,
        ]).toEqual([true, 404]);

        await reviewCtl.call(turn.id, {
          name: "review_scenario",
          arguments: {
            id: "empty-form",
            title: "Empty form shows validation error",
            category: "error",
            observationKind: "app",
            criterion: 1,
            expected: "Inline validation",
          },
        });
        await reviewCtl.observeBrowser(
          turn.id,
          { name: "browser_click", arguments: { uid: "@e1" } },
          {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              sessionId: browserSessionID,
              turnId: turn.id,
              runtimeAttemptId: f.attemptID,
              generation: 1,
              app: "app",
              headCommit: f.commit,
              workingTreeModified: false,
              observedAt: new Date().toISOString(),
              recordingTimeMs: 1200,
            },
          },
        );
        await reviewCtl.call(turn.id, {
          name: "review_scenario_result",
          arguments: { id: "empty-form", status: "passed", observed: "Validation error." },
        });
        expect((await visual.get(f.changeID, f.userID)).scenarios[0]).toMatchObject({
          id: "empty-form",
          status: "passed",
          startedMs: 1200,
          endedMs: 8000,
        });

        const recActions: string[] = [];
        f.hub.parentOperation = async (_a, op) => {
          recActions.push(op.action);
          const scope = JSON.parse(String(op["data"]));
          if (op.action === "browser-call")
            return {
              data: JSON.stringify({
                content: [{ type: "text", text: "App" }],
                structuredContent: {
                  sessionId: scope.sessionId,
                  turnId: scope.turnId,
                  runtimeAttemptId: f.attemptID,
                  generation: 1,
                  app: "app",
                  headCommit: f.commit,
                  workingTreeModified: false,
                  observedAt: new Date().toISOString(),
                },
              }),
            };
          if (op.action === "browser-recording-start")
            return { data: JSON.stringify({ startedAt: new Date().toISOString() }) };
          if (op.action === "browser-recording-finish")
            return { data: JSON.stringify({ bytes: webmHeader.length, durationMs: 1000 }) };
          if (op.action === "browser-recording-download")
            return { data: webmHeader.toString("base64") };
          return {};
        };
        const browser = createBuildBrowserFixture(f.database, f.hub, "owned-secret", media);
        const grant = await browser.prepare(turn.id);
        const auth = fixtureValue(
          await browser.authorizeRuntime(grant.attemptID, turn.id, `Bearer ${grant.runtimeBearer}`),
          "auth",
        );
        await browser.call(auth.session, { name: "browser_open", arguments: { app: "app" } });
        await browser.finishTurnRecording(turn.id);
        await browser.closeTurn(turn.id);
        expect(recActions).toEqual(
          expect.arrayContaining(["browser-recording-start", "browser-recording-finish"]),
        );

        // 3. Repair turn binds verification_read strictly to exact failed job + bootstrap/promotion retries.
        await f.turns.settle(turn.id, "completed", "Done", async (tx) => {
          await tx.execute(
            expression`UPDATE kabiro.verification SET review_state='incomplete', review_completed_at=now() WHERE review_id=${f.reviewID}`,
          );
          await tx.execute(
            expression`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`,
          );
        });
        const failedVerID = uid();
        const diag = {
          kind: "check-failed",
          summary: "Validation job failed",
          jobs: [
            { id: 8, attempt: 2, name: "Validation", step: 1, stepName: "test", output: "Err" },
          ],
        };
        await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,summary,completed_at,diagnosis)
        VALUES(${failedVerID},${f.changeID},${sha("e")},1,7,${f.userID},'failed',${diag.summary},now(),${JSON.stringify(diag)}::text::jsonb)`;
        const repair = await createChangeAdmission(f.database, buildModelID).admit(
          f.changeID,
          f.userID,
          { kind: "change-repair", commandId: failedVerID, text: "Fix." },
        );
        const repairTurn = fixtureValue(await f.turns.getPending(repair.turn.id), "repair turn");
        await sql`UPDATE kabiro.change SET session_active_turn_id=${repairTurn.id} WHERE id=${f.changeID}`;
        expect(
          JSON.stringify(
            (
              await vTools.call(repairTurn.id, {
                name: "verification_read",
                arguments: {
                  verificationId: failedVerID,
                  jobId: 8,
                  attempt: 2,
                  step: 1,
                  offset: 0,
                },
              })
            ).content,
          ),
        ).toContain("Expected 200, received 500");
        await expect(
          vTools.call(repairTurn.id, {
            name: "verification_read",
            arguments: { verificationId: failedVerID, jobId: 9, attempt: 2, step: 1, offset: 0 },
          }),
        ).rejects.toMatchObject({ code: "forbidden" });

        const nativeJobs = await nativeJobsFixture(f.database, f.projectID);
        try {
          const verID = await seedVerification(sql, f.changeID, f.commit, f.userID, {
            state: "pending",
            runnerUuid: uid(),
            runnerToken: "tok",
            runnerJobHandle: "job-1",
          });
          const attemptID = await nativeJobs.startVerification(verID, f.userID);
          await nativeJobs.stop(attemptID);
          await sql`UPDATE kabiro.verification SET state='failed',completed_at=now(),diagnosis=${JSON.stringify({ kind: "execution-failed", runtimeAttemptId: attemptID, summary: "no space", jobs: [] })}::text::jsonb WHERE id=${verID}`;
          expect(
            await retryDeliveryStep(f.database, f.changeID, f.userID, uid(), {
              kind: "bootstrap",
              verificationID: verID,
              runtimeAttemptID: attemptID,
            }),
          ).toBe(true);
          await sql`UPDATE kabiro.verification SET runner_uuid=${uid()}, runner_token='tok-2' WHERE id=${verID}`;
          expect(await nativeJobs.startVerification(verID, f.userID)).toBe(
            runtimeIdentity(verID, 2).attemptID,
          );

          const [promoID, failedReplID] = [uid(), uid()];
          await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,generation,revision,isolated_kind,isolated_owner_id,state,created_by,atespace,actor_name)
          VALUES(${failedReplID},${f.projectID},1,${f.commit},'staging',${promoID},'stopped',${f.userID},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${failedReplID.replaceAll("-", "")}`})`;
          const promoJson = JSON.stringify({
            ...JSON.parse(
              promotionRow({
                id: promoID,
                changeID: f.changeID,
                commitSha: f.commit,
                state: "failed",
                userID: f.userID,
              }),
            ),
            replacementRuntimeAttemptId: failedReplID,
          });
          await sql`UPDATE kabiro.change SET state='delivering',delivery_approval=${JSON.stringify({ id: uid(), verificationId: uid(), commitSha: f.commit, approvedBy: f.userID, approvedAt: new Date().toISOString(), candidateReviewId: null })}::jsonb,pull_request_number=1,merge_id=${uid()},merge_sha=${f.commit},merge_state='succeeded',staging_promotion=${promoJson}::text::jsonb WHERE id=${f.changeID}`;
          const retryPromoCmd = uid();
          const retryPromo = () =>
            retryDeliveryStep(f.database, f.changeID, f.userID, retryPromoCmd, {
              kind: "promotion",
              promotionID: promoID,
              defaultHead: async () => f.commit,
            });
          expect([await retryPromo(), await retryPromo()]).toEqual([true, false]);
        } finally {
          await nativeJobs.close();
        }
      }),
    60_000,
  );
});
