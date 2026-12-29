import { describe, expect, test } from "bun:test";
import { sql as expression, type SQL } from "drizzle-orm";
import { z } from "zod";
import { reviewMedia as RM } from "#db/schema";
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
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createChangeIntegration } from "../../apps/kabiro/src/coding/delivery/integration";
import { retryDeliveryStep } from "../../apps/kabiro/src/coding/delivery/promotion";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { RuntimeHub, RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import type { KabiroServices } from "../../apps/kabiro/src/platform/rpc/server";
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
    { kind: "change-start" },
    { model: (tx, ctx) => createModelsController(database).resolveRole("build", tx, ctx) },
  );
  const [commit, verificationID, reviewID] = [sha("d"), uid(), uid()];
  await sql`UPDATE kabiro.ticket SET head_sha=${commit}, coding_admission=NULL, updated_at=now() WHERE id=${owned.changeID}`;
  await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,action_run_id,created_by,completed_at,review_id,review_state) VALUES(${verificationID},${owned.changeID},${commit},1,${owned.userID},now(),${reviewID},'pending')`;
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
      const prepared = await prepareReviewRun(
        database,
        owned.changeID,
        targetID,
        owned.userID,
        async () => ({
          modelId: buildModelID,
        }),
        mockForge(),
      );
      prepared.run.attemptId = owned.attemptID;
      if (!activeRuns.start(prepared.run)) throw new Error("Active review conflict");
      await sql`UPDATE kabiro.ticket SET opencode_session_id=${prepared.intent.sessionID}, updated_at=now() WHERE id=${owned.changeID}`;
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

test.each(["clean", "race", "remove-fails"] as const)(
  "media retention skips 64 referenced recordings, protects feedback races, and retries failed object removal (%s)",
  (mode) =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const sql = f.database.client;
      const referenced = Array.from({ length: 64 }, () => uid());
      for (const id of referenced) {
        await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,kind,commit_sha,state,created_at) VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'unavailable',now() - interval '3 days')`;
        await sql`INSERT INTO kabiro.review_feedback(id,ticket_id,author_id,commit_sha,media_id) VALUES(${uid()},${f.changeID},${f.userID},${f.commit},${id})`;
      }
      const id = uid();
      await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,kind,commit_sha,state,created_at) VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'unavailable',now() - interval '2 days')`;
      let attempted = false;
      const wrapTx = <T extends object>(executor: T): T =>
        new Proxy(executor, {
          get(target, property) {
            if (property === "delete")
              return (table: typeof RM) => ({
                where: (condition: SQL | undefined) => ({
                  returning: async () => {
                    attempted = true;
                    if (mode === "race")
                      await sql`INSERT INTO kabiro.review_feedback(id,ticket_id,author_id,commit_sha,media_id) VALUES(${uid()},${f.changeID},${f.userID},${f.commit},${id})`;
                    return (target as typeof f.database.db)
                      .delete(table)
                      .where(condition)
                      .returning({ ticketId: RM.ticketId });
                  },
                }),
              });
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const db = new Proxy(f.database.db, {
        get(target, property) {
          if (property === "transaction")
            return <R>(
              fn: (tx: Parameters<Parameters<typeof target.transaction>[0]>[0]) => Promise<R>,
            ) => target.transaction((tx) => fn(wrapTx(tx)));
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const removed: string[] = [];
      let failOnce = mode === "remove-fails";
      const media = createReviewMedia(
        { ...f.database, db },
        {
          ...memoryPrivateObjects(),
          remove: async (key) => {
            if (failOnce) {
              failOnce = false;
              throw new Error("S3 temporary error");
            }
            removed.push(key);
          },
        },
      );
      expect(await media.sweep()).toBe(mode === "clean");
      expect(attempted).toBe(true);
      if (mode === "remove-fails") {
        expect(removed).toHaveLength(0);
        expect(await sql`SELECT id FROM kabiro.review_media WHERE id=${id}`).toHaveLength(1);
        expect(await media.sweep()).toBe(true);
      }
      expect(removed).toHaveLength(mode === "race" ? 0 : 1);
      const rows = await sql<
        { id: string }[]
      >`SELECT id FROM kabiro.review_media WHERE ticket_id=${f.changeID}`;
      expect(rows).toHaveLength(mode === "race" ? 65 : 64);
      expect(rows.some((row) => row.id === id)).toBe(mode === "race");
    }),
  60_000,
);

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
      connectorURL: "https://kabiro.test/internal/runtime-ready",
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
      expression`UPDATE kabiro.ticket SET coding_admission=NULL, updated_at=now() WHERE id=${f.changeID}`,
    );
  });
  activeRuns.finish(turn.id);
}

describe("Candidate review, visual review, integration, delivery & verification tools", () => {
  test.each(["success", "running"] as const)(
    "QA gates on exact checks (%s), not pending runner revocation",
    (status) =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        await sql`UPDATE kabiro.verification SET completed_at=NULL,runner_id=42,runner_uuid=${uid()},runner_token='owned-token',review_id=NULL,review_state=NULL WHERE id=${f.verificationID}`;
        const revoked = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        let reviews = 0;
        const forge = mockForge({
          listPullRequestFiles: async () => ({ files: [], truncated: false }),
          listActionRuns: async () => [
            {
              id: 1,
              commitSha: f.commit,
              workflowID: "kabiro-verification.yml",
              event: "pull_request",
              status,
              url: "https://forge.invalid/runs/1",
            },
          ],
          deleteRunner: async () => {
            started.resolve();
            await revoked.promise;
          },
        });
        const controller = createDeliveryController(
          f.database,
          { startVerification: async () => null, pause: async () => null, stop: async () => null },
          {
            prompt: async () => {},
            review: async (id, reviewID, userID) => {
              await prepareReviewRun(
                f.database,
                id,
                reviewID,
                userID,
                async () => ({ modelId: buildModelID }),
                forge,
              );
              reviews++;
            },
          },
          async () => {},
          { owner: "owned", client: forge },
        );
        try {
          await controller.reconcile(f.changeID);
          const [ticketRow] =
            await sql`SELECT delivery_error FROM kabiro.ticket WHERE id=${f.changeID}`;
          expect(ticketRow?.["delivery_error"]).toBeNull();
          expect(reviews).toBe(status === "success" ? 1 : 0);
          if (status === "success") await started.promise;
          const [row] =
            await sql`SELECT runner_id,completed_at FROM kabiro.verification WHERE id=${f.verificationID}`;
          expect(row).toEqual({ runner_id: "42", completed_at: null });
        } finally {
          revoked.resolve();
          await controller.close();
        }
      }),
    30_000,
  );

  test.each(["checks", "review"])(
    "the third failed candidate stops automatic %s repair",
    (kind) =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        for (const commit of [sha("e"), sha("f")]) {
          const id = await seedVerification(sql, f.changeID, commit, f.userID);
          await sql`UPDATE kabiro.verification SET repair_prompted_at=now() WHERE id=${id}`;
        }
        if (kind === "checks")
          await sql`UPDATE kabiro.verification SET review_id=NULL,review_state=NULL WHERE id=${f.verificationID}`;
        else
          await sql`UPDATE kabiro.verification SET review_state='changes-requested',review_result=${JSON.stringify(reviewResult("changes-requested", [{ severity: "blocking", title: "Crash", explanation: "Input throws", reproduction: "Submit empty input" }]))}::text::jsonb WHERE id=${f.verificationID}`;
        let prompts = 0;
        const controller = createDeliveryController(
          f.database,
          {
            startVerification: async () => null,
            pause: async () => null,
            stop: async () => null,
          },
          {
            prompt: async () => {
              prompts++;
            },
          },
          async () => {},
          {
            owner: "owned",
            client: mockForge({
              listActionRuns: async () => [
                {
                  id: 1,
                  commitSha: f.commit,
                  url: "https://forge.invalid/runs/1",
                  workflowID: "kabiro-verification.yml",
                  event: "pull_request",
                  status: kind === "checks" ? "failure" : "success",
                },
              ],
              readVerificationEvidence: async (
                _repo: unknown,
                run: { id: number; status: string },
                commit: string,
              ) => ({
                receipt: {
                  commit,
                  runId: run.id,
                  workflow: "kabiro-verification.yml",
                  status: run.status,
                  complete: true,
                  jobs: [],
                  changes: null,
                },
                diagnosis:
                  run.status === "failure"
                    ? {
                        kind: "check-failed",
                        summary: "Test failed",
                        jobs: [
                          {
                            id: 1,
                            attempt: 1,
                            name: "checks",
                            step: 1,
                            stepName: "test",
                            output: "Crash",
                          },
                        ],
                      }
                    : null,
              }),
            }),
          },
        );
        try {
          await controller.reconcile(f.changeID);
          expect(prompts).toBe(0);
          expect(
            (await sql`SELECT delivery_error FROM kabiro.ticket WHERE id=${f.changeID}`)[0]?.[
              "delivery_error"
            ],
          ).toContain("three failed");
        } finally {
          await controller.close();
        }
      }),
    30_000,
  );

  test.each(["merged-pr", "contained-candidate", "unmerged-approved"])(
    "recovery finishes an approved %s after the BFF loses the merge result, even without Actions",
    (evidence) =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        await sql`UPDATE kabiro.ticket SET delivery_approval=jsonb_build_object('commitSha',head_sha,'baseSha',base_sha,'approvedBy',created_by,'approvedAt',now()) WHERE id=${f.changeID}`;
        let [merges, retired] = [0, 0];
        const stagingRevisions: Array<string | undefined> = [];
        const controller = createDeliveryController(
          f.database,
          {
            startVerification: async () => null,
            pause: async () => null,
            stop: async () => null,
            ensureStaging: async (_projectID, _userID, opts) => {
              stagingRevisions.push(opts?.revision);
              return null;
            },
          },
          { prompt: async () => {} },
          async () => {
            retired++;
          },
          {
            owner: "owned",
            client: mockForge({
              getPullRequest: async () => ({
                number: 1,
                headSha: f.commit,
                url: "https://forge.invalid/pulls/1",
                merged: evidence === "merged-pr",
              }),
              containsCommit: async () => evidence === "contained-candidate",
              listActionRuns: async () => {
                throw new Error("Actions unavailable after merge");
              },
              mergeFastForward: async () => {
                merges++;
                if (evidence !== "unmerged-approved")
                  throw new Error("Never replay a completed merge");
                return { headSha: f.commit };
              },
            }),
          },
        );
        try {
          expect(await controller.sweep()).toBe(true);
          await controller.reconcile(f.changeID);
          const [row] =
            await sql`SELECT state,merge_sha,delivered_at FROM kabiro.ticket WHERE id=${f.changeID}`;
          expect(row).toMatchObject({
            state: "done",
            merge_sha: f.commit,
          });
          expect(row?.["delivered_at"]).toBeInstanceOf(Date);
          expect([merges, retired]).toEqual([evidence === "unmerged-approved" ? 1 : 0, 1]);
          expect(stagingRevisions).toEqual([f.commit]);
        } finally {
          await controller.close();
        }
      }),
    30_000,
  );

  test(
    "delivery gates threads, retries review, repairs changes-requested once, integrates main, merges fast-forward, and promotes staging",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const [reviews, corrections] = [[] as string[], [] as string[]];
        let [merged, retired, stagingRefreshed] = [false, false, false];
        const [main, integrated, replacementID] = [sha("e"), sha("f"), uid()];
        let currentCommit = f.commit;
        await sql`UPDATE kabiro.ticket SET pr_number = 1 WHERE id=${f.changeID}`;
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
          await completeReview(f, reviewResult("incomplete"));
          const retried = await ctl.retryStepView(f.userID, f.changeID, {
            kind: "review",
            previousReviewID: f.reviewID,
          });
          const retryReviewID = fixtureValue(retried.reviewId, "retryReviewID");
          expect(reviews).toContain(retryReviewID);
          await expect(
            ctl.retryStepView(f.userID, f.changeID, {
              kind: "review",
              previousReviewID: f.reviewID,
            }),
          ).rejects.toThrow("newer candidate review");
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
            retryReviewID,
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
            prepareReviewRun(
              f.database,
              f.changeID,
              retryReviewID,
              f.userID,
              async () => ({
                modelId: buildModelID,
              }),
              mockForge(),
            ),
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
            completed: true,
          });
          await sql`UPDATE kabiro.verification SET review_id=${r2},review_state='pending' WHERE id=${v2}`;
          await completeReview(f, reviewResult("passed"), r2);

          const human = createVisualReviewController(f.database);
          const thread = await human.create(f.changeID, f.userID, {
            body: "Check empty state.",
          });
          await expect(ctl.approve(f.changeID, f.userID)).rejects.toThrow("open review Threads");
          await human.update(f.changeID, f.userID, {
            feedbackId: fixtureValue(thread.feedbackId, "feedbackId"),
            action: "resolve",
          });

          await ctl.approve(f.changeID, f.userID);
          await ctl.reconcile(f.changeID);
          expect([
            merged,
            retired,
            stagingRefreshed,
            (await ctl.getLifecycle(f.changeID))?.deliveryState,
          ]).toEqual([true, true, true, "delivered"]);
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
        const visual = createVisualReviewController(f.database);
        const reviewCtl = createCandidateReviewController(f.database);
        const vTools = createVerificationTools(f.database, forge);

        // 1. Visual feedback server functions & revision dispatch.
        let dispatchedText = "";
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
                    dispatchedText = text;
                    const prepared = await prepareBuildRunIn(
                      f.database,
                      tx,
                      changeID,
                      userID,
                      { kind: "change-prompt", commandId, text },
                      {
                        model: (tx, ctx) =>
                          createModelsController(f.database).resolveRole("build", tx, ctx),
                      },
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
              input: { body: "The empty state loses the form." },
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
            feedbackId,
            action: "reply",
            body: "Keep inputs.",
          },
        });
        const revTurnId = fixtureValue(
          outcome.parse(
            await native("sendReviewRevision", {
              id: f.changeID,
              input: { feedback: [{ id: feedbackId }] },
            }),
          ).turnId,
          "turnId",
        );
        expect(dispatchedText).toContain("The empty state loses the form.");
        expect(dispatchedText).toContain("Keep inputs.");
        await native("updateReviewFeedback", {
          id: f.changeID,
          input: { feedbackId, action: "resolve" },
        });
        expect((await visual.get(f.changeID, f.userID)).feedback[0]?.state).toBe("resolved");
        activeRuns.finish(revTurnId);
        await sql`UPDATE kabiro.ticket SET coding_admission=NULL, updated_at=now() WHERE id=${f.changeID}`;

        // 2. Review tool surface (native read/grep/glob/list + scenario/report MCP tools), recording range reads/stills/sweep, and browser recording capture.
        const turn = await f.activeReview();
        expect((await reviewCtl.tools(turn.id)).map((t) => t.name)).toEqual([
          "review_scenario",
          "review_scenario_result",
          "review_report",
        ]);
        await expect(
          reviewCtl.call(turn.id, {
            name: "review_read",
            arguments: { path: "src/app.ts", revision: "candidate", startLine: 1, lines: 20 },
          }),
        ).rejects.toThrow();
        expect(await vTools.tools(turn.id)).toEqual([]);

        const [browserSessionID, recID, orphanID] = [uid(), uid(), uid()];
        await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,kind,commit_sha,state,duration_ms,created_at) VALUES(${uid()},${f.changeID},${f.reviewID},'recording',${f.commit},'complete',1000,now() - interval '1 hour')`;
        for (const mid of [recID, orphanID])
          await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,browser_session_id,kind,commit_sha,state) VALUES(${mid},${f.changeID},${f.reviewID},${mid === recID ? browserSessionID : null},'recording',${f.commit},'intended')`;
        const proof = await media.stage(recID, webmHeader);
        await f.database.db.transaction((tx) =>
          media.complete(proof, 8000, tx, "Unchanged frames shortened."),
        );
        expect([
          (await media.read(f.changeID, f.userID, recID, null)).status,
          (await media.read(f.changeID, f.userID, recID, "bytes=0-3")).status,
          (await media.read(f.changeID, f.userID, recID, "bytes=999-1000")).status,
        ]).toEqual([200, 206, 416]);
        const [stillID, jpeg] = [uid(), sampleJpeg()];
        await Promise.all(
          [0, 1].map(() =>
            media.still(
              f.changeID,
              f.userID,
              { source: "recording", recordingId: recID, timestampMs: 1000 },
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

        // 3. Repair turn binds verification_read strictly to exact failed job + bootstrap/promotion retries.
        await sql`UPDATE kabiro.verification SET review_state='incomplete', updated_at=now() WHERE review_id=${f.reviewID}`;
        await sql`UPDATE kabiro.ticket SET coding_admission=NULL, updated_at=now() WHERE id=${f.changeID}`;
        activeRuns.finish(turn.id);
        const failedVerID = uid();
        const diag = {
          kind: "check-failed",
          summary: "Validation job failed",
          jobs: [
            { id: 8, attempt: 2, name: "Validation", step: 1, stepName: "test", output: "Err" },
          ],
        };
        await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,action_run_id,created_by,completed_at)
        VALUES(${failedVerID},${f.changeID},${sha("e")},7,${f.userID},now())`;
        forge.listActionRuns = async (_repo, commit) => [
          {
            id: 7,
            url: "https://forge.invalid/actions/runs/7",
            commitSha: commit ?? sha("e"),
            workflowID: "kabiro-verification.yml",
            event: "pull_request",
            status: "failure",
          },
        ];
        forge.readVerificationEvidence = async (_repo, run, commit) => ({
          receipt: {
            commit,
            runId: run.id,
            workflow: "kabiro-verification.yml",
            status: "failure",
            complete: true,
            jobs: [],
            changes: null,
          },
          diagnosis: diag as never,
        });
        const repair = await prepareBuildRun(
          f.database,
          f.changeID,
          f.userID,
          { kind: "change-repair", commandId: failedVerID, text: "Fix." },
          { model: (tx, ctx) => createModelsController(f.database).resolveRole("build", tx, ctx) },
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
            completed: false,
            runnerUuid: uid(),
            runnerToken: "tok",
            runnerJobHandle: "job-1",
          });
          const attemptID = await nativeJobs.startVerification(verID, f.userID);
          await nativeJobs.stop(attemptID);
          await sql`UPDATE kabiro.verification SET completed_at=now(),execution_error='no space' WHERE id=${verID}`;
          await sql`UPDATE kabiro.workspace SET actor_uid=${uid()} WHERE id=${verID}`;
          await expect(
            retryDeliveryStep(f.database, f.changeID, f.userID, {
              kind: "bootstrap",
              verificationID: verID,
            }),
          ).rejects.toThrow("retryable failed state");
          expect(await sql`SELECT id FROM kabiro.workspace WHERE id=${verID}`).toHaveLength(1);
          await sql`UPDATE kabiro.workspace SET actor_uid=NULL WHERE id=${verID}`;
          await retryDeliveryStep(f.database, f.changeID, f.userID, {
            kind: "bootstrap",
            verificationID: verID,
          });
          await sql`UPDATE kabiro.verification SET runner_uuid=${uid()}, runner_token='tok-2' WHERE id=${verID}`;
          expect(await nativeJobs.startVerification(verID, f.userID)).toBe(verID);
        } finally {
          await nativeJobs.close();
        }
      }),
    60_000,
  );
});
