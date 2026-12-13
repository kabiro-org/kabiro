import { afterAll, expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import {
  createChangeIntegration,
  createDeliveryCoordination,
} from "../../apps/kabiro/src/coding/delivery/integration";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { candidateReviewFixture as sharedCandidateReviewFixture } from "../fixtures/candidate-review";
import { eventually } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import {
  ownedPostgresServer,
  ownedTestDatabase,
  type PostgresIdentity,
} from "../fixtures/postgres-server";
import { fixtureValue } from "../fixtures/value";

type Fixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type DeliveryRuntime = Parameters<typeof createDeliveryController>[1];

const uid = () => crypto.randomUUID();
const baseSHA = "a".repeat(40);
const main = "e".repeat(40);
const integrated = "f".repeat(40);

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
  const ownedServer = await postgresServer;
  const identity: PostgresIdentity | undefined = supplied
    ? JSON.parse(supplied)
    : ownedServer?.identity;
  if (!identity) throw Error("Owned Delivery PostgreSQL identity is missing");
  const target = await ownedTestDatabase(identity, uid());
  const previous = process.env["DATABASE_URL"];
  let database: ReturnType<typeof createDatabase>;
  try {
    process.env["DATABASE_URL"] = target.url;
    database = createDatabase();
  } finally {
    if (previous === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previous;
  }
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

async function withFixture<T>(fn: (f: Fixture) => Promise<T>) {
  const f = await candidateReviewFixture();
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

const run = (name: string, fn: (f: Fixture) => Promise<void>) =>
  test(name, () => withFixture(fn), 60_000);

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

function makeController(
  f: Fixture,
  opts: {
    forge: unknown;
    runtime?: Partial<DeliveryRuntime> | undefined;
    agent?: Parameters<typeof createDeliveryController>[2] | undefined;
    integration?: Parameters<typeof createDeliveryController>[5] | undefined;
  },
) {
  return createDeliveryController(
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
    async () => {},
    { client: opts.forge as ForgeClient, owner: "owned" },
    opts.integration,
  );
}

function delivery(
  f: Fixture,
  queued = false,
  beforeMerge?: () => Promise<void>,
  runtime?: DeliveryRuntime,
) {
  let merges = 0;
  let baseReads = 0;
  const forge = {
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
  };
  const controller = makeController(f, {
    forge,
    runtime,
    integration: queued
      ? {
          reconcile: async () => {
            throw new Error("Unchanged main needs no integration");
          },
        }
      : undefined,
  });
  return { controller, merges: () => merges };
}

async function retainedPR(f: Fixture) {
  await f.database.client`UPDATE kabiro.change
    SET meta = meta || jsonb_build_object(
      'pullRequest',
      jsonb_build_object(
        'id', ${uid()}::text,
        'state', 'succeeded',
        'repositoryOwner', 'owned',
        'repositoryName', 'review',
        'baseBranch', 'main',
        'headBranch', branch_name,
        'commitSha', ${f.commit}::text,
        'firstHeadSha', ${f.commit}::text,
        'title', 'Owned candidate',
        'body', '',
        'number', 1,
        'url', 'https://forge.invalid/owned/review/pulls/1',
        'error', NULL::text,
        'createdBy', created_by::text,
        'createdAt', now()::text,
        'updatedAt', now()::text,
        'completedAt', now()::text
      )
    )
    WHERE id=${f.changeID}`;
}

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
    async dispose() {
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role=replica`;
        await tx`UPDATE kabiro.project SET delivery_queue_change_id=NULL WHERE delivery_queue_change_id IN (SELECT id FROM kabiro.change WHERE ticket_id=${ticketID})`;
        await tx`DELETE FROM kabiro.change WHERE ticket_id=${ticketID}`;
        await tx`UPDATE kabiro.ticket SET approved_requirement_revision_id=NULL,approved_technical_design_revision_id=NULL,requirement_approved_by=NULL,requirement_approved_at=NULL WHERE id=${ticketID}`;
        await tx`DELETE FROM kabiro.ticket_revision WHERE ticket_id=${ticketID}`;
        await tx`DELETE FROM kabiro.ticket_dependency WHERE ticket_id=${ticketID} OR prerequisite_id=${ticketID}`;
        await tx`DELETE FROM kabiro.ticket WHERE id=${ticketID} AND project_id=${f.projectID}`;
      });
    },
  };
}

async function seedApprovalAndMerge(
  sql: Fixture["database"]["client"],
  f: Fixture,
  state: "pending" | "succeeded",
  _keyPrefix: string,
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
      meta = meta || jsonb_build_object(
        'merge',
        jsonb_build_object(
          'id', ${uid()}::text,
          'state', ${state}::text,
          'approvalId', ${approvalID}::text,
          'commitSha', ${f.commit}::text,
          'baseSha', ${baseSHA}::text,
          'pullRequestNumber', 1,
          'mergeSha', CASE WHEN ${state}='succeeded' THEN ${f.commit}::text ELSE NULL::text END,
          'error', NULL::text,
          'createdBy', ${f.userID}::text,
          'createdAt', now()::text,
          'updatedAt', now()::text,
          'completedAt', CASE WHEN ${state}='succeeded' THEN now()::text ELSE NULL::text END
        )
      )
    WHERE id=${f.changeID}`;
}

async function observedDelivery(f: Fixture, promotion: "succeeded" | "failed" = "succeeded") {
  const sql = f.database.client;
  await passingReview(f);
  await seedApprovalAndMerge(sql, f, "succeeded", "owned-merge");
  const now = new Date().toISOString();
  await sql`UPDATE kabiro.change
    SET state=${promotion === "succeeded" ? "delivered" : "delivering"},
      staging_promotions = staging_promotions || ${JSON.stringify([
        {
          id: uid(),
          ordinal: 1,
          commitSha: f.commit,
          previousRuntimeAttemptId: null,
          replacementRuntimeAttemptId: null,
          supersedesId: null,
          retryCommandId: null,
          state: promotion,
          lastError: null,
          activeKey: null,
          idempotencyKey: `delivery.promotion:${f.changeID}:1`,
          createdBy: f.userID,
          requestedAt: now,
          updatedAt: now,
          completedAt: now,
        },
      ])}::jsonb
    WHERE id=${f.changeID}`;
  if (promotion === "succeeded")
    await sql`UPDATE kabiro.ticket SET state='done' WHERE id=${f.ticketID}`;
}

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
          runtime: {
            pause: async () => {
              throw new Error("A lost Delivery slot must not pause Coding compute");
            },
          },
          integration: {
            reconcile: async () => {
              throw new Error("Unchanged main needs no integration");
            },
          },
        });
        if (other) {
          await expect(controller.approve(f.changeID, f.userID)).rejects.toThrow(
            "This candidate no longer owns the Project Delivery slot.",
          );
          expect(
            await sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${f.changeID}`,
          ).toHaveLength(0);
          expect(
            (
              await sql<
                { changeID: string }[]
              >`SELECT delivery_queue_change_id AS "changeID" FROM kabiro.project WHERE id=${f.projectID}`
            )[0]?.changeID,
          ).toBe(other.changeID);
        } else {
          await controller.approve(f.changeID, f.userID);
          expect(
            await sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${f.changeID}
              AND el->>'candidateReviewId'=${f.reviewID} AND el->>'verificationId'=${f.verificationID} AND el->>'commitSha'=${f.commit}`,
          ).toHaveLength(1);
          expect(
            await sql`SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${f.changeID} AND meta->'merge' IS NOT NULL`,
          ).toHaveLength(1);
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
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE datname=current_database() AND pid<>pg_backend_pid()
              AND wait_event_type='Lock' AND query LIKE '%"kabiro"."project"%' AND query LIKE '%delivery_queue_change_id%') AS waiting`,
        (rows) => rows[0]?.waiting === true,
        "The original release did not reach the locked Delivery slot",
      );
      await seedApprovalAndMerge(tx as unknown as typeof sql, f, "pending", "owned-release-race");
    });
    await release;
    expect(
      (
        await sql<
          { changeID: string | null }[]
        >`SELECT delivery_queue_change_id AS "changeID" FROM kabiro.project WHERE id=${f.projectID}`
      )[0]?.changeID,
    ).toBe(f.changeID);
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
      let integrations = 0;
      let reviews = 0;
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
          startVerification: async () => {
            throw new Error("Owned checks wait for the forge run observation");
          },
          startStagingReplacement: async () => {
            throw new Error("Open human feedback cannot promote");
          },
          pause: async () => {
            throw new Error("Open human feedback cannot pause Coding compute");
          },
        },
        agent: {
          prompt: async () => {
            throw new Error("Checking submitted work cannot commission implementation");
          },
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
      expect(reviews).toBe(1);
      expect(integrations).toBe(0);
      expect((await controller.get(f.changeID))?.["openReviewThreads"]).toBe(1);
      expect(
        await sql`SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${f.changeID} AND meta->'merge' IS NOT NULL`,
      ).toHaveLength(0);
      expect(
        await sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${f.changeID}`,
      ).toHaveLength(0);
      expect(
        (
          await sql<
            { state: string }[]
          >`SELECT state FROM kabiro.review_feedback WHERE id=${feedbackID}`
        )[0]?.state,
      ).toBe(feedbackState);
      const independent = await additionalTicket(f, true);
      try {
        const queue = createDeliveryCoordination(f.database);
        expect(await queue.claim(f.projectID, independent.changeID)).toBe(true);
        await queue.release(independent.changeID);
      } finally {
        await independent.dispose();
      }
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
        await sql<{ base: string; head: string; integrationBase: string; error: string | null }[]>`
          SELECT base_sha AS base, head_sha AS head, integration_base_sha AS "integrationBase", failure AS error
          FROM kabiro.change WHERE id=${f.changeID}`
      )[0],
    ).toEqual({ base: baseSHA, head: integrated, integrationBase: main, error: null });
    await expect(
      createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID),
    ).rejects.toThrow("current verified candidate");
    const [verificationID, reviewID] = [uid(), uid()];
    await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,completed_at)
    VALUES(${verificationID},${f.changeID},${integrated},1,2,${f.userID},'succeeded',now())`;
    await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
    VALUES(${reviewID},${verificationID},${f.changeID},${integrated},${main},${f.userID})`;
    expect((await createReviewAdmission(f.database)(f.changeID, reviewID, f.userID)).replayed).toBe(
      false,
    );
  },
);

