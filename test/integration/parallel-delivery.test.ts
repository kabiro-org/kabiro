import { afterAll, describe, expect, test } from "bun:test";
import { createDatabase, type DatabaseTransaction } from "#db/client";
import { runtimeIdentity } from "#domain/runtime";
import { createForgejoClient } from "#forge/forge";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { deliveryViewSchema } from "../../apps/kabiro/src/coding/delivery/contracts";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import {
  createChangeIntegration,
  createDeliveryCoordination,
} from "../../apps/kabiro/src/coding/delivery/integration";
import { retryPromotion } from "../../apps/kabiro/src/coding/delivery/promotion";
import { retryVerificationBootstrap } from "../../apps/kabiro/src/coding/delivery/verification";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { candidateReviewFixture as sharedCandidateReviewFixture } from "../fixtures/candidate-review";
import { type SqlExecutor, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import {
  ownedPostgresServer,
  ownedTestDatabase,
  type PostgresIdentity,
} from "../fixtures/postgres-server";
import { withEnv } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

type Fixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type RecoveryFixture = Awaited<ReturnType<typeof deliveryRecoveryFixture>>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type DeliveryRuntime = Parameters<typeof createDeliveryController>[1];
type DeliveryAgent = Parameters<typeof createDeliveryController>[2];

const uid = () => crypto.randomUUID();
const baseSHA = "a".repeat(40);
const main = "e".repeat(40);
const integrated = "f".repeat(40);
const forbid = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};

let postgresServer: ReturnType<typeof ownedPostgresServer> | undefined;
afterAll(async () => {
  await (await postgresServer)?.dispose();
}, 60_000);

