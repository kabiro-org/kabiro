import { describe, expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import { candidateReviewResultInput } from "#domain/review";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createVerificationTools } from "../../apps/kabiro/src/agents/agent/verification-tools";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import {
  mockDelivery,
  mockForge,
  seedChangePullRequest,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { fixtureValue } from "../fixtures/value";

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

async function setupDelivery(f: Awaited<ReturnType<typeof candidateReviewFixture>>) {
  const sql = f.database.client;
  const [reviews, corrections] = [[] as string[], [] as string[]];
  await seedChangePullRequest(sql, f.changeID, f.commit, { title: "Candidate PR" });
  const controller = await mockDelivery(
    f.database,
    {
      getPullRequest: async () => ({
        number: 1,
        url: "https://forge.invalid/owned/repo/pulls/1",
        headSha: f.commit,
        merged: false,
      }),
    },
    {
      agent: {
        review: async (_cid, reviewID) => void reviews.push(reviewID),
        prompt: async (_cid, text) => void corrections.push(text),
      },
    },
  );
  const complete = async (
    result: ReturnType<typeof candidateReviewResultInput.parse>,
    reviewID = f.reviewID,
  ) => {
    const turn = await f.activeReview(reviewID);
    await f.turns.settle(turn.id, "completed", result.summary, async (tx) => {
      await tx.execute(
        expression`UPDATE kabiro.candidate_review SET state=${result.verdict}, result=${JSON.stringify(result)}::text::jsonb, completed_at=now() WHERE id=${reviewID}`,
      );
      await tx.execute(
        expression`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`,
      );
    });
  };
  return { ...f, sql, controller, reviews, corrections, complete };
}

describe("Candidate review delivery, source tools, and verification diagnostics", () => {
  test(
    "delivery gates open/implemented threads, resumes stopped checks, retries incomplete review, and repairs changes-requested once",
    () =>
      withOwnedResource(candidateReviewFixture, async (base) => {
        const f = await setupDelivery(base);
        try {
          // 1. Stopped checks resume cleanly; incomplete review retries idempotently.
          await f.sql`UPDATE kabiro.change SET session_state='stopped' WHERE id=${f.changeID}`;
          await f.controller.retryStepView(f.userID, f.changeID, uid(), { kind: "resume-checks" });
          expect(
            (
              await f.sql<
                { state: string }[]
              >`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`
            )[0]?.state,
          ).toBe("committed");

          await f.complete(reviewResult("incomplete"));
          const retryCmd = uid();
          for (let i = 0; i < 2; i++)
            await f.controller.retryStepView(f.userID, f.changeID, retryCmd, {
              kind: "review",
              previousReviewID: f.reviewID,
            });
          expect(f.reviews).toContain(retryCmd);
          expect(
            (
              await f.sql<
                { ordinal: number }[]
              >`SELECT ordinal FROM kabiro.candidate_review WHERE id=${retryCmd}`
            )[0]?.ordinal,
          ).toBe(2);

          // 2. Changes-requested blocks delivery and prompts repair once.
          await f.complete(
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
          await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow(
            "not eligible for delivery",
          );
          await f.controller.reconcile(f.changeID);
          await f.controller.reconcile(f.changeID);
          expect(f.corrections).toHaveLength(1);
          expect(f.corrections[0]).toContain("Null crash on empty input");

          // 3. Passing review allows comments; open or implemented threads block until resolved.
          const passID = uid();
          await f.sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,ordinal,supersedes_id,created_by)
          VALUES(${passID},${f.verificationID},${f.changeID},${f.commit},${sha("a")},3,${retryCmd},${f.userID})`;
          await f.complete(reviewResult("passed"), passID);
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
        } finally {
          await f.controller.close();
        }
      }),
    60_000,
  );

  test(
    "review source tools pin exact commit, project recording scenarios, and verification tools bind exact failed job",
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

        const reviewCtl = createCandidateReviewController(f.database, forge);
        const vTools = createVerificationTools(f.database, forge);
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
        expect(
          JSON.stringify(
            (
              await reviewCtl.call(turn.id, {
                name: "review_read",
                arguments: { path: "src/app.ts", revision: "base", startLine: 1, lines: 20 },
              })
            ).content,
          ),
        ).toContain("a - b");

        // Review turns cannot call verification_read.
        expect(await vTools.tools(turn.id)).toEqual([]);
        await expect(
          vTools.call(turn.id, {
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

        // Scenario timeline projection across browser & source scenarios.
        const browserSessionID = uid();
        await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,browser_session_id,kind,commit_sha,state,duration_ms)
        VALUES(${uid()},${f.changeID},${f.reviewID},${browserSessionID},'recording',${f.commit},'complete',8000)`;
        for (const s of [
          {
            id: "empty-form",
            title: "Empty form shows validation error",
            category: "error",
            kind: "app",
            expected: "Inline validation",
            observed: "Validation error.",
            browser: {
              call: { name: "browser_click" as const, arguments: { uid: "@e1" } },
              ms: 1200,
            },
          },
          {
            id: "submit-ok",
            title: "Valid form saves item",
            category: "normal",
            kind: "app",
            expected: "Item saved",
            observed: "Saved banner.",
            browser: {
              call: { name: "browser_snapshot" as const, arguments: {} },
              ms: 4500,
            },
          },
          {
            id: "source-check",
            title: "Adder source check",
            category: "normal",
            kind: "source",
            expected: "Uses addition",
            observed: "Verified a + b.",
          },
        ] as const) {
          await reviewCtl.call(turn.id, {
            name: "review_scenario",
            arguments: {
              id: s.id,
              title: s.title,
              category: s.category,
              observationKind: s.kind,
              criterion: 1,
              expected: s.expected,
            },
          });
          if ("browser" in s)
            await reviewCtl.observeBrowser(turn.id, s.browser.call, {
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
                recordingTimeMs: s.browser.ms,
              },
            });
          await reviewCtl.call(turn.id, {
            name: "review_scenario_result",
            arguments: { id: s.id, status: "passed", observed: s.observed },
          });
        }
        expect(
          (
            await sql<
              { evidence: unknown[] }[]
            >`SELECT evidence FROM kabiro.candidate_review WHERE id=${f.reviewID}`
          )[0]?.evidence,
        ).toEqual([]);
        expect(
          (await createVisualReviewController(f.database).get(f.changeID, f.userID)).scenarios,
        ).toEqual([
          expect.objectContaining({
            id: "empty-form",
            status: "passed",
            startedMs: 1200,
            endedMs: 4500,
            hasRecordingPosition: true,
          }),
          expect.objectContaining({
            id: "submit-ok",
            status: "passed",
            startedMs: 4500,
            endedMs: 8000,
            hasRecordingPosition: true,
          }),
          expect.objectContaining({
            id: "source-check",
            observationKind: "source",
            status: "passed",
            startedMs: 0,
            endedMs: null,
            hasRecordingPosition: false,
          }),
        ]);

        // Repair turn binds verification_read strictly to the exact failed job.
        await f.turns.settle(turn.id, "completed", "Done", async (tx) => {
          await tx.execute(
            expression`UPDATE kabiro.candidate_review SET state='incomplete', completed_at=now() WHERE id=${f.reviewID}`,
          );
          await tx.execute(
            expression`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`,
          );
        });
        const failedVerificationID = uid();
        const diag = {
          kind: "check-failed",
          summary: "Validation job failed",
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
        };
        await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,summary,completed_at,meta)
        VALUES(${failedVerificationID},${f.changeID},${sha("e")},1,7,${f.userID},'failed',${diag.summary},now(),${JSON.stringify({ diagnosis: diag })}::text::jsonb)`;
        const repair = await createChangeAdmission(f.database, buildModelID).admit(
          f.changeID,
          f.userID,
          { kind: "change-repair", commandId: failedVerificationID, text: "Fix." },
        );
        const repairTurn = fixtureValue(await f.turns.getPending(repair.turn.id), "repair turn");
        await sql`UPDATE kabiro.change SET session_active_turn_id=${repairTurn.id} WHERE id=${f.changeID}`;
        expect((await vTools.tools(repairTurn.id)).map((t) => t.name)).toEqual([
          "verification_read",
        ]);
        expect(
          JSON.stringify(
            (
              await vTools.call(repairTurn.id, {
                name: "verification_read",
                arguments: {
                  verificationId: failedVerificationID,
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
