import { describe, expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import { candidateReviewResultInput, type VisualReview } from "#domain/review";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import {
  prepareBuildRun,
  prepareBuildRunIn,
  prepareReviewRun,
} from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createVerificationTools } from "../../apps/kabiro/src/agents/agent/verification-tools";
import { deliveryViewSchema } from "../../apps/kabiro/src/coding/delivery/contracts";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createChangeIntegration } from "../../apps/kabiro/src/coding/delivery/integration";
import { retryDeliveryStep } from "../../apps/kabiro/src/coding/delivery/promotion";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { RuntimeHub, RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  applyEnv,
  createNativeServerCaller,
  mockForge,
  openOwnedDatabase,
  seedTicketWorkspace,
  seedVerification,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { nativeJobsFixture } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";

async function candidateReviewFixture() {
  const ownedDb = await openOwnedDatabase();
  const { database } = ownedDb;
  const restoreEnv = applyEnv({
    KABIRO_FORGEJO_API_URL: "https://owned-build.kabiro.invalid/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
    KABIRO_FORGEJO_OWNER: "owned",
  });
  const owned = await seedTicketWorkspace(database, {
    repositoryUrl: "https://owned-build.kabiro.invalid/owned/review.git",
    withAdmin: true,
  });
  const sql = database.client;
  await prepareBuildRun(
    database,
    owned.changeID,
    owned.userID,
    { kind: "change-start", commandId: uid() },
    { model: buildModelID },
  );
  const [commit, verificationID, reviewID] = [sha("d"), uid(), uid()];
  await sql`UPDATE kabiro.ticket SET head_sha=${commit}, delivery_state='verifying', updated_at=now() WHERE id=${owned.changeID}`;
  await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,pr_number,action_run_id,created_by,state,summary,completed_at,review_id,review_state) VALUES(${verificationID},${owned.changeID},${commit},1,1,${owned.userID},'succeeded','Owned exact CI',now(),${reviewID},'pending')`;
  const hub = new RuntimeHub(async () => {});
  hub.connected = () => true;
  hub.use = () => true;
  return {
    ...owned,
    hub,
    commit,
    verificationID,
    reviewID,
    async activeReview(targetID: string = reviewID) {
      if (!activeRuns.hasActiveChange(owned.changeID))
        await sql`UPDATE kabiro.ticket SET delivery_state='verifying', updated_at=now() WHERE id=${owned.changeID} AND delivery_state='reviewing'`;
      const prepared = await prepareReviewRun(
        database,
        owned.changeID,
        targetID,
        owned.userID,
        async () => ({
          modelId: buildModelID,
        }),
      );
      prepared.run.attemptId = owned.attemptID;
      if (!activeRuns.start(prepared.run)) throw new Error("Active review conflict");
      await sql`UPDATE kabiro.ticket SET opencode_session_id=${prepared.intent.sessionID}, delivery_state='reviewing', updated_at=now() WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.verification SET review_state='running', updated_at=now() WHERE review_id=${targetID}`;
      return { ...prepared.run, sessionID: prepared.intent.sessionID };
    },
    async dispose() {
      activeRuns.clearProject(owned.projectID);
      try {
        await ownedDb.dispose();
      } finally {
        restoreEnv();
      }
    },
  };
}

function createBuildBrowserFixture(
  database: Awaited<ReturnType<typeof candidateReviewFixture>>["database"],
  hub: RuntimeHub,
  secret: string,
  media?: Parameters<typeof createBuildBrowserController>[3],
) {
  return createBuildBrowserController(
    database,
    secret,
    {
      prepare: async (_scope, signal) => void signal?.throwIfAborted(),
      operation: (scope, operation) => hub.parentOperation(scope.attemptID, operation),
      openRecordingStream: async (scope, maxBytes) => {
        const raw = Buffer.from(
          String(
            (
              await hub.parentOperation(scope.attemptID, {
                operationId: uid(),
                action: "browser-recording-download",
                data: JSON.stringify({ maxBytes }),
              })
            )["data"] ?? "",
          ),
          "base64",
        );
        const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
        bytes.set(raw);
        return {
          body: new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(c) {
              c.enqueue(bytes);
              c.close();
            },
          }),
          contentLength: bytes.byteLength,
        };
      },
      close: async () => {},
    },
    media,
  );
}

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
  await f.database.db.transaction(async (tx) => {
    await tx.execute(
      expression`UPDATE kabiro.verification SET review_state=${result.verdict}, review_result=${JSON.stringify(result)}::text::jsonb, updated_at=now() WHERE review_id=${reviewID}`,
    );
    await tx.execute(
      expression`UPDATE kabiro.ticket SET delivery_state=${result.verdict === "passed" ? "ready" : "verifying"}, updated_at=now() WHERE id=${f.changeID}`,
    );
  });
  activeRuns.finish(turn.id);
}

describe("Candidate review, visual review, integration, delivery & verification tools", () => {
  test(
    "delivery gates threads, retries review, repairs changes-requested once, integrates main, merges fast-forward, and promotes staging",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const [reviews, corrections] = [[] as string[], [] as string[]];
        let [merged, retired, stagingRefreshed] = [false, false, false];
        const [main, integrated, replacementID] = [sha("e"), sha("f"), uid()];
        let currentCommit = f.commit;
        await sql`UPDATE kabiro.ticket SET pr_number = 1, pr_url = 'https://forge.invalid/owned/review/pulls/1' WHERE id=${f.changeID}`;
        const ctl = createDeliveryController(
          f.database,
          {
            startVerification: async () => null,
            pause: async () => null,
            stop: async () => null,
            ensureStaging: async () => {
              stagingRefreshed = true;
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
          await sql`UPDATE kabiro.ticket SET delivery_state='failed' WHERE id=${f.changeID}`;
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
            prepareReviewRun(f.database, f.changeID, retryCmd, f.userID, async () => ({
              modelId: buildModelID,
            })),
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
          await sql`UPDATE kabiro.ticket SET delivery_error=NULL WHERE id=${f.changeID}`;

          const [v2, r2] = [uid(), uid()];
          currentCommit = integrated;
          await seedVerification(sql, f.changeID, integrated, f.userID, {
            id: v2,
            state: "succeeded",
          });
          await sql`UPDATE kabiro.verification SET review_id=${r2},review_state='pending' WHERE id=${v2}`;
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
            stagingRefreshed,
            deliveryViewSchema.parse(await ctl.get(f.changeID)).promotionState,
          ]).toEqual([true, true, true, "succeeded"]);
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
                  visual.dispatch(changeID, userID, input, async (tx, text, commandId) => {
                    const prepared = await prepareBuildRunIn(
                      f.database,
                      tx,
                      changeID,
                      userID,
                      { kind: "change-prompt", commandId, text },
                      { model: buildModelID },
                    );
                    prepared.run.attemptId = f.attemptID;
                    activeRuns.start(prepared.run);
                    return prepared.run.id;
                  }),
              },
            } as KabiroServices,
            session: async () => ({ user: { id: f.userID } }),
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
        activeRuns.finish(revTurnId);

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
        await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,kind,commit_sha,state,duration_ms,created_at) VALUES(${uid()},${f.changeID},${f.reviewID},'recording',${f.commit},'complete',1000,now() - interval '1 hour')`;
        for (const mid of [recID, orphanID])
          await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,browser_session_id,kind,commit_sha,state) VALUES(${mid},${f.changeID},${f.reviewID},${mid === recID ? browserSessionID : null},'recording',${f.commit},'intended')`;
        const proof = await media.stage(recID, webmHeader);
        await f.database.db.transaction((tx) =>
          media.complete(proof, 8000, tx, "Unchanged frames shortened.", cues),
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
        const clickRegion = { x: 0.42, y: 0.55, width: 0.14, height: 0.06 };
        const fillRegion = { x: 0.25, y: 0.3, width: 0.32, height: 0.05 };
        f.hub.parentOperation = async (_a, op) => {
          recActions.push(op.action);
          const scope = JSON.parse(String(op["data"]));
          if (op.action === "browser-call") {
            const callName = scope.call?.name as string | undefined;
            return {
              data: JSON.stringify({
                content: [{ type: "text", text: "App" }],
                ...(callName === "browser_click"
                  ? { recordingTimeMs: 420, region: clickRegion, page: "/submitted" }
                  : callName === "browser_fill"
                    ? { recordingTimeMs: 850, region: fillRegion }
                    : callName === "browser_open" && scope.call?.arguments?.path === "/checkout"
                      ? { recordingTimeMs: 1200, page: "/checkout" }
                      : {}),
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
          }
          if (op.action === "browser-recording-start")
            return {
              data: JSON.stringify({ startedAt: new Date(Date.now() + 1_000).toISOString() }),
            };
          if (op.action === "browser-recording-finish")
            return { data: JSON.stringify({ bytes: webmHeader.length, durationMs: 1500 }) };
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
        await browser.call(auth.session, { name: "browser_click", arguments: { uid: "@e2" } });
        await browser.call(auth.session, {
          name: "browser_fill",
          arguments: { uid: "@e3", value: "demo" },
        });
        await browser.call(auth.session, {
          name: "browser_open",
          arguments: { app: "app", path: "/checkout" },
        });
        await browser.finishTurnRecording(turn.id);
        await browser.closeTurn(turn.id);
        expect(recActions).toEqual(
          expect.arrayContaining(["browser-recording-start", "browser-recording-finish"]),
        );
        expect((await visual.get(f.changeID, f.userID)).cues).toEqual([
          { tMs: 420, kind: "click", region: clickRegion },
          { tMs: 540, kind: "navigate", label: "/submitted" },
          { tMs: 850, kind: "fill", region: fillRegion },
          { tMs: 1200, kind: "navigate", label: "/checkout" },
        ]);

        // 3. Repair turn binds verification_read strictly to exact failed job + bootstrap/promotion retries.
        await sql`UPDATE kabiro.verification SET review_state='incomplete', updated_at=now() WHERE review_id=${f.reviewID}`;
        await sql`UPDATE kabiro.ticket SET delivery_state='verifying', updated_at=now() WHERE id=${f.changeID}`;
        activeRuns.finish(turn.id);
        const failedVerID = uid();
        const diag = {
          kind: "check-failed",
          summary: "Validation job failed",
          jobs: [
            { id: 8, attempt: 2, name: "Validation", step: 1, stepName: "test", output: "Err" },
          ],
        };
        await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,pr_number,action_run_id,created_by,state,summary,completed_at,diagnosis)
        VALUES(${failedVerID},${f.changeID},${sha("e")},1,7,${f.userID},'failed',${diag.summary},now(),${JSON.stringify(diag)}::text::jsonb)`;
        const repair = await prepareBuildRun(
          f.database,
          f.changeID,
          f.userID,
          { kind: "change-repair", commandId: failedVerID, text: "Fix." },
          { model: buildModelID },
        );
        activeRuns.start(repair.run);
        try {
          expect(
            JSON.stringify(
              (
                await vTools.call(repair.run.id, {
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
            vTools.call(repair.run.id, {
              name: "verification_read",
              arguments: {
                verificationId: failedVerID,
                jobId: 9,
                attempt: 2,
                step: 1,
                offset: 0,
              },
            }),
          ).rejects.toMatchObject({ code: "forbidden" });
        } finally {
          activeRuns.finish(repair.run.id);
        }

        const nativeJobs = await nativeJobsFixture(f.database, f.projectID);
        try {
          await sql`DELETE FROM kabiro.verification WHERE ticket_id=${f.changeID} AND commit_sha=${f.commit}`;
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
            }),
          ).toBe(true);
          await sql`UPDATE kabiro.verification SET runner_uuid=${uid()}, runner_token='tok-2' WHERE id=${verID}`;
          expect(await nativeJobs.startVerification(verID, f.userID)).toBe(verID);
        } finally {
          await nativeJobs.close();
        }
      }),
    60_000,
  );
});