async function candidateReviewFixture(
  canonical?: string,
  externalDatabase?: ReturnType<typeof createDatabase>,
) {
  if (externalDatabase) return sharedCandidateReviewFixture(canonical, externalDatabase);
  const supplied = process.env["KABIRO_TEST_POSTGRES"];
  if (!supplied) postgresServer ??= ownedPostgresServer();
  const identity: PostgresIdentity | undefined = supplied
    ? JSON.parse(supplied)
    : (await postgresServer)?.identity;
  if (!identity) throw Error("Owned Delivery PostgreSQL identity is missing");
  const target = await ownedTestDatabase(identity, uid());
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
const run = (name: string, fn: (f: Fixture) => Promise<void>) =>
  test(name, () => withFixture(fn), 60_000);

const approvalCount = (sql: SqlExecutor, changeID: string) =>
  sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${changeID}`;
const mergeCount = (sql: SqlExecutor, changeID: string) =>
  sql`SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${changeID} AND meta->'merge' IS NOT NULL`;
const queueOwner = async (sql: SqlExecutor, projectID: string) =>
  (
    await sql<
      { id: string | null }[]
    >`SELECT delivery_queue_change_id AS id FROM kabiro.project WHERE id=${projectID}`
  )[0]?.id;
const previewAttemptOf = async (sql: SqlExecutor, projectID: string) =>
  (
    await sql<
      { id: string }[]
    >`SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id FROM kabiro.project WHERE id=${projectID}`
  )[0]?.id;
const setAttempt = (sql: SqlExecutor, id: string, state: string, failure?: string | null) =>
  failure === undefined
    ? sql`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${id}`
    : sql`UPDATE kabiro.runtime_attempt SET state=${state}, failure=${failure} WHERE id=${id}`;
const setAttemptWait = (sql: SqlExecutor, id: string, reason: string) =>
  sql`UPDATE kabiro.runtime_attempt SET meta=meta || ${JSON.stringify({ computeWaitReason: reason })}::jsonb WHERE id=${id}`;
const attemptDeleted = async (sql: SqlExecutor, id: string) =>
  (
    await sql`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${id}`
  )[0];
const insertVerification = (
  sql: SqlExecutor,
  id: string,
  changeID: string,
  sha: string,
  userID: string,
  meta?: Record<string, unknown>,
) =>
  meta
    ? sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
        VALUES(${id},${changeID},${sha},1,1,${userID},${JSON.stringify(meta)}::jsonb)`
    : sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,state,action_run_id,created_by,completed_at)
        VALUES(${id},${changeID},${sha},1,'succeeded',1,${userID},now())`;

const promotionRow = (spec: {
  id: string;
  changeID: string;
  commitSha: string;
  userID: string;
  state: "pending" | "succeeded" | "failed";
  previousRuntimeAttemptId?: string | null;
  activeKey?: string | null;
}) => {
  const now = new Date().toISOString();
  return JSON.stringify([
    {
      id: spec.id,
      ordinal: 1,
      commitSha: spec.commitSha,
      previousRuntimeAttemptId: spec.previousRuntimeAttemptId ?? null,
      replacementRuntimeAttemptId: null,
      supersedesId: null,
      retryCommandId: null,
      state: spec.state,
      lastError: null,
      activeKey: spec.activeKey ?? null,
      idempotencyKey: `delivery.promotion:${spec.changeID}:1`,
      createdBy: spec.userID,
      requestedAt: now,
      updatedAt: now,
      completedAt: spec.state === "pending" ? null : now,
    },
  ]);
};

function createConfiguredChangeController(
  database: Fixture["database"],
  stop: () => Promise<null>,
  forge: ForgeClient,
) {
  const config = {
    KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1",
    KABIRO_FORGEJO_TOKEN: "owned",
    KABIRO_FORGEJO_OWNER: "owned",
  };
  const previous = Object.fromEntries(Object.keys(config).map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, config);
    return createChangeController(database, { stop }, undefined, undefined, forge);
  } finally {
    for (const [k, v] of Object.entries(previous))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

const seedRetainedPR = (
  sql: SqlExecutor,
  changeID: string,
  commit: string,
  opts: { repositoryName?: string; title?: string; url?: string } = {},
) =>
  sql`UPDATE kabiro.change SET meta = meta || jsonb_build_object(
    'pullRequest', jsonb_build_object(
      'id', ${uid()}::text, 'state', 'succeeded', 'repositoryOwner', 'owned',
      'repositoryName', ${opts.repositoryName ?? "review"}::text, 'baseBranch', 'main',
      'headBranch', branch_name, 'commitSha', ${commit}::text, 'firstHeadSha', ${commit}::text,
      'title', ${opts.title ?? "Owned candidate"}::text, 'body', '', 'number', 1,
      'url', ${opts.url ?? "https://forge.invalid/owned/review/pulls/1"}::text,
      'error', NULL::text, 'createdBy', created_by::text,
      'createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text
    )
  ) WHERE id=${changeID}`;

async function passingReview(f: Fixture) {
  const turn = await f.activeReview();
  await f.turns.settle(
    turn.id,
    turn.ownerToken,
    "completed",
    "Exact candidate passed",
    async (sql) => {
      await sql`UPDATE kabiro.candidate_review SET state='passed',result=${JSON.stringify({
        verdict: "passed",
        delivery: "ordinary",
        summary: "Exact application behavior checked",
        criteria: [{ criterion: 1, status: "passed", evidence: "Owned exact source observation" }],
        findings: [],
        ui: "not-applicable",
      })}::jsonb,completed_at=now() WHERE id=${f.reviewID}`;
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
    },
  );
}

async function seedApprovalAndMerge(
  sql: SqlExecutor,
  f: Fixture,
  state: "pending" | "succeeded",
  changeState?: "delivering",
) {
  const approvalID = uid();
  await sql`UPDATE kabiro.change
    SET delivery_approvals = delivery_approvals || ${JSON.stringify([
      {
        id: approvalID,
        verificationId: f.verificationID,
        commitSha: f.commit,
        approvedBy: f.userID,
        approvedAt: new Date().toISOString(),
        candidateReviewId: f.reviewID,
      },
    ])}::jsonb,
      meta = meta || jsonb_build_object('merge', jsonb_build_object(
        'id', ${uid()}::text, 'state', ${state}::text, 'approvalId', ${approvalID}::text,
        'commitSha', ${f.commit}::text, 'baseSha', ${baseSHA}::text, 'pullRequestNumber', 1,
        'mergeSha', CASE WHEN ${state}='succeeded' THEN ${f.commit}::text ELSE NULL::text END,
        'error', NULL::text, 'createdBy', ${f.userID}::text, 'createdAt', now()::text, 'updatedAt', now()::text,
        'completedAt', CASE WHEN ${state}='succeeded' THEN now()::text ELSE NULL::text END
      ))
    WHERE id=${f.changeID}`;
  if (changeState) await sql`UPDATE kabiro.change SET state=${changeState} WHERE id=${f.changeID}`;
}

const makeController = (
  f: Fixture,
  opts: {
    forge: unknown;
    runtime?: Partial<DeliveryRuntime> | undefined;
    agent?: DeliveryAgent | undefined;
    integration?: Parameters<typeof createDeliveryController>[5] | undefined;
    retireBranch?: (changeID: string) => Promise<void>;
  },
) =>
  createDeliveryController(
    f.database,
    {
      startVerification: async () => null,
      startStagingReplacement: async () => null,
      pause: async (id) => {
        expect(id).toBe(f.attemptID);
        return null;
      },
      stop: async () => null,
      ...opts.runtime,
    },
    opts.agent ?? { prompt: async () => null },
    opts.retireBranch ?? (async () => {}),
    { client: opts.forge as ForgeClient, owner: "owned" },
    opts.integration,
  );

function delivery(
  f: Fixture,
  queued = false,
  beforeMerge?: () => Promise<void>,
  runtime?: DeliveryRuntime,
) {
  let merges = 0,
    baseReads = 0;
  const controller = makeController(f, {
    forge: {
      getPullRequest: async () => ({ number: 1, headSha: f.commit, merged: merges > 0 }),
      getDefaultBranch: async () => {
        if (++baseReads > 1) await beforeMerge?.();
        return { headSha: merges ? f.commit : baseSHA };
      },
      listFiles: async (_repo: unknown, ref: string) => [
        { path: "src/application.ts", sha: ref, size: 10 },
      ],
      mergeFastForward: async () => {
        merges++;
        return { headSha: f.commit };
      },
    },
    runtime,
    integration: queued ? { reconcile: forbid("Unchanged main needs no integration") } : undefined,
  });
  return { controller, merges: () => merges };
}

const retainedPR = (f: Fixture) => seedRetainedPR(f.database.client, f.changeID, f.commit);

async function additionalTicket(f: Fixture, change = false) {
  const [ticketID, revisionID, changeID] = [uid(), uid(), uid()];
  const sql = f.database.client;
  await sql`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${ticketID},${f.projectID},'Dependent Ticket','ready',${f.userID})`;
  await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
    SELECT ${revisionID},${ticketID},'requirement',1,canonical_content,content_digest,${f.userID} FROM kabiro.ticket_revision WHERE id=${f.revisionID} AND kind='requirement'`;
  if (change) {
    await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${f.userID},requirement_approved_at=now() WHERE id=${ticketID}`;
    await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
      VALUES(${changeID},${f.projectID},${ticketID},${revisionID},${`kabiro/change-${ticketID.replaceAll("-", "").slice(0, 12)}`},${baseSHA},'active',${f.userID})`;
  }
  return {
    ticketID,
    revisionID,
    changeID,
    dispose: () =>
      sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role=replica`;
        await tx`UPDATE kabiro.project SET delivery_queue_change_id=NULL WHERE delivery_queue_change_id IN (SELECT id FROM kabiro.change WHERE ticket_id=${ticketID})`;
        await tx`DELETE FROM kabiro.change WHERE ticket_id=${ticketID}`;
        await tx`UPDATE kabiro.ticket SET approved_requirement_revision_id=NULL,approved_technical_design_revision_id=NULL,requirement_approved_by=NULL,requirement_approved_at=NULL WHERE id=${ticketID}`;
        await tx`DELETE FROM kabiro.ticket_revision WHERE ticket_id=${ticketID}`;
        await tx`DELETE FROM kabiro.ticket_dependency WHERE ticket_id=${ticketID} OR prerequisite_id=${ticketID}`;
        await tx`DELETE FROM kabiro.ticket WHERE id=${ticketID} AND project_id=${f.projectID}`;
      }),
  };
}

async function observedDelivery(f: Fixture, promotion: "succeeded" | "failed" = "succeeded") {
  const sql = f.database.client;
  await passingReview(f);
  await seedApprovalAndMerge(sql, f, "succeeded");
  await sql`UPDATE kabiro.change SET state=${promotion === "succeeded" ? "delivered" : "delivering"},
    staging_promotions = staging_promotions || ${promotionRow({ id: uid(), changeID: f.changeID, commitSha: f.commit, userID: f.userID, state: promotion })}::jsonb WHERE id=${f.changeID}`;
  if (promotion === "succeeded")
    await sql`UPDATE kabiro.ticket SET state='done' WHERE id=${f.ticketID}`;
}

const rollbackRetryDatabase = (database: ReturnType<typeof createDatabase>) => ({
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
});

async function deliveryRecoveryFixture() {
  const owned = await candidateReviewFixture();
  const { database } = owned;
  const sql = database.client;
  let jobs: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  const controllers = new Set<ReturnType<typeof createDeliveryController>>();
  try {
    const sha = owned.commit;
    await sql`DELETE FROM kabiro.candidate_review WHERE id=${owned.reviewID}`;
    await sql`DELETE FROM kabiro.verification WHERE id=${owned.verificationID}`;
    await sql`UPDATE kabiro.project SET repository_url = 'https://owned-build.kabiro.invalid/owned/build.git' WHERE id = ${owned.projectID}`;
    jobs = await nativeJobsFixture(database, owned.projectID);
    const native = jobs;
    await seedRetainedPR(sql, owned.changeID, sha, {
      repositoryName: "build",
      title: "Owned",
      url: "http://forge.invalid/pr/1",
    });
    let head = sha,
      base = baseSHA,
      status = "failure";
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
      database,
      sql,
      owned,
      native,
      controllers,
      sha,
      forge,
      controller(
        runtime: Partial<DeliveryRuntime> = {},
        agent: DeliveryAgent = { prompt: async () => null },
        retireBranch: (changeID: string) => Promise<void> = async () => {},
        client: unknown = forge,
      ) {
        const ctl = makeController(owned, {
          forge: client,
          runtime: { pause: async () => null, ...runtime },
          agent,
          retireBranch,
        });
        controllers.add(ctl);
        return ctl;
      },
      async approvedMerge(state: "pending" | "succeeded" = "succeeded") {
        await insertVerification(sql, owned.verificationID, owned.changeID, sha, owned.userID);
        await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
          VALUES(${owned.reviewID},${owned.verificationID},${owned.changeID},${sha},${baseSHA},${owned.userID})`;
        await passingReview(owned);
        await seedApprovalAndMerge(sql, owned, state, "delivering");
      },
      async seedPromotion(promotion: string) {
        await sql`UPDATE kabiro.project SET staging_preview=${JSON.stringify({ state: "pending", revision: baseSHA, runtimeAttemptId: null })}::jsonb, updated_at=now() WHERE id=${owned.projectID}`;
        const previous = await native.startStaging(owned.userID);
        await setAttempt(sql, previous, "ready");
        await this.approvedMerge();
        await sql`UPDATE kabiro.change SET staging_promotions = staging_promotions || ${promotionRow(
          {
            id: promotion,
            changeID: owned.changeID,
            commitSha: sha,
            userID: owned.userID,
            state: "pending",
            previousRuntimeAttemptId: previous,
            activeKey: `delivery.promotion:${owned.projectID}`,
          },
        )}::jsonb WHERE id=${owned.changeID}`;
        return previous;
      },
      previewAttempt: () => previewAttemptOf(sql, owned.projectID),
      setHead(v: string) {
        head = v;
      },
      setBase(v: string) {
        base = v;
      },
      setStatus(v: string) {
        status = v;
      },
      async dispose() {
        try {
          for (const c of controllers) await c.close();
          await native.close();
        } finally {
          await owned.dispose();
        }
      },
    };
  } catch (cause) {
    try {
      await jobs?.close();
    } finally {
      await owned.dispose();
    }
    throw cause;
  }
}

