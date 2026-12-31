import { describe, expect, test } from "bun:test";
import { eq, sql as expression, type SQL } from "drizzle-orm";
import { z } from "zod";
import { type reviewMedia as RM, ticket } from "#db/schema";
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
import {
  enqueueApprovedTicket,
  retryDeliveryStep,
} from "../../apps/kabiro/src/coding/delivery/promotion";
import {
  loadDeliveryState,
  loadDeliverySummaries,
} from "../../apps/kabiro/src/coding/delivery/state";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { RuntimeHub, RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import {
  createActorLifecycle,
  selectWorkspace,
} from "../../apps/kabiro/src/coding/runtime/actor-lifecycle";
import {
  createSubstrateControl,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { createEpicRunController } from "../../apps/kabiro/src/planning/tickets/epic-run";
import { createTicketService } from "../../apps/kabiro/src/planning/tickets/service";
import { createTicketTrashController } from "../../apps/kabiro/src/planning/tickets/trash";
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
import { eventually } from "../fixtures/kabiro-process";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { nativeInstallationFixture } from "../fixtures/native-project";
import {
  nativeJobsFixture,
  substrateFixture,
  createMockSubstrateStore,
  buildInstallConfig,
} from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";

test.each(["ticket", "personal"] as const)(
  "retirement preserves personal Actors and re-provisions retired Tickets (%s)",
  (kind) =>
    withOwnedResource(
      () => substrateFixture(sha("a"), kind),
      async (f) => {
        let failTemplateCleanup = false;
        const store = createMockSubstrateStore(undefined, {
          before: (method) => {
            if (failTemplateCleanup && method === "DeleteActorTemplate")
              throw new SubstrateRPCError("Unavailable", "Template cleanup failed");
          },
        });
        const control = createSubstrateControl(store.call);
        const installation = buildInstallConfig(f.config, {
          tokenFile: "/unused",
          workerSelector: { pool: "test" },
        });
        const runtime = createRuntimeController(f.database, f.hub, f.secret, {
          configuration: installation,
          call: control,
          provisionerCall: control,
          readConfiguration: async () => null,
        });
        const original = await runtime.ensureRunning(f.workspaceID, f.template);
        expect(original?.state).toBe("ready");
        await runtime.pause(f.workspaceID);
        const row = await selectWorkspace(f.database.db, f.workspaceID);
        if (!row) throw new Error("Workspace missing");
        const lifecycle = createActorLifecycle({
          database: f.database,
          hub: f.hub,
          secret: f.secret,
          installation,
          editor: control,
          owner: control,
        });
        if (kind === "ticket") {
          failTemplateCleanup = true;
          await expect(lifecycle.retireIn(f.database.db, row)).rejects.toThrow(
            "Template cleanup failed",
          );
          expect((await selectWorkspace(f.database.db, f.workspaceID))?.actorUID).toBe(
            row.actorUID,
          );
          expect(f.hub.connected(f.workspaceID)).toBe(false);
          await f.database.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${f.ticketID}`;
          const trash = createTicketTrashController(
            f.database,
            runtime,
            { stop: async () => {} },
            { stopForTrash: async () => {} },
          );
          try {
            await expect(trash.restore(f.ticketID, f.userID)).rejects.toThrow(
              "Workspace retirement",
            );
          } finally {
            trash.close();
          }
          failTemplateCleanup = false;
        }
        await lifecycle.retireIn(f.database.db, row);
        await runtime.retireTicketWorkspace(f.workspaceID);
        if (kind === "personal") {
          expect(store.methods).not.toContain("DeleteActor");
          expect(store.methods).not.toContain("DeleteActorTemplate");
          expect((await selectWorkspace(f.database.db, f.workspaceID))?.actorUID).toBe(
            original?.native?.actorUID,
          );
        } else {
          expect(store.methods.filter((method) => method === "DeleteActor")).toHaveLength(1);
          expect(store.methods.filter((method) => method === "DeleteActorTemplate")).toHaveLength(
            1,
          );
          expect((await selectWorkspace(f.database.db, f.workspaceID))?.actorUID).toBeNull();
          expect(f.hub.connected(f.workspaceID)).toBe(false);
          const trash = createTicketTrashController(
            f.database,
            runtime,
            { stop: async () => {} },
            { stopForTrash: async () => {} },
          );
          const tickets = createTicketService({
            database: f.database,
            trash,
            onRetireTicketWorkspace: runtime.retireTicketWorkspaceByTicket,
          });
          try {
            await tickets.trash(f.userID, f.ticketID);
            await eventually(
              async () => {
                try {
                  await tickets.restore(f.userID, f.ticketID);
                  return true;
                } catch (cause) {
                  if ((cause as { code?: string }).code !== "conflict") throw cause;
                  return false;
                }
              },
              (restored) => restored,
            );
          } finally {
            trash.close();
          }
          const fresh = await runtime.startPersisted(f.ticketID, f.userID);
          expect(fresh.state).toBe("ready");
          expect(fresh.native?.actorUID).not.toBe(original?.native?.actorUID);
          expect((await selectWorkspace(f.database.db, f.workspaceID))?.actorName).not.toBe(
            row.actorName,
          );
        }
      },
    ),
  60_000,
);

test.each([
  "head",
  "queued",
  "delivered",
  "trashed",
  "cancelled",
  "verification-cancelled",
] as const)(
  "review admission rechecks candidate after Forge I/O with one PG connection: %s",
  (race) =>
    withOwnedResource(
      () => candidateReviewFixture(1),
      async (f) => {
        const database = f.database;
        let observed = false;
        const forge = mockForge({
          listActionRuns: async (_repo: unknown, commit: string) => {
            observed = true;
            if (race === "head")
              await database.client`UPDATE kabiro.ticket SET head_sha=${sha("e")} WHERE id=${f.changeID}`;
            if (race === "queued")
              await database.client`UPDATE kabiro.ticket SET delivery_approval='{}'::jsonb WHERE id=${f.changeID}`;
            if (race === "delivered")
              await database.client`UPDATE kabiro.ticket SET merge_sha=${f.commit} WHERE id=${f.changeID}`;
            if (race === "trashed")
              await database.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${f.changeID}`;
            if (race === "cancelled")
              await database.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${f.changeID}`;
            if (race === "verification-cancelled")
              await database.client`UPDATE kabiro.verification SET cancelled_at=now() WHERE id=${f.verificationID}`;
            return [
              {
                id: 1,
                url: "https://forge.invalid/run/1",
                commitSha: commit,
                workflowID: "kabiro-verification.yml",
                event: "pull_request",
                status: "success",
              },
            ];
          },
        });
        await expect(
          prepareReviewRun(
            database,
            f.changeID,
            f.reviewID,
            f.userID,
            async () => ({ modelId: buildModelID }),
            forge,
          ),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(observed).toBe(true);
        const [saved] =
          await database.client`SELECT coding_admission FROM kabiro.ticket WHERE id=${f.changeID}`;
        expect(saved?.["coding_admission"]).toBeNull();
      },
    ),
  60_000,
);

test.each(["active", "completed", "cancelled", "failed", "delivered"] as const)(
  "summary batches review evidence and avoids historical Actions lookups: %s",
  (state) =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const sql = f.database.client;
      await sql`UPDATE kabiro.verification SET completed_at=${state === "active" ? null : new Date()}, cancelled_at=${state === "cancelled" ? new Date() : null}, execution_error=${state === "failed" ? "failed" : null} WHERE id=${f.verificationID}`;
      if (state === "delivered")
        await sql`UPDATE kabiro.ticket SET merge_sha=${f.commit}, delivered_at=now(), state='done' WHERE id=${f.changeID}`;
      for (const feedbackState of ["open", "open", "resolved"])
        await sql`INSERT INTO kabiro.review_feedback(id,ticket_id,author_id,state,commit_sha) VALUES(${uid()},${f.changeID},${f.userID},${feedbackState},${f.commit})`;
      const older = "00000000-0000-4000-8000-000000000001";
      const latest = "00000000-0000-4000-8000-000000000002";
      await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,commit_sha,created_at) VALUES
        (${older},${f.changeID},${f.reviewID},${f.commit},'2026-01-01'),
        (${latest},${f.changeID},${f.reviewID},${f.commit},'2026-01-01'),
        (${uid()},${f.changeID},NULL,${f.commit},'2026-01-02'),
        (${uid()},${f.changeID},${f.reviewID},${sha("e")},'2026-01-03')`;
      let lists = 0;
      let exact = 0;
      const forge = mockForge({
        listActionRuns: async () => {
          lists++;
          return [];
        },
        getActionRun: async () => {
          exact++;
          return null;
        },
      });
      const [summary] = await loadDeliverySummaries(
        f.database.db,
        forge,
        eq(ticket.id, f.changeID),
      );
      expect(summary).toMatchObject({
        id: f.changeID,
        openReviewThreads: 2,
        evidenceMediaId: latest,
      });
      expect(lists).toBe(state === "delivered" ? 0 : 1);
      expect(exact).toBe(state === "active" ? 1 : 0);
    }),
  60_000,
);

async function candidateReviewFixture(maxConnections = 10) {
  const ownedDb = await openOwnedDatabase(maxConnections);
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
        await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,commit_sha,created_at) VALUES(${id},${f.changeID},NULL,${f.commit},now() - interval '3 days')`;
        await sql`INSERT INTO kabiro.review_feedback(id,ticket_id,author_id,commit_sha,media_id) VALUES(${uid()},${f.changeID},${f.userID},${f.commit},${id})`;
      }
      const id = uid();
      await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,commit_sha,created_at) VALUES(${id},${f.changeID},NULL,${f.commit},now() - interval '2 days')`;
      if (mode === "remove-fails")
        await sql`UPDATE kabiro.review_media SET source_context='{"thumbBytes":100}'::jsonb WHERE id=${id}`;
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
                      .returning();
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
            if (key.endsWith("-thumb")) return;
            if (failOnce) {
              failOnce = false;
              throw new Error("S3 temporary error");
            }
            removed.push(key);
          },
        },
      );
      if (mode === "remove-fails")
        await expect(media.sweep()).rejects.toThrow("S3 temporary error");
      else expect(await media.sweep()).toBe(mode === "clean");
      expect(attempted).toBe(true);
      if (mode === "remove-fails") {
        expect(removed).toHaveLength(0);
        expect(await sql`SELECT id FROM kabiro.review_media WHERE id=${id}`).toHaveLength(1);
        const [restored] = await sql`SELECT source_context FROM kabiro.review_media WHERE id=${id}`;
        expect(restored?.["source_context"]).toMatchObject({ thumbBytes: 0 });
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

test.each(["create", "reopen"] as const)(
  "open feedback and queue admission cannot both commit: %s",
  (action) =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const feedbackId = uid();
      if (action === "reopen")
        await f.database.client`
      INSERT INTO kabiro.review_feedback(id,ticket_id,author_id,state,commit_sha)
      VALUES(${feedbackId},${f.changeID},${f.userID},'resolved',${f.commit})`;
      const state = await loadDeliveryState(f.database.db, f.changeID, mockForge());
      if (!state) throw new Error("Missing delivery state");
      const visual = createVisualReviewController(f.database);
      const results = await Promise.allSettled([
        action === "create"
          ? visual.create(f.changeID, f.userID, { body: "Please fix the empty state." })
          : visual.update(f.changeID, f.userID, { feedbackId, action: "reopen" }),
        enqueueApprovedTicket(f.database.db, state, f.userID),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const [saved] = await f.database.client`
      SELECT delivery_approval,
        (SELECT count(*)::int FROM kabiro.review_feedback WHERE ticket_id=${f.changeID} AND state='open') AS open_count
      FROM kabiro.ticket WHERE id=${f.changeID}`;
      expect(Boolean(saved?.["delivery_approval"]) && Number(saved?.["open_count"]) > 0).toBe(
        false,
      );
    }),
  60_000,
);

function createBuildBrowserFixture(
  database: Awaited<ReturnType<typeof candidateReviewFixture>>["database"],
  hub: RuntimeHub,
  secret: string,
) {
  return createBuildBrowserController(database, secret, {
    connectorURL: "https://kabiro.test/internal/runtime-ready",
    prepare: async (_scope, signal) => void signal?.throwIfAborted(),
    operation: (scope, operation) => hub.parentOperation(scope.attemptID, operation),
    close: async () => {},
  });
}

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
    ...(verdict === "passed"
      ? {
          safetyProof: {
            fact: "Scoped change verified by CI tests.",
            level: 4,
            proof: "CI verification job passed on this commit.",
            risks: [],
            cleared: [],
          },
        }
      : {}),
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
          {
            startVerification: async () => null,
            retireTicketWorkspace: async () => {},
            stop: async () => null,
          },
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
            retireTicketWorkspace: async () => {},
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
        await sql`UPDATE kabiro.ticket SET delivery_queued_at=now(), delivery_approval=jsonb_build_object('commitSha',head_sha,'baseSha',base_sha,'approvedBy',created_by,'approvedAt',now()) WHERE id=${f.changeID}`;
        let [merges, retired] = [0, 0];
        const store = createMockSubstrateStore();
        const control = createSubstrateControl(store.call);
        const runtime = createRuntimeController(
          f.database,
          new RuntimeHub(async () => {}),
          "test-secret",
          {
            configuration: nativeInstallationFixture(),
            call: control,
            provisionerCall: control,
          },
        );
        const rowBeforeDelivery = await selectWorkspace(f.database.db, f.workspaceID);
        if (!rowBeforeDelivery) throw new Error("Workspace missing");
        const template = {
          metadata: { name: rowBeforeDelivery.actorName, atespace: rowBeforeDelivery.atespace },
        };
        await runtime.ensureRunning(f.workspaceID, template);
        await runtime.pause(f.workspaceID);
        const stagingRevisions: Array<string | undefined> = [];
        const controller = createDeliveryController(
          f.database,
          {
            startVerification: async () => null,
            retireTicketWorkspace: runtime.retireTicketWorkspace,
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
          expect(store.methods).toContain("DeleteActor");
          expect(store.methods).toContain("DeleteActorTemplate");
          expect((await selectWorkspace(f.database.db, f.workspaceID))?.actorUID).toBeNull();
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
            retireTicketWorkspace: async () => {},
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
          expect(await integration.reconcile(f.changeID, main)).toEqual({
            outcome: "integrated",
            headSha: integrated,
          });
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
          ).toEqual({ outcome: "conflict" });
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

        const [browserSessionID, orphanID, jpeg] = [uid(), uid(), sampleJpeg()];
        const savedStill = await media.saveScenarioStill({
          ticketID: f.changeID,
          reviewID: f.reviewID,
          commitSha: f.commit,
          workspaceID: f.attemptID,
          scenarioId: "empty-form",
          phase: "after",
          page: "/checkout",
          mediaType: "image/jpeg",
          data: jpeg,
        });
        expect([
          (await media.read(f.changeID, f.userID, savedStill.id, null)).status,
          (await media.read(f.changeID, f.userID, savedStill.id, "bytes=0-3")).status,
          (await media.read(f.changeID, f.userID, savedStill.id, "bytes=999-1000")).status,
        ]).toEqual([200, 206, 416]);
        await sql`INSERT INTO kabiro.review_media(id,ticket_id,commit_sha,created_at) VALUES(${orphanID},${f.changeID},${f.commit},now() - interval '2 days')`;
        expect([
          await media.sweep(),
          (await media.read(f.changeID, f.userID, orphanID, null)).status,
        ]).toEqual([true, 404]);

        const reviewWithMedia = createCandidateReviewController(f.database, { media });
        await reviewWithMedia.call(turn.id, {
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
        const imgB64 = Buffer.from(jpeg).toString("base64");
        for (const pagePath of ["/checkout", "/checkout"]) {
          await reviewWithMedia.observeBrowser(
            turn.id,
            { name: "browser_screenshot", arguments: {} },
            {
              content: [{ type: "image", mimeType: "image/jpeg", data: imgB64 }],
              structuredContent: {
                sessionId: browserSessionID,
                turnId: turn.id,
                runtimeAttemptId: f.attemptID,
                app: "app",
                page: pagePath,
                headCommit: f.commit,
                workingTreeModified: false,
                observedAt: new Date().toISOString(),
              },
            },
          );
        }
        await reviewWithMedia.call(turn.id, {
          name: "review_scenario_result",
          arguments: { id: "empty-form", status: "passed", observed: "Validation error." },
        });
        const sc0 = (await visual.get(f.changeID, f.userID)).scenarios[0];
        expect(sc0).toMatchObject({
          id: "empty-form",
          status: "passed",
          expected: "Inline validation",
          observed: "Validation error.",
        });
        expect(
          Boolean(
            sc0?.beforeMediaId && sc0?.afterMediaId && sc0.beforeMediaId !== sc0.afterMediaId,
          ),
        ).toBe(true);

        const recActions: string[] = [];
        f.hub.parentOperation = async (_a, op) => {
          recActions.push(op.action);
          const scope = JSON.parse(String(op["data"]));
          if (op.action === "browser-call") {
            return {
              data: JSON.stringify({
                content: [{ type: "text", text: "App" }],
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
          return {};
        };
        const browser = createBuildBrowserFixture(f.database, f.hub, "owned-secret");
        const grant = await browser.prepare(turn.id);
        const auth = fixtureValue(
          await browser.authorizeRuntime(grant.attemptID, turn.id, `Bearer ${grant.runtimeBearer}`),
          "auth",
        );
        await browser.call(auth.session, { name: "browser_open", arguments: { app: "app" } });
        await browser.call(auth.session, { name: "browser_click", arguments: { uid: "@e2" } });
        await browser.closeTurn(turn.id);
        expect(recActions).toEqual(["browser-call", "browser-call"]);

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

  test(
    "Merge Queue serializes FIFO delivery with zero PR-file fan-out on reads, safe dequeue, and CI-only re-verify",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const baseSha = sha("a");
        const commitA = f.commit;
        const commitB = sha("3");
        const integratedB = sha("4");
        const ticketB = uid();
        const verB = uid();

        // Persist immutable per-commit manifest on Ticket A (no Forgejo PR-file calls on read).
        await sql`
          UPDATE kabiro.verification
          SET action_run_id=NULL, review_id=${f.reviewID}, review_state='passed',
              review_result=${JSON.stringify(reviewResult("passed"))}::text::jsonb,
              changed_files=${JSON.stringify(["src/shared.ts", "src/a.ts"])}::text::jsonb,
              blast_radius='low'
          WHERE id=${f.verificationID}`;
        await sql`UPDATE kabiro.ticket SET pr_number=1 WHERE id=${f.changeID}`;

        // Seed Ticket B with overlapping file scope in the same project.
        await sql`
          INSERT INTO kabiro.ticket (id, project_id, title, description, criteria_count, current_content, state, requirement_approved_at, branch_name, base_sha, head_sha, pr_number, created_by)
          VALUES (${ticketB}, ${f.projectID}, 'Second queued change', 'Touches shared file.', (SELECT criteria_count FROM kabiro.ticket WHERE id=${f.changeID}), ${
            (await sql`SELECT current_content FROM kabiro.ticket WHERE id=${f.changeID}`)[0]?.[
              "current_content"
            ]
          }, 'in-progress', now(), 'kabiro/change-second', ${baseSha}, ${commitB}, 2, ${f.userID})`;
        await seedVerification(sql, ticketB, commitB, f.userID, { id: verB, completed: true });
        await sql`
          UPDATE kabiro.verification
          SET action_run_id=NULL, review_id=${uid()}, review_state='passed',
              review_result=${JSON.stringify(reviewResult("passed"))}::text::jsonb,
              changed_files=${JSON.stringify(["src/shared.ts", "src/b.ts"])}::text::jsonb,
              blast_radius='low'
          WHERE id=${verB}`;

        let listPrFileCalls = 0;
        let currentMain = baseSha;
        let headB = commitB;
        const holdMergeA = Promise.withResolvers<void>();
        const mergedCommits: string[] = [];
        const forge = mockForge({
          getDefaultBranch: async () => ({ name: "main", headSha: currentMain }),
          getPullRequest: async (_r: unknown, _b: string, headBranch: string) => ({
            number: headBranch === "kabiro/change-second" ? 2 : 1,
            headSha: headBranch === "kabiro/change-second" ? headB : commitA,
            url: `https://forge.invalid/pulls/${headBranch === "kabiro/change-second" ? 2 : 1}`,
            merged: mergedCommits.includes(headBranch === "kabiro/change-second" ? headB : commitA),
          }),
          listPullRequestFiles: async () => {
            listPrFileCalls++;
            return { files: [], truncated: false };
          },
          listActionRuns: async (_r: unknown, shaFilter?: string) => [
            {
              id: shaFilter === integratedB ? 202 : 101,
              commitSha: shaFilter ?? commitA,
              workflowID: "kabiro-verification.yml",
              event: "pull_request",
              status: "success",
              url: "https://forge.invalid/runs/ok",
            },
          ],
          readVerificationEvidence: async (_r: unknown, run: { id: number }, shaArg: string) => ({
            receipt: {
              commit: shaArg,
              runId: run.id,
              workflow: "kabiro-verification.yml",
              status: "success" as const,
              complete: true,
              jobs: [],
              changes: null,
            },
            diagnosis: null,
          }),
          mergeFastForward: async (_r: unknown, _pr: number, expectedHeadSha: string) => {
            if (expectedHeadSha === commitA) await holdMergeA.promise;
            mergedCommits.push(expectedHeadSha);
            currentMain = expectedHeadSha;
            return { name: "main", headSha: expectedHeadSha };
          },
        });

        let integrations = 0;
        const ctl = createDeliveryController(
          f.database,
          {
            startVerification: async () => null,
            retireTicketWorkspace: async () => {},
            stop: async () => null,
          },
          {
            prompt: async () => {},
            review: async () => {
              throw new Error("Clean queue integration must not re-run AI review");
            },
          },
          async () => {},
          { owner: "owned", client: forge },
          {
            integration: {
              reconcile: async (tid, nextBase, opts) => {
                expect(opts?.allowQueued).toBe(true);
                integrations++;
                headB = integratedB;
                await sql`
                  UPDATE kabiro.ticket
                  SET head_sha=${integratedB}, base_sha=${nextBase},
                      delivery_approval = jsonb_set(jsonb_set(jsonb_set(delivery_approval, '{commitSha}', to_jsonb(${integratedB}::text)), '{baseSha}', to_jsonb(${nextBase}::text)), '{needsReverify}', 'true'::jsonb)
                  WHERE id=${tid}`;
                await seedVerification(sql, tid, integratedB, f.userID, { completed: true });
                await sql`UPDATE kabiro.verification SET action_run_id=NULL WHERE ticket_id=${tid} AND commit_sha=${integratedB}`;
                return { outcome: "integrated" as const, headSha: integratedB };
              },
            },
          },
        );
        try {
          // 1. Project lifecycle read must make ZERO Forgejo listPullRequestFiles calls and detect Scope Overlap from DB.
          const beforeSummaries = await ctl.listLifecycle(f.projectID);
          expect(listPrFileCalls).toBe(0);
          expect(beforeSummaries.find((s) => s.id === f.changeID)?.scopeOverlaps).toEqual([
            { ticketId: ticketB, title: "Second queued change", sharedFiles: ["src/shared.ts"] },
          ]);

          // 2. Both Changes can be queued concurrently while A is mid-merge (old single-slot blocker is gone),
          //    and dequeue is serialized safely behind the active merge lock.
          await ctl.approve(f.changeID, f.userID);
          await ctl.approve(ticketB, f.userID);
          const queuedSummaries = await ctl.listLifecycle(f.projectID);
          expect(queuedSummaries.find((s) => s.id === ticketB)?.queuePosition).toBe(2);
          holdMergeA.resolve();
          await ctl.reconcile(f.changeID);
          await ctl.reconcile(ticketB);
          expect(mergedCommits).toEqual([commitA, integratedB]);
          expect(integrations).toBe(1);
          expect(listPrFileCalls).toBe(0);
        } finally {
          holdMergeA.resolve();
          await ctl.close();
        }
      }),
    60_000,
  );

  test(
    "Epic Run refills concurrency slots, advances dependency Waves, settles idle, and unauthorized implement never mutates",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const outsider = uid();
        await sql`
          INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
          VALUES (${outsider}, 'Outsider', ${`outsider-${outsider.slice(0, 8)}@kabiro.test`}, true, now(), now())`;

        const epicID = uid();
        const [t1, t2, t3] = [uid(), uid(), uid()];
        await sql`
          INSERT INTO kabiro.epic (id, project_id, title, description, created_by)
          VALUES (${epicID}, ${f.projectID}, 'Parallel Sprint', '3 tickets across 2 waves', ${f.userID})`;
        for (const [id, title] of [
          [t1, "Wave 1 foundation"],
          [t2, "Wave 1 independent"],
          [t3, "Wave 2 consumer"],
        ] as const) {
          await sql`
            INSERT INTO kabiro.ticket (id, project_id, epic_id, title, description, state, created_by)
            VALUES (${id}, ${f.projectID}, ${epicID}, ${title}, 'Implement this ticket cleanly with full automated test coverage and crisp error handling across all edge cases.', 'inbox', ${f.userID})`;
        }
        await sql`
          INSERT INTO kabiro.ticket_dependency (project_id, ticket_id, prerequisite_id, created_by)
          VALUES (${f.projectID}, ${t3}, ${t1}, ${f.userID})`;

        // 1. Unauthorized implement() MUST fail (anti-enumeration not-found) and leave current_content, state, and version untouched!
        const ticketSvc = createTicketService({
          database: f.database,
          delivery: { start: async () => null },
          agent: {
            admitStartIn: async () => ({
              turnId: "t",
              turn: { id: "t" },
              replayed: false,
              commit: () => {},
              rollback: async () => {},
            }),
          },
        });
        await expect(ticketSvc.implement(outsider, t1)).rejects.toMatchObject({
          code: "not-found",
        });
        const [untouched] = await sql`
          SELECT current_content, state, version FROM kabiro.ticket WHERE id=${t1}`;
        expect(untouched).toEqual({ current_content: null, state: "inbox", version: "1" });

        // 2. Cap project parallelBuilds = 1 and close f.changeID so capacity starts at 0.
        await sql`UPDATE kabiro.ticket SET merge_sha=${f.commit}, delivered_at=now(), state='done' WHERE id=${f.changeID}`;
        await sql`
          UPDATE kabiro.project
          SET execution_policy = ${JSON.stringify({
            version: 1,
            policy: {
              sandboxes: null,
              monthlyTokens: null,
              computeTier: "small",
              parallelBuilds: 1,
              autoQueueLowBlastRadius: true,
              egressHosts: [],
            },
            updatedBy: f.userID,
            updatedAt: new Date().toISOString(),
          })}::text::jsonb
          WHERE id=${f.projectID}`;

        const started: string[] = [];
        const epicRun = createEpicRunController({
          database: f.database,
          implementTicket: async (_uid, tid) => {
            started.push(tid);
            await sql`UPDATE kabiro.ticket SET branch_name=${`kabiro/change-${tid.slice(0, 8)}`}, state='in-progress' WHERE id=${tid}`;
          },
        });

        await epicRun.setEpicRun(f.userID, {
          projectId: f.projectID,
          epicId: epicID,
          action: "start",
        });
        await Bun.sleep(80);
        expect(started).toEqual([t1]);

        // Deliver t1 -> frees capacity -> t2 (independent Wave 1) starts even with no dep edge on t1!
        await sql`UPDATE kabiro.ticket SET merge_sha=${sha("b")}, delivered_at=now(), state='done' WHERE id=${t1}`;
        await epicRun.onTicketDelivered(f.projectID, t1, f.userID);
        expect(started).toEqual([t1, t2]);

        // Deliver t2 -> frees capacity -> t3 (Wave 2, unblocked since t1 is done) starts!
        await sql`UPDATE kabiro.ticket SET merge_sha=${sha("c")}, delivered_at=now(), state='done' WHERE id=${t2}`;
        await epicRun.onTicketDelivered(f.projectID, t2, f.userID);
        expect(started).toEqual([t1, t2, t3]);

        // Deliver final leaf t3 -> Epic Run automatically settles back to idle!
        await sql`UPDATE kabiro.ticket SET merge_sha=${sha("d")}, delivered_at=now(), state='done' WHERE id=${t3}`;
        await epicRun.onTicketDelivered(f.projectID, t3, f.userID);
        const [epicRow] = await sql`SELECT run_state FROM kabiro.epic WHERE id=${epicID}`;
        expect(epicRow?.["run_state"]).toBe("idle");
      }),
    60_000,
  );

  test(
    "Review feedback keeps open threads & newest replies complete past 200 threads / 2000 messages and keeps dispatch honest",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const sql = f.database.client;
        const visual = createVisualReviewController(f.database);
        const seedThreads = Array.from({ length: 205 }, (_, i) => ({
          id: uid(),
          ticket_id: f.changeID,
          author_id: f.userID,
          commit_sha: f.commit,
          state: "resolved",
          created_at: new Date(2026, 0, 1, 0, 0, i),
        }));
        await sql`INSERT INTO kabiro.review_feedback ${sql(seedThreads, "id", "ticket_id", "author_id", "commit_sha", "state", "created_at")}`;

        // 1. Open thread #206 stays visible in UI view and admitted by dispatch regardless of resolved history.
        const saved = await visual.create(f.changeID, f.userID, {
          body: "Open thread #206 must remain visible and dispatchable",
        });
        const view = await visual.get(f.changeID, f.userID);
        expect(view.feedback.some((item) => item.id === saved.feedbackId)).toBe(true);
        expect(view.hasMoreResolved).toBe(true);
        expect(view.resolvedTotal).toBe(205);

        let admittedPrompt = "";
        await visual.dispatch(
          f.changeID,
          f.userID,
          { feedback: [{ id: saved.feedbackId }] },
          async (_tx, text) => {
            admittedPrompt = text;
            return "turn-206";
          },
        );
        expect(admittedPrompt).toContain("Open thread #206 must remain visible and dispatchable");

        // 2. Reply #2001 on a resolved thread surfaces at the top of resolved threads with newest reply intact.
        const oldestResolvedId = seedThreads[0]?.id as string;
        const seedMessages = Array.from({ length: 2_000 }, (_, i) => ({
          id: uid(),
          feedback_id: oldestResolvedId,
          author_id: f.userID,
          body: `historical message ${i}`,
          created_at: new Date(2026, 0, 1, 0, 0, i),
        }));
        await sql`INSERT INTO kabiro.review_feedback_message ${sql(seedMessages, "id", "feedback_id", "author_id", "body", "created_at")}`;
        await visual.update(f.changeID, f.userID, {
          feedbackId: oldestResolvedId,
          action: "reply",
          body: "NEWEST REPLY #2001 MUST BE VISIBLE",
        });
        const afterReply = await visual.get(f.changeID, f.userID);
        const repliedThread = afterReply.feedback.find((item) => item.id === oldestResolvedId);
        expect(repliedThread?.messages.at(-1)?.body).toBe("NEWEST REPLY #2001 MUST BE VISIBLE");
        expect(repliedThread?.omittedMessages).toBe(1_901);

        // 3. Oversized open thread set marks prompt truncation explicitly and refuses carryApproval.
        for (let i = 0; i < 20; i++) {
          await visual.create(f.changeID, f.userID, {
            body: `Large open feedback ${i}: ${"x".repeat(1_850)}`,
          });
        }
        await expect(
          visual.dispatch(
            f.changeID,
            f.userID,
            { feedback: [{ id: saved.feedbackId }], carryApproval: true },
            async () => "never-admitted",
          ),
        ).rejects.toMatchObject({ code: "conflict" });
        let truncatedPrompt = "";
        await visual.dispatch(
          f.changeID,
          f.userID,
          { feedback: [{ id: saved.feedbackId }] },
          async (_tx, text) => {
            truncatedPrompt = text;
            return "turn-truncated";
          },
        );
        expect(truncatedPrompt).toContain("omitted due to prompt size limit");
        expect(truncatedPrompt).not.toContain("address all open review feedback threads");
      }),
    60_000,
  );
});