run(
  "Project Delivery is exclusive, blocked work can be bypassed, and failed Promotion fences later Delivery after recovery",
  async (f) => {
    const other = await additionalTicket(f, true);
    try {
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
      expect(await createDeliveryCoordination(f.database).claim(f.projectID, other.changeID)).toBe(
        false,
      );
    } finally {
      await other.dispose();
    }
  },
);

run(
  "dependent implementation rejects until prerequisite Delivery succeeds, then commissions on the delivered base",
  async (f) => {
    const sql = f.database.client;
    const dependent = await additionalTicket(f);
    try {
      await sql`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by)
      VALUES(${f.projectID},${dependent.ticketID},${f.ticketID},${f.userID})`;
      let base = baseSHA;
      let starts = 0;
      const forge = {
        getDefaultBranch: async () => ({ name: "main", headSha: base }),
        getBranch: async (_repo: unknown, name: string) => ({ name, headSha: base }),
        ensureBranch: async (_repo: unknown, name: string) => ({ name, headSha: base }),
      } as unknown as ForgeClient;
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
          { stop: async () => null },
          undefined,
          undefined,
          forge,
        );
      } finally {
        for (const [k, v] of Object.entries(previous)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      const startOpts = {
        commandID: uid(),
        revisionID: dependent.revisionID,
        admitBuild: async () => {
          starts++;
        },
      };
      await expect(changes.start(dependent.ticketID, f.userID, startOpts)).rejects.toMatchObject({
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
            await sql<{ state: string }[]>`
            SELECT state FROM kabiro.change
            WHERE ticket_id=${dependent.ticketID}`
          )[0]?.state === "active",
        (ready) => ready,
        "The commissioned dependent branch did not settle",
      );
      expect(starts).toBe(1);
    } finally {
      await dependent.dispose();
    }
  },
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
    {
      prompt: async (_change, text, _user, id) => {
        prompts.push({ id, text });
      },
    },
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
  async (f) => {
    const sql = f.database.client;
    const other = await additionalTicket(f, true);
    try {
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
      expect(
        (
          await sql<
            { id: string }[]
          >`SELECT delivery_queue_change_id AS id FROM kabiro.project WHERE id=${f.projectID}`
        )[0]?.id,
      ).toBe(other.changeID);
    } finally {
      await other.dispose();
    }
  },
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
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${previous}`;
      const paused: string[] = [];
      const d = delivery(f, true, undefined, {
        startVerification: async () => {
          throw Error("Completed exact checks must not commission another native job");
        },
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
      FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el
      WHERE id=${f.changeID}`;
      const replacement = fixtureValue(promotion, "promotion").replacement;
      expect(replacement).not.toBe(previous);
      await d.controller.reconcile(f.changeID);
      expect(
        (
          await sql<
            { id: string }[]
          >`SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id FROM kabiro.project WHERE id=${f.projectID}`
        )[0]?.id,
      ).toBe(previous);
      expect(await queue.claim(f.projectID, other.changeID)).toBe(false);
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacement}`;
      await d.controller.reconcile(f.changeID);
      expect(
        (
          await sql<{ state: string; revision: string }[]>`
        SELECT ticket.state,project.staging_preview->>'revision' AS revision
        FROM kabiro.ticket ticket JOIN kabiro.project project ON project.id=ticket.project_id
        WHERE ticket.id=${f.ticketID}`
        )[0],
      ).toEqual({ state: "done", revision: f.commit });
      expect(paused).toEqual([f.attemptID]);
      expect(await queue.claim(f.projectID, other.changeID)).toBe(true);
      expect(jobs.calls.filter((c) => c.method === "CreateActor")).toHaveLength(2);
      expect(jobs.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
      expect(
        (
          await sql`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${previous}`
        )[0],
      ).toEqual({ confirmed: true });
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
    await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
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
    await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
    expect(await integration.reconcile(f.changeID, main)).toBe(true);
    expect(actions).toEqual(["git-prepare-integration", "git-push"]);
  },
);

run(
  "a second Delivery reconcile skips while another Project Delivery command holds the project singleflight",
  async (f) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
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
        integration: {
          reconcile: async () => {
            throw new Error("Unchanged main needs no integration");
          },
        },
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
    withFixture(async (f) => {
      const other = await additionalTicket(f, true);
      try {
        await passingReview(f);
        await retainedPR(f);
        await seedApprovalAndMerge(f.database.client, f, "pending", `moved-base-${prState}`);
        await f.database.client`UPDATE kabiro.change SET state='delivering' WHERE id=${f.changeID}`;
        const promotionStarts: string[] = [];
        const controller = makeController(f, {
          forge: {
            getPullRequest: async () => ({
              number: 1,
              headSha: f.commit,
              merged: prState === "already-merged",
            }),
            getDefaultBranch: async () => ({ headSha: main }),
            mergeFastForward: async () => {
              throw new Error("A moved-base pending merge must not call mergeFastForward");
            },
          },
          runtime: {
            startStagingReplacement: async (promotionID) => {
              promotionStarts.push(promotionID);
              return null;
            },
            pause: async () => {
              throw new Error("Pending merge reconciliation must not pause Coding compute");
            },
          },
        });
        await controller.reconcile(f.changeID);
        const [row] = await f.database.client<
          {
            state: string;
            mergeSha: string | null;
            changeState: string;
          }[]
        >`
        SELECT meta->'merge'->>'state' AS state,
          meta->'merge'->>'mergeSha' AS "mergeSha",
          state AS "changeState"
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
          const promotions = await f.database.client`
            SELECT el->>'commitSha' AS commit_sha
            FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el
            WHERE id=${f.changeID}`;
          expect(promotions).toHaveLength(1);
          expect(promotions[0]?.["commit_sha"]).toBe(f.commit);
        }
      } finally {
        await other.dispose();
      }
    }),
  60_000,
);