const withDelivery = <T>(fn: (f: RecoveryFixture) => Promise<T>) =>
  withOwnedResource(deliveryRecoveryFixture, fn);

describe("Parallel delivery coordination and integration", () => {
  test.each(["released", "claimed-by-another-change"] as const)(
    "Delivery slot release during manual approval: %s",
    (interleaving) =>
      withFixture(async (f) => {
        const sql = f.database.client;
        let controller: ReturnType<typeof createDeliveryController> | undefined;
        let other: Awaited<ReturnType<typeof additionalTicket>> | undefined;
        try {
          await passingReview(f);
          await retainedPR(f);
          if (interleaving === "claimed-by-another-change") other = await additionalTicket(f, true);
          const queue = createDeliveryCoordination(f.database);
          let released = false;
          controller = makeController(f, {
            forge: {
              getPullRequest: async () => {
                if (!released) {
                  released = true;
                  await queue.release(f.changeID);
                  if (other) expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
                }
                return { number: 1, headSha: f.commit, merged: false };
              },
              getDefaultBranch: async () => ({ headSha: baseSHA }),
              mergeFastForward: async () => ({ headSha: f.commit }),
            },
            runtime: { pause: forbid("A lost Delivery slot must not pause Coding compute") },
            integration: { reconcile: forbid("Unchanged main needs no integration") },
          });
          if (other) {
            await expect(controller.approve(f.changeID, f.userID)).rejects.toThrow(
              "This candidate no longer owns the Project Delivery slot.",
            );
            expect(await approvalCount(sql, f.changeID)).toHaveLength(0);
            expect(await queueOwner(sql, f.projectID)).toBe(other.changeID);
          } else {
            await controller.approve(f.changeID, f.userID);
            expect(
              await sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${f.changeID}
                AND el->>'candidateReviewId'=${f.reviewID} AND el->>'verificationId'=${f.verificationID} AND el->>'commitSha'=${f.commit}`,
            ).toHaveLength(1);
            expect(await mergeCount(sql, f.changeID)).toHaveLength(1);
          }
          expect(released).toBe(true);
        } finally {
          await controller?.close();
          await other?.dispose();
        }
      }),
    60_000,
  );

  run("Delivery slot release rechecks a merge intent after waiting for its row lock", async (f) => {
    const sql = f.database.client;
    let release: Promise<void> | undefined;
    try {
      await passingReview(f);
      const queue = createDeliveryCoordination(f.database);
      expect(await queue.claim(f.projectID, f.changeID)).toBe(true);
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM kabiro.project WHERE id=${f.projectID} FOR UPDATE`;
        release = queue.release(f.changeID);
        await eventually(
          () => sql<{ waiting: boolean }[]>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
              AND wait_event_type='Lock' AND query LIKE '%"kabiro"."project"%' AND query LIKE '%delivery_queue_change_id%') AS waiting`,
          (rows) => rows[0]?.waiting === true,
          "The original release did not reach the locked Delivery slot",
        );
        await seedApprovalAndMerge(tx, f, "pending");
      });
      await release;
      expect(await queueOwner(sql, f.projectID)).toBe(f.changeID);
    } finally {
      await release?.catch(() => {});
    }
  });

  test.each(["open", "implemented"] as const)(
    "human feedback %s blocks integration and merge, not submitted checks or independent review",
    (feedbackState) =>
      withFixture(async (f) => {
        const sql = f.database.client;
        const feedbackID = uid();
        let integrations = 0,
          reviews = 0;
        await retainedPR(f);
        await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
        await sql`DELETE FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
        await sql`DELETE FROM kabiro.verification WHERE id=${f.verificationID}`;
        await sql`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,state,commit_sha)
          VALUES(${feedbackID},${f.changeID},${f.userID},'thread',${feedbackState},${f.commit})`;
        const controller = makeController(f, {
          forge: {
            getPullRequest: async () => ({ number: 1, headSha: f.commit, merged: false }),
            getDefaultBranch: async () => ({ headSha: main }),
            getFile: async () => "Owned protected workflow",
            listActionRuns: async () => [],
          },
          runtime: {
            startVerification: forbid("Owned checks wait for the forge run observation"),
            startStagingReplacement: forbid("Open human feedback cannot promote"),
            pause: forbid("Open human feedback cannot pause Coding compute"),
          },
          agent: {
            prompt: forbid("Checking submitted work cannot commission implementation"),
            review: async (changeID, reviewID, userID) => {
              if (!(await createReviewAdmission(f.database)(changeID, reviewID, userID)).replayed)
                reviews++;
            },
          },
          integration: {
            reconcile: async () => {
              integrations++;
              throw new Error("Open human feedback cannot integrate source");
            },
          },
        });
        await controller.reconcile(f.changeID);
        const [verification] = await sql<{ id: string; state: string; commit: string }[]>`
          SELECT id,state,commit_sha AS commit FROM kabiro.verification WHERE change_id=${f.changeID}`;
        expect(verification).toMatchObject({ state: "pending", commit: f.commit });
        await sql`UPDATE kabiro.verification SET state='succeeded',completed_at=now(),action_run_id=1 WHERE id=${fixtureValue(verification, "verification").id}`;
        await controller.reconcile(f.changeID);
        expect([
          reviews,
          integrations,
          (await controller.get(f.changeID))?.["openReviewThreads"],
        ]).toEqual([1, 0, 1]);
        expect(await mergeCount(sql, f.changeID)).toHaveLength(0);
        expect(await approvalCount(sql, f.changeID)).toHaveLength(0);
        expect(
          (
            await sql<
              { state: string }[]
            >`SELECT state FROM kabiro.review_feedback WHERE id=${feedbackID}`
          )[0]?.state,
        ).toBe(feedbackState);
        await withOwnedResource(
          () => additionalTicket(f, true),
          async (independent) => {
            const queue = createDeliveryCoordination(f.database);
            expect(await queue.claim(f.projectID, independent.changeID)).toBe(true);
            await queue.release(independent.changeID);
          },
        );
      }),
    60_000,
  );

  run(
    "integration merges current main, updates head_sha and integration_base_sha, and requires fresh review",
    async (f) => {
      const sql = f.database.client;
      await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID);
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
      const actions: string[] = [];
      f.hub.parentOperation = async (_attempt, message, beforeSend) => {
        let sent = false;
        await beforeSend?.(() => {
          sent = true;
        });
        expect(sent).toBe(true);
        actions.push(message.action);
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
      expect(
        (
          await sql<
            { base: string; head: string; integrationBase: string; error: string | null }[]
          >`
        SELECT base_sha AS base, head_sha AS head, integration_base_sha AS "integrationBase", failure AS error FROM kabiro.change WHERE id=${f.changeID}`
        )[0],
      ).toEqual({ base: baseSHA, head: integrated, integrationBase: main, error: null });
      await expect(
        createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID),
      ).rejects.toThrow("current verified candidate");
      const [verificationID, reviewID] = [uid(), uid()];
      await insertVerification(sql, verificationID, f.changeID, integrated, f.userID);
      await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
      VALUES(${reviewID},${verificationID},${f.changeID},${integrated},${main},${f.userID})`;
      expect(
        (await createReviewAdmission(f.database)(f.changeID, reviewID, f.userID)).replayed,
      ).toBe(false);
    },
  );

  run(
    "Project Delivery is exclusive, blocked work can be bypassed, and failed Promotion fences later Delivery after recovery",
    (f) =>
      withOwnedResource(
        () => additionalTicket(f, true),
        async (other) => {
          const queue = createDeliveryCoordination(f.database);
          const claims = await Promise.all([
            queue.claim(f.projectID, f.changeID),
            queue.claim(f.projectID, other.changeID),
          ]);
          expect(claims.filter(Boolean)).toHaveLength(1);
          await queue.release(claims[0] ? f.changeID : other.changeID);
          expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
          await queue.release(other.changeID);
          expect(await queue.claim(f.projectID, f.changeID)).toBe(true);
          await observedDelivery(f, "failed");
          await queue.release(f.changeID);
          expect(await queue.claim(f.projectID, other.changeID)).toBe(false);
          expect(
            await createDeliveryCoordination(f.database).claim(f.projectID, other.changeID),
          ).toBe(false);
        },
      ),
  );

  run(
    "dependent implementation rejects until prerequisite Delivery succeeds, then commissions on the delivered base",
    (f) =>
      withOwnedResource(
        () => additionalTicket(f),
        async (dependent) => {
          const sql = f.database.client;
          await sql`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${f.projectID},${dependent.ticketID},${f.ticketID},${f.userID})`;
          let base = baseSHA,
            starts = 0;
          const forge = {
            getDefaultBranch: async () => ({ name: "main", headSha: base }),
            getBranch: async (_repo: unknown, name: string) => ({ name, headSha: base }),
            ensureBranch: async (_repo: unknown, name: string) => ({ name, headSha: base }),
          } as unknown as ForgeClient;
          const changes = createConfiguredChangeController(f.database, async () => null, forge);
          const startOpts = {
            commandID: uid(),
            revisionID: dependent.revisionID,
            admitBuild: async () => void starts++,
          };
          await expect(
            changes.start(dependent.ticketID, f.userID, startOpts),
          ).rejects.toMatchObject({
            code: "conflict",
            message: expect.stringContaining("Prerequisites must be delivered"),
          });
          expect(starts).toBe(0);
          expect(
            await sql`SELECT id FROM kabiro.change WHERE ticket_id=${dependent.ticketID}`,
          ).toHaveLength(0);
          await observedDelivery(f);
          base = f.commit;
          expect((await changes.start(dependent.ticketID, f.userID, startOpts))?.baseSha).toBe(
            f.commit,
          );
          await eventually(
            async () =>
              (
                await sql<
                  { state: string }[]
                >`SELECT state FROM kabiro.change WHERE ticket_id=${dependent.ticketID}`
              )[0]?.state === "active",
            Boolean,
            "The commissioned dependent branch did not settle",
          );
          expect(starts).toBe(1);
        },
      ),
  );

  run("only observed integration conflicts commission the existing implementer", async (f) => {
    await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID);
    await f.database
      .client`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
    f.hub.parentOperation = async (_attempt, _message, beforeSend) => {
      await beforeSend?.(() => {});
      throw new RuntimeParentOperationError("git-prepare-integration", "integration has conflicts");
    };
    const prompts: { id: string; text: string }[] = [];
    const integration = createChangeIntegration(
      f.database,
      f.hub,
      { prompt: async (_change, text, _user, id) => void prompts.push({ id, text }) },
      { startPersisted: async () => null },
    );
    expect(await integration.reconcile(f.changeID, main)).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(await integration.reconcile(f.changeID, main)).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toContain(main);
    expect(prompts[0]?.text).toContain("Do not start another merge");
  });

  run(
    "a candidate awaiting human Delivery does not reclaim the queue ahead of independent work",
    (f) =>
      withOwnedResource(
        () => additionalTicket(f, true),
        async (other) => {
          const sql = f.database.client;
          await passingReview(f);
          await retainedPR(f);
          const d = delivery(f, true);
          const queue = createDeliveryCoordination(f.database);
          await d.controller.reconcile(f.changeID);
          expect(
            (
              await sql<
                { sha: string }[]
              >`SELECT meta->>'deliveryWaitingSha' AS sha FROM kabiro.change WHERE id=${f.changeID}`
            )[0]?.sha,
          ).toBe(f.commit);
          expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
          await d.controller.reconcile(f.changeID);
          expect(await queueOwner(sql, f.projectID)).toBe(other.changeID);
        },
      ),
  );

  run(
    "human-approved Delivery merges the reviewed commit and keeps healthy Staging until its replacement is ready",
    async (f) => {
      const sql = f.database.client;
      let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
      let controller: ReturnType<typeof createDeliveryController> | undefined;
      try {
        const other = await additionalTicket(f, true);
        const jobs = await nativeJobsFixture(f.database, f.projectID);
        native = jobs;
        await passingReview(f);
        await retainedPR(f);
        const queue = createDeliveryCoordination(f.database);
        await sql`UPDATE kabiro.project SET staging_preview=${JSON.stringify({ state: "pending", revision: baseSHA, runtimeAttemptId: null })}::jsonb WHERE id=${f.projectID}`;
        const previous = await jobs.startStaging(f.userID);
        await setAttempt(sql, previous, "ready");
        const paused: string[] = [];
        const d = delivery(f, true, undefined, {
          startVerification: forbid(
            "Completed exact checks must not commission another native job",
          ),
          startStagingReplacement: async (id, userID) => {
            await jobs.startStaging(userID, id);
            return null;
          },
          pause: async (id) => {
            expect(id).toBe(f.attemptID);
            paused.push(id);
            return null;
          },
          stop: async (id) => {
            expect(id).not.toBe(f.attemptID);
            await jobs.stop(id);
            return null;
          },
        });
        controller = d.controller;
        await d.controller.approve(f.changeID, f.userID);
        await d.controller.reconcile(f.changeID);
        expect(d.merges()).toBe(1);
        const [promotion] = await sql<{ id: string; replacement: string }[]>`
        SELECT el->>'id' AS id, el->>'replacementRuntimeAttemptId' AS replacement
        FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE id=${f.changeID}`;
        const replacement = fixtureValue(promotion, "promotion").replacement;
        expect(replacement).not.toBe(previous);
        await d.controller.reconcile(f.changeID);
        expect(await previewAttemptOf(sql, f.projectID)).toBe(previous);
        expect(await queue.claim(f.projectID, other.changeID)).toBe(false);
        await setAttempt(sql, replacement, "ready");
        await d.controller.reconcile(f.changeID);
        expect(
          (
            await sql<{ state: string; revision: string }[]>`
          SELECT ticket.state,project.staging_preview->>'revision' AS revision
          FROM kabiro.ticket ticket JOIN kabiro.project project ON project.id=ticket.project_id WHERE ticket.id=${f.ticketID}`
          )[0],
        ).toEqual({ state: "done", revision: f.commit });
        expect(paused).toEqual([f.attemptID]);
        expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
        expect(jobs.calls.filter((c) => c.method === "CreateActor")).toHaveLength(2);
        expect(jobs.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
        expect(await attemptDeleted(sql, previous)).toEqual({ confirmed: true });
      } finally {
        await controller?.close();
        await native?.close();
      }
    },
  );

  run(
    "a cold Ticket Sandbox waits without marking undispatched integration as an uncertain Git write",
    async (f) => {
      const sql = f.database.client;
      await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID);
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
      await setAttempt(sql, f.attemptID, "starting");
      const actions: string[] = [];
      f.hub.parentOperation = async (_attempt, message, beforeSend) => {
        await beforeSend?.(() => {});
        actions.push(message.action);
        return { commitSHA: integrated, remoteSHA: integrated };
      };
      const integration = createChangeIntegration(
        f.database,
        f.hub,
        { prompt: async () => null },
        { startPersisted: async () => null },
      );
      expect(await integration.reconcile(f.changeID, main)).toBe(false);
      expect(actions).toHaveLength(0);
      expect(
        (
          await sql<
            { error: string | null }[]
          >`SELECT failure AS error FROM kabiro.change WHERE id=${f.changeID}`
        )[0]?.error,
      ).toBeNull();
      await setAttempt(sql, f.attemptID, "ready");
      expect(await integration.reconcile(f.changeID, main)).toBe(true);
      expect(actions).toEqual(["git-prepare-integration", "git-push"]);
    },
  );

  run(
    "a second Delivery reconcile skips while another Project Delivery command holds the project singleflight",
    async (f) => {
      const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let firstController: ReturnType<typeof createDeliveryController> | undefined;
      let secondController: ReturnType<typeof createDeliveryController> | undefined;
      let inflight: Promise<void> | undefined;
      try {
        await passingReview(f);
        await retainedPR(f);
        firstController = makeController(f, {
          forge: {
            getPullRequest: async () => ({ number: 1, headSha: f.commit, merged: false }),
            getDefaultBranch: async () => {
              entered.resolve();
              await release.promise;
              throw new Error("Simulated transient forge interruption");
            },
            mergeFastForward: async () => ({ headSha: f.commit }),
          },
          integration: { reconcile: forbid("Unchanged main needs no integration") },
        });
        const second = delivery(f, true);
        secondController = second.controller;
        inflight = firstController.reconcile(f.changeID);
        await entered.promise;
        await second.controller.reconcile(f.changeID);
        expect(
          await f.database
            .client`SELECT id FROM kabiro.change WHERE id=${f.changeID} AND (meta->>'deliveryWaitingSha') IS NOT NULL`,
        ).toHaveLength(0);
        release.resolve();
        await inflight;
        await second.controller.reconcile(f.changeID);
        expect(
          await f.database
            .client`SELECT id FROM kabiro.change WHERE id=${f.changeID} AND (meta->>'deliveryWaitingSha')=${f.commit}`,
        ).toHaveLength(1);
        expect(second.merges()).toBe(0);
      } finally {
        release.resolve();
        await inflight?.catch(() => {});
        await firstController?.close();
        await secondController?.close();
      }
    },
  );

  test.each(["unmerged", "already-merged"] as const)(
    "pending merge handles moved default branch based on Forgejo PR merged state (%s)",
    (prState) =>
      withFixture((f) =>
        withOwnedResource(
          () => additionalTicket(f, true),
          async (other) => {
            await passingReview(f);
            await retainedPR(f);
            await seedApprovalAndMerge(f.database.client, f, "pending", "delivering");
            const promotionStarts: string[] = [];
            const controller = makeController(f, {
              forge: {
                getPullRequest: async () => ({
                  number: 1,
                  headSha: f.commit,
                  merged: prState === "already-merged",
                }),
                getDefaultBranch: async () => ({ headSha: main }),
                mergeFastForward: forbid(
                  "A moved-base pending merge must not call mergeFastForward",
                ),
              },
              runtime: {
                startStagingReplacement: async (promotionID) => {
                  promotionStarts.push(promotionID);
                  return null;
                },
                pause: forbid("Pending merge reconciliation must not pause Coding compute"),
              },
            });
            await controller.reconcile(f.changeID);
            const [row] = await f.database.client<
              { state: string; mergeSha: string | null; changeState: string }[]
            >`
            SELECT meta->'merge'->>'state' AS state, meta->'merge'->>'mergeSha' AS "mergeSha", state AS "changeState"
            FROM kabiro.change WHERE id=${f.changeID}`;
            if (prState === "unmerged") {
              expect(row).toEqual({ state: "failed", mergeSha: null, changeState: "active" });
              expect(promotionStarts).toHaveLength(0);
              expect(
                await createDeliveryCoordination(f.database).claim(f.projectID, other.changeID),
              ).toBe(true);
            } else {
              expect(row).toEqual({
                state: "succeeded",
                mergeSha: f.commit,
                changeState: "delivering",
              });
              expect(promotionStarts).toHaveLength(1);
              const promotions = await f.database
                .client`SELECT el->>'commitSha' AS commit_sha FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE id=${f.changeID}`;
              expect(promotions.map((p) => p["commit_sha"])).toEqual([f.commit]);
            }
          },
        ),
      ),
    60_000,
  );
});

describe("Delivery recovery, verification bootstrap and promotion retry", () => {
  test(
    "failed Verification compute is visible while human editing fences reconciliation",
    () =>
      withDelivery(async (f) => {
        const { sql, owned } = f;
        const verificationID = uid();
        const unavailable = forbid(
          "Status reads must not start compute, inference or external mutations",
        );
        await insertVerification(sql, verificationID, owned.changeID, f.sha, owned.userID, {
          runnerUuid: uid(),
          runnerToken: "owned-unused",
          runnerJobHandle: "owned-startup-job",
        });
        const attemptID = await f.native.startVerification(verificationID, owned.userID);
        await sql`UPDATE kabiro.verification SET state='runner-starting' WHERE id=${verificationID}`;
        await setAttempt(sql, attemptID, "failed", "no space left on device");
        const changes = createConfiguredChangeController(f.database, unavailable, f.forge);
        const deliveryCtl = f.controller(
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
        for (const state of ["failed", "stopped"] as const) {
          await setAttempt(sql, attemptID, state);
          expect(await deliveryCtl.get(owned.changeID)).toMatchObject({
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
        await sql`UPDATE kabiro.verification SET state='failed',completed_at=now(),
          meta=meta||jsonb_build_object('diagnosis',${JSON.stringify({ kind: "execution-failed", runtimeAttemptId: attemptID, summary: "no space left on device", jobs: [] })}::jsonb) WHERE id=${verificationID}`;
        const commandID = uid();
        const [beforeRetry] =
          await sql`SELECT * FROM kabiro.verification WHERE id=${verificationID}`;
        if (!beforeRetry) throw new Error("Missing exact failed Verification");
        const retryBootstrap = (db = f.database) =>
          retryVerificationBootstrap(
            db,
            owned.changeID,
            owned.userID,
            commandID,
            verificationID,
            attemptID,
          );
        await expect(retryBootstrap(rollbackRetryDatabase(f.database))).rejects.toThrow(
          "Owned retry transaction rollback",
        );
        expect(
          (await sql`SELECT * FROM kabiro.verification WHERE id=${verificationID}`)[0],
        ).toEqual(beforeRetry);
        await retryBootstrap();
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
            retryablePredecessorAttemptId: attemptID,
          },
        });
        for (const field of [
          "id",
          "change_id",
          "commit_sha",
          "action_run_id",
          "action_run_url",
          "pull_request_number",
          "created_by",
          "created_at",
        ])
          expect(reset?.[field]).toEqual(beforeRetry[field]);
        const [beforeMeta, resetMeta] = [
          (beforeRetry["meta"] ?? {}) as Record<string, unknown>,
          (reset?.["meta"] ?? {}) as Record<string, unknown>,
        ];
        for (const field of ["runnerId", "runnerJobHandle", "repairPromptedAt"])
          expect(resetMeta[field]).toEqual(beforeMeta[field]);
        await expect(retryBootstrap()).rejects.toMatchObject({ code: "conflict" });
        await sql`UPDATE kabiro.verification SET meta=meta||jsonb_build_object('runnerUuid',${uid()}::text,'runnerToken','owned-retry-token') WHERE id=${verificationID}`;
        const replacementID = await f.native.startVerification(verificationID, owned.userID);
        expect(replacementID).toBe(runtimeIdentity(verificationID, 2).attemptID);
        await sql`UPDATE kabiro.verification SET state='runner-starting' WHERE id=${verificationID}`;
        const afterRetry = f.native.calls.length;
        expect(await deliveryCtl.get(owned.changeID)).toMatchObject({
          verificationState: "runner-starting",
          verificationSummary: null,
          verificationFailureKind: null,
          verificationPreparationFailure: null,
        });
        expect((await changes.get(owned.changeID))?.verificationState).toBe("runner-starting");
        const deliveryRead = async () =>
          deliveryViewSchema.parse(await deliveryCtl.get(owned.changeID));
        const expectWait = async (expected: boolean) =>
          expect((await deliveryRead()).verificationComputeWait).toBe(expected);
        await setAttemptWait(sql, attemptID, "compute-capacity");
        await expectWait(false);
        await setAttemptWait(sql, replacementID, "compute-capacity");
        for (const state of ["pending", "runner-starting"] as const) {
          await sql`UPDATE kabiro.verification SET state=${state} WHERE id=${verificationID}`;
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
        for (const [mutate, expected] of [
          [
            () =>
              sql`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`,
            false,
          ],
          [
            () =>
              sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${owned.userID}`,
            true,
          ],
          [
            () =>
              sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${owned.userID}`,
            false,
          ],
          [
            () =>
              sql`UPDATE kabiro.account_access SET disabled_at=NULL,directory_disabled_at=now() WHERE user_id=${owned.userID}`,
            false,
          ],
          [
            () =>
              sql`UPDATE kabiro.account_access SET directory_disabled_at=NULL WHERE user_id=${owned.userID}`,
            true,
          ],
          [
            () =>
              sql`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${owned.userID}`,
            false,
          ],
          [
            () =>
              sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${owned.userID},'developer',${owned.userID})`,
            true,
          ],
          [
            () => sql`UPDATE kabiro.runtime_attempt SET ready_at=now() WHERE id=${replacementID}`,
            false,
          ],
          [
            () => sql`UPDATE kabiro.runtime_attempt SET ready_at=NULL WHERE id=${replacementID}`,
            true,
          ],
        ] as const) {
          await mutate();
          await expectWait(expected);
        }
        const checksStopID = uid();
        await sql`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${checksStopID}::text) WHERE id=${owned.changeID}`;
        await expectWait(false);
        await sql`UPDATE kabiro.change SET session_stop_pending=false WHERE id=${owned.changeID}`;
        expect(await deliveryRead()).toMatchObject({
          verificationComputeWait: false,
          checksStopId: checksStopID,
        });
        await sql`UPDATE kabiro.change SET session_state='committed',meta=meta || jsonb_build_object('sessionStopId', NULL::text) WHERE id=${owned.changeID}`;
        for (const mutate of [
          () => sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${owned.changeID}`,
          () =>
            sql`UPDATE kabiro.change SET cancel_requested_at=NULL,state='failed' WHERE id=${owned.changeID}`,
          async () => {
            await sql`UPDATE kabiro.change SET state='active' WHERE id=${owned.changeID}`;
            await sql`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${owned.ticketID}`;
          },
          async () => {
            await sql`UPDATE kabiro.ticket SET trashed_at=NULL WHERE id=${owned.ticketID}`;
            await setAttemptWait(sql, replacementID, "accounting-incomplete");
          },
        ]) {
          await mutate();
          await expectWait(false);
        }
        await setAttemptWait(sql, replacementID, "compute-capacity");
        for (const state of ["running", "cancelled", "succeeded"] as const) {
          await sql`UPDATE kabiro.verification SET state=${state}, completed_at=CASE WHEN ${state !== "running"} THEN now() END WHERE id=${verificationID}`;
          await expectWait(false);
        }
        await sql`UPDATE kabiro.verification SET state='runner-starting',completed_at=NULL WHERE id=${verificationID}`;
        await expectWait(true);
        for (const state of ["failed", "stopped"] as const) {
          await setAttempt(sql, replacementID, state, "Check environment could not start");
          expect(await deliveryRead()).toMatchObject({
            verificationState: "failed",
            verificationComputeWait: false,
            verificationFailureKind: "execution-failed",
            verificationSummary: "Check environment could not start",
          });
        }
        const preparationIssue = "Native WorkerPool capacity refused preparation before dispatch";
        await setAttempt(sql, replacementID, "starting", preparationIssue);
        expect(await deliveryCtl.get(owned.changeID)).toMatchObject({
          verificationState: "runner-starting",
          verificationFailureKind: null,
          verificationPreparationFailure: preparationIssue,
          verificationComputeWait: false,
        });
        await setAttempt(sql, replacementID, "ready");
        expect(await deliveryCtl.get(owned.changeID)).toMatchObject({
          verificationState: "runner-starting",
          verificationPreparationFailure: null,
          verificationComputeWait: false,
        });
        await sql`UPDATE kabiro.verification SET state='succeeded',summary='Exact checks passed',completed_at=now() WHERE id=${verificationID}`;
        await setAttempt(sql, replacementID, "failed", "cleanup failed");
        expect(await deliveryCtl.get(owned.changeID)).toMatchObject({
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
        await setAttempt(sql, replacementID, "stopping");
        await expectWait(false);
        expect(
          (await sql`SELECT state FROM kabiro.runtime_attempt WHERE id=${replacementID}`)[0]?.[
            "state"
          ],
        ).toBe("stopping");
        await expectWait(false);
        expect(
          (await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${attemptID}`)[0],
        ).toEqual({ state: "stopped", failure: "no space left on device" });
        expect(
          await sql`SELECT id FROM kabiro.runtime_attempt WHERE verification_id=${verificationID}`,
        ).toHaveLength(2);
        expect(await approvalCount(sql, owned.changeID)).toHaveLength(0);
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
            startVerification: forbid("Completed failed run must not start compute"),
            pause: forbid("Failed Verification must not pause Coding compute"),
          },
          {
            prompt: async (changeID, text, userID, commandID, repair) =>
              void prompts.push({ changeID, text, userID, commandID, repair }),
          },
        );
        await controller.reconcile(f.owned.changeID);
        await controller.reconcile(f.owned.changeID);
        const [verification] = await f.sql<
          { id: string; state: string; sha: string; repaired: boolean }[]
        >`
          SELECT id, state, commit_sha AS sha, (meta->>'repairPromptedAt') IS NOT NULL AS repaired FROM kabiro.verification WHERE change_id = ${f.owned.changeID}`;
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
        expect(await approvalCount(f.sql, f.owned.changeID)).toHaveLength(0);
      }),
    60_000,
  );

  test.each(["failure", "success"] as const)(
    "exact %s Verification waits for compute cleanup and runner revocation before its handoff",
    (status) =>
      withDelivery(async (f) => {
        const { sql, owned } = f;
        const verificationID = uid();
        const repairs: string[] = [],
          reviews: string[] = [],
          stops: string[] = [];
        let runnerRevoked = false;
        f.setStatus(status);
        await insertVerification(sql, verificationID, owned.changeID, f.sha, owned.userID, {
          runnerId: 27,
          runnerUuid: uid(),
          runnerToken: "owned-unused",
          runnerJobHandle: "owned-cleanup-job",
        });
        const attemptID = await f.native.startVerification(verificationID, owned.userID);
        await sql`UPDATE kabiro.verification SET state='running' WHERE id=${verificationID}`;
        const controller = f.controller(
          {
            startVerification: forbid("Completed checks must not commission more compute"),
            pause: forbid("Verification handoff must not pause Coding compute"),
            stop: async (id) => {
              stops.push(id);
              await setAttempt(sql, id, "stopping");
              return null;
            },
          },
          {
            prompt: async (_c, _t, _u, commandID) => void repairs.push(commandID),
            review: async (_c, reviewID) => void reviews.push(reviewID),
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
        for (const state of ["ready", "stopping"] as const) {
          await setAttempt(sql, attemptID, state, null);
          await controller.reconcile(owned.changeID);
          expect([repairs, reviews]).toEqual([[], []]);
          expect(
            await sql`SELECT id FROM kabiro.verification WHERE id=${verificationID} AND state=${status === "success" ? "succeeded" : "failed"} AND (meta->>'repairPromptedAt') IS NULL AND (meta->>'runnerId')::bigint=27`,
          ).toHaveLength(1);
        }
        await setAttempt(sql, attemptID, "stopped");
        await controller.reconcile(owned.changeID);
        expect([repairs, reviews]).toEqual([[], []]);
        runnerRevoked = true;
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
          { pause: forbid("A moving candidate must not pause Coding compute") },
          { prompt: forbid("Green run must not repair") },
        );
        await controller.reconcile(f.owned.changeID);
        if (moved === "head") f.setHead(main);
        else f.setBase(main);
        await expect(controller.approve(f.owned.changeID, f.owned.userID)).rejects.toThrow(
          "Current commit is not eligible for delivery",
        );
        expect(await approvalCount(f.sql, f.owned.changeID)).toHaveLength(0);
        expect(await mergeCount(f.sql, f.owned.changeID)).toHaveLength(0);
      }),
    60_000,
  );

  test.each(["pending", "succeeded"] as const)(
    "first Delivery creates one Promotion without a previous Staging after a %s merge",
    (state) =>
      withDelivery(async (f) => {
        await f.approvedMerge(state);
        if (state === "succeeded") f.setBase(f.sha);
        const merges: string[] = [],
          starts: string[] = [];
        const controller = f.controller(
          {
            startStagingReplacement: async (id, userID) => {
              starts.push(id);
              await f.native.startStaging(userID, id);
              return null;
            },
            pause: forbid("Starting Promotion must not pause Coding before readiness"),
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
          SELECT el->>'id' AS id, el->>'commitSha' AS commit_sha, el->>'previousRuntimeAttemptId' AS previous_runtime_attempt_id,
            el->>'replacementRuntimeAttemptId' AS replacement_runtime_attempt_id, el->>'state' AS state, (el->>'ordinal')::integer AS ordinal
          FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE id=${f.owned.changeID}`;
        expect(promotions).toHaveLength(1);
        expect(promotions[0]).toMatchObject({
          commit_sha: f.sha,
          previous_runtime_attempt_id: null,
          state: "starting",
          ordinal: 1,
        });
        expect(promotions[0]?.["replacement_runtime_attempt_id"]).toBeString();
        expect([starts, merges]).toEqual([
          [promotions[0]?.["id"]],
          state === "pending" ? [f.sha] : [],
        ]);
        const mergeOp = () =>
          f.sql`SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${f.owned.changeID}`;
        const savedMerge = await mergeOp();
        await controller.reconcile(f.owned.changeID);
        expect(
          await f.sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE id=${f.owned.changeID}`,
        ).toHaveLength(1);
        expect(starts).toEqual([promotions[0]?.["id"]]);
        expect(await mergeOp()).toEqual(savedMerge);
        const [preview] =
          await f.sql`SELECT staging_preview->>'revision' AS revision, (staging_preview->>'runtimeAttemptId')::uuid AS runtime_attempt_id FROM kabiro.project WHERE id=${f.owned.projectID}`;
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
        const stopped: string[] = [],
          paused: string[] = [],
          retired: string[] = [];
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
          async (id) => void retired.push(id),
        );
        await controller.reconcile(f.owned.changeID);
        expect([await f.previewAttempt(), stopped, paused]).toEqual([previous, [], []]);
        await setAttempt(f.sql, replacement, "ready");
        await controller.reconcile(f.owned.changeID);
        expect(
          (
            await f.sql<
              { id: string; sha: string }[]
            >`SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id, staging_preview->>'revision' AS sha FROM kabiro.project WHERE id = ${f.owned.projectID}`
          )[0],
        ).toEqual({ id: replacement, sha: f.sha });
        expect((await controller.get(f.owned.changeID))?.["cleanupError"]).toBe(
          "Owned cleanup response lost",
        );
        await controller.reconcile(f.owned.changeID);
        expect((await controller.get(f.owned.changeID))?.["cleanupError"]).toBeNull();
        expect([stopped, paused, retired]).toEqual([
          [previous, previous],
          [f.owned.attemptID],
          [f.owned.changeID],
        ]);
        expect(stopped).not.toContain(replacement);
        expect(await attemptDeleted(f.sql, previous)).toEqual({ confirmed: true });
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
        await setAttempt(sql, failed, "failed", "missing Main-Preview configuration");
        await sql`UPDATE kabiro.change SET staging_promotions = (
          SELECT COALESCE(jsonb_agg(
            CASE WHEN el->>'id' = ${promotion}
              THEN el || jsonb_build_object('state', 'failed', 'activeKey', NULL::text, 'lastError', 'Replacement Staging failed before readiness', 'completedAt', now())
              ELSE el END ORDER BY idx
          ), '[]'::jsonb) FROM jsonb_array_elements(staging_promotions) WITH ORDINALITY AS t(el, idx)
        ) WHERE id=${owned.changeID}`;
        const readPromotion = async (id: string) =>
          (
            await sql`SELECT el FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE el->>'id'=${id}`
          )[0]?.["el"];
        const original = fixtureValue(await readPromotion(promotion), "original failed Promotion");
        const starts: string[] = [],
          stops: string[] = [],
          pauses: string[] = [];
        const controller = f.controller(
          {
            startVerification: forbid("Retry must not repeat Verification"),
            startStagingReplacement: async (id, userID) => {
              const [intent] = await sql`
                SELECT el->>'commitSha' AS commit_sha, el->>'previousRuntimeAttemptId' AS previous_runtime_attempt_id,
                  el->>'createdBy' AS created_by, el->>'supersedesId' AS supersedes_id, el->>'retryCommandId' AS retry_command_id
                FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE el->>'id'=${id}`;
              expect(intent).toMatchObject({
                commit_sha: f.sha,
                previous_runtime_attempt_id: previous,
                created_by: owned.userID,
                supersedes_id: promotion,
                retry_command_id: id,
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
          { prompt: forbid("Retry must not repeat Coding or Review") },
        );
        expect(typeof controller.retryPromotion).toBe("function");
        const doRetry = (cmd = command, target = promotion) =>
          controller.retryPromotion(owned.changeID, owned.userID, cmd, target);
        for (const state of ["starting", "ready", "pausing", "stopping", "failed"]) {
          await setAttempt(sql, failed, state);
          await expect(doRetry()).rejects.toThrow("cleanup are confirmed");
        }
        await f.native.stop(failed);
        const setPreview = (id: string) =>
          sql`UPDATE kabiro.project SET staging_preview=COALESCE(staging_preview, '{}'::jsonb) || jsonb_build_object('state', 'attached', 'runtimeAttemptId', ${id}::text), updated_at=now() WHERE id=${owned.projectID}`;
        await setPreview(failed);
        await expect(doRetry()).rejects.toThrow("Main Preview changed");
        await setPreview(previous);
        f.setBase(main);
        await expect(doRetry()).rejects.toThrow("default branch");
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
        expect([await readPromotion(command), await readPromotion(promotion), starts]).toEqual([
          undefined,
          original,
          [],
        ]);
        await Promise.all([doRetry(), doRetry()]);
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
        expect([await readPromotion(promotion), await f.previewAttempt(), stops, pauses]).toEqual([
          original,
          previous,
          [],
          [],
        ]);
        await doRetry();
        expect(starts).toEqual([command]);
        await expect(doRetry(uid(), promotion)).rejects.toThrow("Promotion changed");
        await expect(doRetry(command, command)).rejects.toThrow("retry changed target");
        expect([
          ...(await sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE project_id=${owned.projectID} AND el->>'activeKey'=${`delivery.promotion:${owned.projectID}`}`),
        ]).toEqual([{ id: command }]);
        await expect(doRetry(uid(), command)).rejects.toThrow("cleanup are confirmed");
        await setAttempt(sql, replacement, "ready");
        await controller.reconcile(owned.changeID);
        expect((await controller.get(owned.changeID))?.["promotionState"]).toBe("succeeded");
        expect([await f.previewAttempt(), stops, pauses]).toEqual([
          replacement,
          [previous],
          [owned.attemptID],
        ]);
        expect(stops).not.toContain(failed);
        expect(await readPromotion(promotion)).toEqual(original);
        expect([
          ...(await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${failed}`),
        ]).toMatchObject([{ state: "stopped", failure: "missing Main-Preview configuration" }]);
      }),
    60_000,
  );
});
