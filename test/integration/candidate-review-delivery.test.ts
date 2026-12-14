import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { DatabaseTransaction } from "#db/client";
import type { VerificationDiagnosis } from "#domain/agent-execution";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  type CandidateReviewResult,
  candidateReviewPermissions,
  candidateReviewResultInput,
} from "#domain/review";
import { runtimeBuildBrowserToken } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import { createBuildBrowserEndpoint } from "../../apps/kabiro/src/agents/agent/browser-endpoint";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createVerificationTools } from "../../apps/kabiro/src/agents/agent/verification-tools";
import {
  createDeliveryController,
  createDeliveryService,
} from "../../apps/kabiro/src/coding/delivery/controller";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import {
  candidateReviewFixture,
  createBuildBrowserFixture as createBuildBrowserController,
} from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  type SqlExecutor,
  type TestDb,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { observe } from "../fixtures/pinned-opencode";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { verificationReceipt } from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type ReviewCtl = ReturnType<typeof createCandidateReviewController>;
type ReviewTurn = { id: string; ownerToken: string };
type ForgeClient = ReturnType<typeof createForgejoClient>;
type DeliveryFixture = Awaited<ReturnType<typeof setupDelivery>>;
type NativeJobs = Awaited<ReturnType<typeof nativeJobsFixture>>;
type ReviewClientCtx = Omit<ReviewFixture, "turn"> & {
  f: ReviewFixture;
  source: ReturnType<typeof sourceFixture>;
  ctl: ReviewCtl;
  turn: ReviewTurn;
  rc: ReturnType<typeof reviewClient>;
};
type ReviewClientOpts = {
  ui?: boolean;
  canonical?: string;
  forge?: ForgeClient | ((f: ReviewFixture) => ForgeClient);
};

const sha = (ch: string) => ch.repeat(40);
const jsonText = (res: { content: Array<{ type: string; text?: string }> }) => {
  const part = res.content[0];
  if (part?.type !== "text" || typeof part.text !== "string") throw new Error("Missing text");
  return JSON.parse(part.text);
};

const deliveryPassed = candidateReviewResultInput.parse({
  verdict: "passed",
  summary: "Approved behavior independently inspected.",
  criteria: [
    {
      criterion: 1,
      status: "passed",
      evidence: "Observed the required behavior in the exact candidate.",
    },
  ],
  findings: [],
  ui: "not-applicable",
});

const reviewPassed = {
  verdict: "passed" as const,
  summary: "Correct addition.",
  criteria: [
    {
      criterion: 1,
      status: "passed" as const,
      evidence: "The immutable candidate adds both operands.",
    },
  ],
  findings: [],
  ui: "not-applicable" as const,
};

const checkFailedDiagnosis = (
  summary: string,
  job: Partial<VerificationDiagnosis["jobs"][number]> = {},
): VerificationDiagnosis => ({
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
      ...job,
    },
  ],
});

const markStoppedChange = (sql: SqlExecutor, changeId: string, stopId: string, pending = false) =>
  sql`UPDATE kabiro.change SET session_state='stopped', meta=meta || jsonb_build_object('sessionStopId', ${stopId}::text), session_stop_pending=${pending} WHERE id=${changeId}`;

async function seedChangePullRequest(f: ReviewFixture, title: string, runningVerification = false) {
  const sql = f.database.client;
  if (runningVerification)
    await sql`UPDATE kabiro.verification SET state='running',completed_at=NULL WHERE id=${f.verificationID}`;
  const now = new Date().toISOString();
  const pr = {
    id: uid(),
    state: "succeeded",
    repositoryOwner: "owned",
    repositoryName: "review",
    baseBranch: "main",
    commitSha: f.commit,
    firstHeadSha: f.commit,
    title,
    body: "",
    number: 1,
    url: "https://forge.invalid/owned/review/pulls/1",
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  await sql`UPDATE kabiro.change
    SET meta = meta || jsonb_build_object('pullRequest', ${JSON.stringify(pr)}::jsonb || jsonb_build_object('headBranch', branch_name, 'createdBy', created_by::text))
    WHERE id=${f.changeID}`;
}

async function seedNextCandidate(
  f: Pick<ReviewFixture, "database" | "changeID" | "userID" | "reviewID">,
  newer: string,
  withFocusReview = false,
) {
  const sql = f.database.client;
  await sql`UPDATE kabiro.change SET head_sha=${newer}, failure=NULL, meta=meta || jsonb_build_object('committedAt', now()::text) WHERE id=${f.changeID}`;
  const [verificationID, reviewID] = [uid(), uid()];
  await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,completed_at)
    VALUES(${verificationID},${f.changeID},${newer},1,2,${f.userID},'succeeded',now())`;
  if (withFocusReview)
    await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,focus_review_id)
      VALUES(${reviewID},${verificationID},${f.changeID},${newer},${sha("a")},${f.userID},${f.reviewID})`;
  return { verificationID, reviewID };
}

async function startPendingNativeVerification(
  sql: SqlExecutor,
  native: NativeJobs,
  f: ReviewFixture,
  jobHandle: string,
  runnerId?: number,
) {
  const meta = {
    ...(runnerId !== undefined ? { runnerId } : {}),
    runnerUuid: uid(),
    runnerToken: "owned-unused",
    runnerJobHandle: jobHandle,
  };
  await sql`UPDATE kabiro.verification SET state='pending',completed_at=NULL,summary=NULL,meta=meta||${JSON.stringify(meta)}::jsonb WHERE id=${f.verificationID}`;
  const attemptID = await native.startVerification(f.verificationID, f.userID);
  expect(native.projectReads).toEqual([
    {
      repository: "https://owned-build.kabiro.invalid/owned/review.git",
      revision: f.commit,
      actorTemplatePath: nativeProjectTemplate.path,
    },
  ]);
  return attemptID;
}

async function setupDelivery() {
  const f = await candidateReviewFixture();
  const sql = f.database.client;
  await seedChangePullRequest(f, "Owned review");
  let [head, base, merges] = [f.commit, sha("a"), 0];
  const [reviews, corrections]: [string[], string[]] = [[], []];
  const forge = {
    getPullRequest: async () => ({ number: 1, headSha: head, merged: false }),
    getDefaultBranch: async () => ({ headSha: base }),
    listFiles: async (_repo: unknown, ref: string) =>
      ["src/invoice.ts", "test/invoice.test.ts"].map((path) => ({
        path,
        sha: ref === sha("a") ? sha("b") : sha("c"),
        size: 10,
      })),
    listActionRuns: async () => [],
    getFile: async () => "export const owned = true;\n",
    mergeFastForward: async () => {
      merges++;
      base = head;
      return { headSha: head };
    },
  } as unknown as ForgeClient;
  const controller = createDeliveryController(
    f.database,
    {
      startVerification: async () => {
        throw new Error("Exact completed CI needs no new compute");
      },
      startStagingReplacement: async () => null,
      pause: async (id) => {
        expect(id).toBe(f.attemptID);
        return null;
      },
      stop: async () => null,
    },
    {
      review: async (changeID, reviewID, userID) => {
        const accepted = await createReviewAdmission(f.database)(changeID, reviewID, userID);
        if (!accepted.replayed) reviews.push(accepted.turn.id);
      },
      prompt: async (changeID, text, userID, commandID) => {
        const accepted = await createChangeAdmission(f.database, buildModelID).admit(
          changeID,
          userID,
          { kind: "change-repair", commandId: commandID, text },
        );
        if (!accepted.replayed) corrections.push(text);
      },
    },
    async () => {},
    { client: forge, owner: "owned" },
  );
  const complete = async (result: CandidateReviewResult | null) => {
    const turn = await f.activeReview();
    await f.turns.settle(
      turn.id,
      turn.ownerToken,
      "completed",
      result?.summary ?? "Incomplete",
      async (tx) => {
        await tx`UPDATE kabiro.candidate_review SET state=${result?.verdict ?? "incomplete"},result=${result === null ? null : JSON.stringify(result)}::jsonb,completed_at=now() WHERE id=${f.reviewID}`;
        await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
      },
    );
  };
  const origin = "https://owned-candidate-delivery.test";
  const endpoint = await compiledKabiroEndpoint({
    origin,
    session: async (req) => ({ user: { id: req.headers.get("x-owned-actor") ?? f.userID } }),
    maintenance: async () => false,
    requireFresh: async () => {},
    services: {
      delivery: createDeliveryService({ access: createAccessController(f.database), controller }),
    } as unknown as KabiroServices,
  });
  const native = async (name: string, args: unknown[], userID = f.userID) => {
    const result = await decodeResponse<ServerResult<unknown>>(
      await endpoint(await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": userID })),
    );
    if (!result) throw new Error("Owned Delivery command returned no result");
    return serverCall(Promise.resolve(result));
  };
  return {
    ...f,
    sql,
    controller,
    native,
    reviews,
    corrections,
    complete,
    merges: () => merges,
    setHead: (v: string) => {
      head = v;
    },
    setBase: (v: string) => {
      base = v;
    },
  };
}

const withSetup = <T>(fn: (f: DeliveryFixture) => Promise<T>) =>
  withOwnedResource(setupDelivery, fn);
const withReview = <T>(fn: (f: ReviewFixture) => Promise<T>, canonical?: string) =>
  withOwnedResource(() => candidateReviewFixture(canonical), fn);
const approvalRows = (f: DeliveryFixture) =>
  f.sql`SELECT delivery_approval->>'id' AS id FROM kabiro.change WHERE id=${f.changeID} AND delivery_approval IS NOT NULL`;
const changeRow = async <T extends object>(
  sql: SqlExecutor,
  id: string,
  cols = "session_state AS state",
) => (await sql.unsafe<T[]>(`SELECT ${cols} FROM kabiro.change WHERE id=$1`, [id]))[0];

const withNativeHost = <T>(
  fn: (f: ReviewFixture, database: TestDb, startNative: () => Promise<NativeJobs>) => Promise<T>,
) =>
  withTestDb(
    async (database) => {
      let owned: ReviewFixture | undefined;
      let native: NativeJobs | undefined;
      try {
        owned = await candidateReviewFixture(undefined, database);
        return await fn(owned, database, async () => {
          native = await nativeJobsFixture(database, owned?.projectID ?? "");
          return native;
        });
      } finally {
        try {
          await native?.close();
        } finally {
          owned?.restoreEnvironment();
        }
      }
    },
    { endTimeout: 0 },
  );

function sourceFixture(ui = false) {
  const path = ui ? "src/app.tsx" : "src/sum.ts";
  const refs: string[] = [];
  const forge = {
    listFiles: async (_repo: unknown, ref: string) => {
      refs.push(ref);
      return [{ path, sha: ref.charAt(0).repeat(40), size: 100 }];
    },
    getFile: async (_repo: unknown, file: string, ref: string) => {
      expect(file).toBe(path);
      refs.push(ref);
      return ref === sha("a")
        ? "export const sum = (a, b) => a - b;\n"
        : "export const sum = (a, b) => a + b;\n";
    },
  } as unknown as ForgeClient;
  return { path, refs, forge };
}

function reviewClient(ctl: ReviewCtl, turn: ReviewTurn) {
  const call = (name: string, args: unknown, id: string | number) =>
    ctl.call(turn.id, turn.ownerToken, { name, arguments: args }, id);
  const obs = (
    name: Parameters<ReviewCtl["observeBrowser"]>[2]["name"],
    id: string | number,
    structuredContent: Parameters<ReviewCtl["observeBrowser"]>[4]["structuredContent"],
    content: Parameters<ReviewCtl["observeBrowser"]>[4]["content"] = [
      { type: "text", text: "Observed the App." },
    ],
  ) =>
    ctl.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name, arguments: {} } as Parameters<ReviewCtl["observeBrowser"]>[2],
      id,
      {
        structuredContent,
        content,
      },
    );
  return {
    call,
    obs,
    screenshot: (
      id: string | number,
      structuredContent: Parameters<ReviewCtl["observeBrowser"]>[4]["structuredContent"],
    ) =>
      obs("browser_screenshot", id, structuredContent, [
        { type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" },
      ]),
    scenario: (
      id: string,
      title: string,
      expected: string,
      callId: string | number,
      extra: Record<string, unknown> = {},
    ) =>
      call(
        "review_scenario",
        { id, title, category: "normal", criterion: 1, expected, ...extra },
        callId,
      ),
    scenarioResult: (
      id: string,
      status: "passed" | "failed" | "unverified",
      observed: string,
      callId: string | number,
    ) => call("review_scenario_result", { id, status, observed }, callId),
  };
}

const appContext = (
  f: Pick<ReviewFixture, "changeID" | "attemptID" | "commit">,
  turnId: string,
  extra: Record<string, unknown> = {},
) => ({
  sessionId: uid(),
  turnId,
  changeId: f.changeID,
  runtimeAttemptId: f.attemptID,
  generation: 1,
  app: "app",
  headCommit: f.commit,
  workingTreeModified: false,
  observedAt: new Date().toISOString(),
  ...extra,
});

async function observedCases(
  ctl: ReviewCtl,
  turn: ReviewTurn,
  path: string,
  context?: Parameters<ReviewCtl["observeBrowser"]>[4]["structuredContent"],
) {
  const { call, obs, scenario, scenarioResult } = reviewClient(ctl, turn);
  for (const [index, category] of (["normal", "boundary"] as const).entries()) {
    const id = `case-${index}`;
    await scenario(
      id,
      category === "normal" ? "Ordinary sum" : "Zero boundary",
      "Adds operands correctly",
      `start-${id}`,
      {
        category,
        observationKind: context ? "app" : "source",
      },
    );
    await call("review_read", { path }, `source-${id}`);
    if (context) await obs("browser_snapshot", `browser-${id}`, context);
    await scenarioResult(
      id,
      "passed",
      "Expected sum follows from the observed candidate",
      `end-${id}`,
    );
  }
}

const withReviewClient = <T>(
  fn: (ctx: ReviewClientCtx) => Promise<T>,
  opts: ReviewClientOpts = {},
) =>
  withReview(async (f) => {
    const source = sourceFixture(opts.ui);
    const forge = typeof opts.forge === "function" ? opts.forge(f) : (opts.forge ?? source.forge);
    const ctl = createCandidateReviewController(f.database, forge);
    const turn = await f.activeReview();
    return fn({ ...f, f, source, ctl, turn, rc: reviewClient(ctl, turn) });
  }, opts.canonical);

const makeRepairVerification = (
  f: ReviewFixture,
  opts: {
    status?: () => string;
    diagnose: () => Promise<VerificationDiagnosis>;
    onRepair: (text: string, replayed: boolean) => Promise<void> | void;
    extraForge?: Record<string, unknown>;
  },
) =>
  createDeliveryController(
    f.database,
    {
      startVerification: async () => null,
      startStagingReplacement: async () => null,
      pause: async () => {
        throw new Error("Verification handoff must not pause Coding compute");
      },
      stop: async () => null,
    },
    {
      prompt: async (changeID, text, userID, commandId) => {
        const admitted = await createChangeAdmission(f.database, buildModelID).admit(
          changeID,
          userID,
          { kind: "change-repair", commandId, text },
        );
        await opts.onRepair(text, admitted.replayed);
      },
    },
    async () => {},
    {
      owner: "owned",
      client: {
        getPullRequest: async () => ({ number: 1, headSha: f.commit, merged: false }),
        listActionRuns: async () => [
          {
            id: 1,
            workflowID: "kabiro-verification.yml",
            event: "pull_request",
            status: opts.status ? opts.status() : "failure",
            url: "https://forge.invalid/owned/review/actions/runs/1",
          },
        ],
        diagnoseVerification: opts.diagnose,
        ...opts.extraForge,
      } as unknown as ForgeClient,
    },
  );

describe("Candidate review delivery gating", () => {
  test.each([
    [
      "ordinary comments do not block Delivery, but open and implemented Threads do",
      async (f: DeliveryFixture) => {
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
          body: "Please check the empty state.",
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
        await expect(
          human.create(f.changeID, f.userID, {
            commandId: uid(),
            kind: "thread",
            body: "Too late to race the merge",
          }),
        ).rejects.toThrow("read-only");
      },
    ],
    [
      "Delivery rechecks Threads after waiting on the shared Change lock",
      async (f: DeliveryFixture) => {
        const [locked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        let writer: Promise<unknown> | undefined;
        try {
          await f.complete(deliveryPassed);
          writer = f.sql.begin(async (tx) => {
            await tx`SELECT id FROM kabiro.change WHERE id=${f.changeID} FOR UPDATE`;
            await tx`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha) VALUES(${uid()},${f.changeID},${f.userID},'thread',${f.commit})`;
            locked.resolve();
            await release.promise;
          });
          await locked.promise;
          const approving = f.controller.approve(f.changeID, f.userID).then(
            () => null,
            (cause: unknown) => cause,
          );
          await observe(
            async () =>
              (
                await f.sql<
                  { waiting: boolean }[]
                >`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND LOWER(query) LIKE '%for update of%' AND LOWER(query) LIKE '%change%' AND LOWER(query) LIKE '%ticket%') AS waiting`
              )[0]?.waiting,
            Boolean,
            "Delivery did not contend for the Change lock",
          );
          release.resolve();
          await writer;
          const failure = await approving;
          expect(failure).toBeInstanceOf(Error);
          expect((failure as Error).message).toContain("open review Threads");
          expect(await approvalRows(f)).toHaveLength(0);
        } finally {
          release.resolve();
          await writer?.catch(() => {});
        }
      },
    ],
    [
      "a settled Stop can resume submitted checks without repeating implementation or clearing a later Stop",
      async (f: DeliveryFixture) => {
        const stopID = uid();
        await markStoppedChange(f.sql, f.changeID, stopID);
        await f.controller.reconcile(f.changeID);
        expect(f.reviews).toHaveLength(0);
        expect(await f.native("getDelivery", [f.changeID])).toMatchObject({ checksStopId: stopID });
        const resumeArgs = [
          f.changeID,
          { commandId: uid(), verificationId: f.verificationID, stopId: stopID },
        ];
        await Promise.all([
          f.native("resumeVerification", resumeArgs),
          f.native("resumeVerification", resumeArgs),
        ]);
        await f.controller.reconcile(f.changeID);
        expect([f.reviews.length, f.requests(), f.corrections.length]).toEqual([1, 0, 0]);
        expect(
          (
            await f.sql<
              { state: string }[]
            >`SELECT state FROM kabiro.agent_turn WHERE id=${f.initial.id}`
          )[0]?.state,
        ).toBe("completed");
        const laterStopID = uid();
        await f.sql`UPDATE kabiro.agent_turn SET state='stopped',updated_at=now() WHERE id=${fixtureValue(f.reviews[0], "review turn")}`;
        await markStoppedChange(f.sql, f.changeID, laterStopID);
        await f.native("resumeVerification", resumeArgs);
        expect(
          await changeRow(
            f.sql,
            f.changeID,
            "session_state AS state,meta->>'sessionStopId' AS \"stopID\"",
          ),
        ).toMatchObject({ state: "stopped", stopID: laterStopID });
        await f.native("resumeVerification", [
          f.changeID,
          { commandId: uid(), verificationId: uid(), stopId: uid() },
        ]);
        expect(await changeRow(f.sql, f.changeID)).toMatchObject({ state: "committed" });
      },
    ],
    [
      "successful CI alone cannot deliver and admits just one independent review",
      async (f: DeliveryFixture) => {
        await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("not eligible");
        await f.controller.reconcile(f.changeID);
        await f.controller.reconcile(f.changeID);
        expect([f.reviews.length, f.corrections.length, (await approvalRows(f)).length]).toEqual([
          1, 0, 0,
        ]);
        expect((await f.controller.get(f.changeID))?.["reviewState"]).toBe("pending");
      },
    ],
    [
      "human approval records the exact completed review and newer source cannot reuse it",
      async (f: DeliveryFixture) => {
        await f.complete(deliveryPassed);
        expect((await approvalRows(f))[0]).toBeUndefined();
        await f.native("approveDelivery", [f.changeID]);
        const [approval] = await f.sql<{ review: string; sha: string }[]>`
          SELECT delivery_approval->>'candidateReviewId' AS review,delivery_approval->>'commitSha' AS sha FROM kabiro.change WHERE id=${f.changeID} AND delivery_approval IS NOT NULL`;
        expect(approval).toEqual({ review: f.reviewID, sha: f.commit });
        await observe(
          async () =>
            (
              await changeRow<{ state: string }>(
                f.sql,
                f.changeID,
                "meta->'merge'->>'state' AS state",
              )
            )?.state,
          (state) => state === "succeeded",
        );
      },
    ],
    [
      "a changed candidate needs new Verification and review, not the previous pass",
      async (f: DeliveryFixture) => {
        await f.complete(deliveryPassed);
        const newer = sha("e");
        f.setHead(newer);
        await seedNextCandidate(f, newer);
        await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("not eligible");
        const replay = await createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID);
        expect([replay.replayed, replay.turn.state]).toEqual([true, "completed"]);
        await f.controller.reconcile(f.changeID);
        expect(f.reviews).toHaveLength(1);
        const [fresh] = await f.sql<{ id: string; focus: string; prompt: string }[]>`
          SELECT review.id,review.focus_review_id AS focus,turn.meta->>'codingPromptText' AS prompt
          FROM kabiro.candidate_review review JOIN kabiro.agent_turn turn ON turn.id=review.turn_id
          WHERE review.change_id=${f.changeID} AND review.commit_sha=${newer} AND turn.coding_prompt_id IS NOT NULL`;
        expect(fresh?.focus).toBe(f.reviewID);
        expect(fresh?.prompt).toContain("Focused correction review");
        expect(fresh?.prompt).toContain(f.commit);
        if (!fresh) throw new Error("Missing fresh correction review");
        const turn = await f.activeReview(fresh.id);
        const source = createCandidateReviewController(f.database, {
          listFiles: async () => [{ path: "src/invoice.ts", sha: sha("c"), size: 100 }],
          getFile: async (_repo: unknown, _path: string, ref: string) =>
            ref === f.commit ? "export const fixed = false;" : "export const fixed = true;",
        } as unknown as ForgeClient);
        const diff = await reviewClient(source, turn).call(
          "review_diff",
          { path: "src/invoice.ts", comparison: "previous" },
          "correction-diff",
        );
        expect(JSON.stringify(diff)).toContain("-export const fixed = false;");
        expect(JSON.stringify(diff)).toContain("+export const fixed = true;");
        expect(
          await f.sql`SELECT id FROM kabiro.candidate_review WHERE change_id=${f.changeID}`,
        ).toHaveLength(2);
      },
    ],
    [
      "explicit incomplete-review retry gets a fresh identity and does not rewrite or replay the first attempt",
      async (f: DeliveryFixture) => {
        await f.complete(null);
        const old = await f.review();
        await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        const commandID = uid();
        const args = [f.changeID, { commandId: commandID, reviewId: f.reviewID }];
        await Promise.all([
          f.native("retryCandidateReview", args),
          f.native("retryCandidateReview", args),
        ]);
        for (const bad of [
          { commandId: commandID, reviewId: uid() },
          { commandId: uid(), reviewId: f.reviewID },
        ])
          await expect(f.native("retryCandidateReview", [f.changeID, bad])).rejects.toMatchObject({
            status: 409,
          });
        expect(f.reviews).toHaveLength(1);
        const sessions = await f.sql<{ session: string }[]>`
          SELECT turn.coding_session_id AS session FROM kabiro.agent_turn turn
          JOIN kabiro.candidate_review review ON review.turn_id=turn.id
          WHERE review.change_id=${f.changeID} AND turn.coding_prompt_id IS NOT NULL`;
        expect(new Set(sessions.map((i) => i.session)).size).toBe(2);
        expect(await f.review()).toEqual(old);
        expect(await f.native("getDelivery", [f.changeID])).toMatchObject({
          reviewState: "pending",
        });
        await expect(f.native("approveDelivery", [f.changeID])).rejects.toMatchObject({
          status: 403,
        });
      },
    ],
  ] as const)("%s", (_label, run) => withSetup(run));

  test.each(["unconfirmed-stop", "unfinished-source", "contributor", "cancelling"])(
    "resuming checks refuses %s instead of bypassing its authority",
    (condition) =>
      withSetup(async (f) => {
        const stopID = uid();
        await markStoppedChange(f.sql, f.changeID, stopID, condition === "unconfirmed-stop");
        if (condition === "unfinished-source")
          await f.sql`UPDATE kabiro.change SET session_active_turn_id=NULL WHERE id=${f.changeID}`;
        if (condition === "contributor")
          await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        if (condition === "cancelling")
          await f.sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
        if (condition !== "contributor")
          expect((await f.controller.get(f.changeID))?.["checksStopId"]).toBeNull();
        await expect(
          f.controller.resumeChecks(f.changeID, f.userID, uid(), f.verificationID, stopID),
        ).rejects.toMatchObject({
          code: condition === "contributor" ? "forbidden" : "conflict",
        });
        expect((await changeRow<{ state: string }>(f.sql, f.changeID))?.state).toBe("stopped");
        expect([f.reviews.length, f.requests()]).toEqual([0, 0]);
      }),
  );

  test.each([
    "missing-candidate",
    "pending-review",
    "failed-verification",
    "changed-head",
    "changed-base",
    "changed-requirement",
  ])(
    "normal Delivery approval returns a conflict for %s without recording approval or merging",
    (condition) =>
      withSetup(async (f) => {
        if (!["missing-candidate", "pending-review"].includes(condition))
          await f.complete(deliveryPassed);
        if (condition === "missing-candidate")
          await f.sql`UPDATE kabiro.change SET head_sha=NULL WHERE id=${f.changeID}`;
        if (condition === "failed-verification")
          await f.sql`UPDATE kabiro.verification SET state='failed' WHERE id=${f.verificationID}`;
        if (condition === "changed-head") f.setHead(sha("e"));
        if (condition === "changed-base") f.setBase(sha("b"));
        if (condition === "changed-requirement") {
          const content = JSON.stringify({
            summary: "A new requirement",
            acceptanceCriteria: ["A different accepted behavior"],
            nonGoals: [],
          });
          await f.sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
            VALUES(${uid()},${f.ticketID},'requirement',2,${content},${createHash("sha256").update(content).digest("hex")},${f.userID})`;
        }
        await expect(f.native("approveDelivery", [f.changeID])).rejects.toMatchObject({
          status: 409,
          ...(condition === "changed-requirement"
            ? {}
            : {
                message:
                  condition === "missing-candidate"
                    ? "Change has no delivered commit candidate"
                    : "Current commit is not eligible for delivery",
              }),
        });
        expect(await approvalRows(f)).toHaveLength(0);
        expect(
          await f.sql`SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${f.changeID} AND meta->'merge' IS NOT NULL`,
        ).toHaveLength(0);
        expect([f.merges(), f.reviews.length, f.corrections.length]).toEqual([0, 0, 0]);
      }),
  );

  test.each([
    [
      "only reproducible blocking findings feed one targeted correction",
      {
        summary: "Numeric addition is wrong.",
        evidence: "2+3 returned -1.",
        findings: [
          {
            severity: "blocking" as const,
            title: "Addition subtracts",
            path: "sum.ts",
            line: 1,
            explanation: "Expected 5, observed -1.",
            reproduction: "Call sum(2,3).",
          },
          {
            severity: "advisory" as const,
            title: "Rename everything",
            explanation: "A personal preference.",
            reproduction: "Not a defect.",
          },
        ],
        check: (packet: string) => {
          expect(packet).toContain("Call sum(2,3)");
          expect(packet).toContain("sum.ts:1");
          expect(packet).not.toContain("Rename everything");
        },
      },
    ],
    [
      "automatic correction retains every compact finding beyond the chat limit",
      {
        summary: "Several within-scope defects.",
        evidence: "Observed the listed defects.",
        findings: Array.from({ length: 5 }, (_, index) => ({
          severity: "blocking" as const,
          title: `Reproducible defect ${index + 1}`,
          explanation: "Observed behavior does not satisfy the approved criterion. ".repeat(30),
          reproduction: `Reproduce defect ${index + 1} using the approved action.`,
        })),
        check: (packet: string) => {
          expect(packet.length).toBeGreaterThan(8_000);
          expect(packet).toContain("Reproduce defect 5 using the approved action.");
          expect(packet).toEndWith(
            "Kabiro will submit the corrected candidate for new exact Verification and independent review.",
          );
        },
      },
    ],
  ])("review findings: %s", (_label, spec) =>
    withSetup(async (f) => {
      await f.complete(
        candidateReviewResultInput.parse({
          ...deliveryPassed,
          verdict: "changes-requested",
          summary: spec.summary,
          criteria: [{ criterion: 1, status: "failed", evidence: spec.evidence }],
          findings: spec.findings,
        }),
      );
      await f.controller.reconcile(f.changeID);
      await f.controller.reconcile(f.changeID);
      expect([f.reviews.length, f.corrections.length]).toEqual([0, 1]);
      spec.check(fixtureValue(f.corrections[0], "f.corrections[0]"));
      expect((await f.review())?.state).toBe("changes-requested");
    }),
  );

  test.each(
    (["starting", "failed"] as const).flatMap((changeState) =>
      (["stopped", "failed", "starting", "ready"] as const).map(
        (runtimeState) => [changeState, runtimeState] as const,
      ),
    ),
  )(
    "review retry after bootstrap interruption only replaces settled compute: %s / %s",
    (changeState, runtimeState) =>
      withSetup(async (f) => {
        if (changeState === "failed") {
          const interrupted = await f.activeReview();
          await f.turns.settle(
            interrupted.id,
            interrupted.ownerToken,
            "failed",
            "Workspace bootstrap failed before review dispatch",
          );
        } else await f.complete(null);
        const originalReview = await f.review(f.reviewID);
        await f.sql`UPDATE kabiro.change SET state=${changeState},session_state=${changeState === "failed" ? "failed" : "stopped"},session_stop_pending=false WHERE id=${f.changeID}`;
        await f.sql`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${f.attemptID}`;
        const commandID = uid();
        if (["stopped", "failed"].includes(runtimeState)) {
          await f.controller.retryReview(f.changeID, f.userID, commandID, f.reviewID);
          expect(f.reviews).toHaveLength(1);
          const fresh = await f.turns.get(fixtureValue(f.reviews[0], "f.reviews[0]"));
          expect(fresh?.command.kind).toBe("change-review");
          expect(fresh?.authority).toMatchObject({
            mode: "build",
            review: { commitSha: f.commit },
          });
          expect((await changeRow<{ state: string }>(f.sql, f.changeID, "state"))?.state).toBe(
            "starting",
          );
        } else {
          await expect(
            f.controller.retryReview(f.changeID, f.userID, commandID, f.reviewID),
          ).rejects.toMatchObject({ code: "conflict" });
          expect(f.reviews).toHaveLength(0);
        }
        expect(await f.review(f.reviewID)).toEqual(originalReview);
        expect([f.requests(), f.corrections]).toEqual([0, []]);
        await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow();
      }),
  );
});

describe("Candidate review admission, source tools and App QA", () => {
  test.each([
    [
      "direct review admission also waits for exact Verification cleanup and runner revocation",
      async (f: ReviewFixture, database: TestDb, startNative: () => Promise<NativeJobs>) => {
        const sql = database.client;
        const native = await startNative();
        const admit = createReviewAdmission(f.database);
        const attemptID = await startPendingNativeVerification(
          sql,
          native,
          f,
          "owned-review-job",
          27,
        );
        const [provision] =
          await sql`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE isolated_kind='verification' AND id=${attemptID}`;
        expect(provision?.["intent"]).toMatchObject({
          repository: "https://owned-build.kabiro.invalid/owned/review.git",
          revision: f.commit,
          actorTemplatePath: nativeProjectTemplate.path,
          projectTemplate: nativeProjectTemplate,
        });
        await sql`UPDATE kabiro.verification SET state='succeeded',completed_at=now(),summary='Owned exact CI' WHERE id=${f.verificationID}`;
        for (const state of ["ready", "stopping", "stopped"] as const) {
          await sql`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attemptID}`;
          await expect(admit(f.changeID, f.reviewID, f.userID)).rejects.toMatchObject({
            code: "conflict",
          });
          expect(await f.turns.getByCommand(f.reviewID)).toBeNull();
        }
        await sql`UPDATE kabiro.verification SET meta=meta||jsonb_build_object('runnerId',NULL::bigint) WHERE id=${f.verificationID}`;
        for (const state of ["stopping", "stopped"] as const) {
          await sql`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attemptID}`;
          await expect(admit(f.changeID, f.reviewID, f.userID)).rejects.toMatchObject({
            code: "conflict",
          });
        }
        expect(await f.turns.getByCommand(f.reviewID)).toBeNull();
        await native.stop(attemptID);
        expect(
          (
            await sql`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${attemptID}`
          )[0],
        ).toEqual({ confirmed: true });
        const accepted = await admit(f.changeID, f.reviewID, f.userID);
        expect(accepted.replayed).toBe(false);
        expect((await admit(f.changeID, f.reviewID, f.userID)).turn.id).toBe(accepted.turn.id);
        const claimed = await f.turns.claimPending(accepted.turn.id);
        if (!claimed?.ownerToken) throw new Error("Missing owned pending review");
        await sql`UPDATE kabiro.verification SET meta=meta||jsonb_build_object('runnerId',27) WHERE id=${f.verificationID}`;
        expect(await f.turns.beginDispatch(claimed.id, claimed.ownerToken)).toBeNull();
        await sql`UPDATE kabiro.verification SET meta=meta||jsonb_build_object('runnerId',NULL::bigint) WHERE id=${f.verificationID}`;
        await sql`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${attemptID}`;
        expect(await f.turns.beginDispatch(claimed.id, claimed.ownerToken)).toBeNull();
        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
        expect((await f.turns.beginDispatch(claimed.id, claimed.ownerToken))?.id).toBe(claimed.id);
        expect(f.requests()).toBe(0);
      },
    ],
    [
      "a queued review rechecks original Actor deletion immediately before dispatch",
      async (f: ReviewFixture, database: TestDb, startNative: () => Promise<NativeJobs>) => {
        const sql = database.client;
        const accepted = await createReviewAdmission(database)(f.changeID, f.reviewID, f.userID);
        const claimed = await f.turns.claimPending(accepted.turn.id);
        if (!claimed?.ownerToken) throw new Error("Missing owned pending review");
        const native = await startNative();
        const attemptID = await startPendingNativeVerification(
          sql,
          native,
          f,
          "owned-queued-review-job",
        );
        await sql`UPDATE kabiro.verification SET state='succeeded',completed_at=now() WHERE id=${f.verificationID}`;
        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
        expect([await f.turns.beginDispatch(claimed.id, claimed.ownerToken), f.requests()]).toEqual(
          [null, 0],
        );
        await native.stop(attemptID);
        expect((await f.turns.beginDispatch(claimed.id, claimed.ownerToken))?.id).toEqual(
          claimed.id,
        );
        expect(f.requests()).toBe(0);
      },
    ],
  ] as const)("%s", (_label, run) => withNativeHost(run));

  test.each([true, false])(
    "an ended browser retains current review source/report authority without App authority, cleanup confirmed=%s",
    (cleanupConfirmed) =>
      withReviewClient(
        async ({ source, ctl: review, turn, rc, ...f }) => {
          const secret = "owned-review-browser-failure";
          const browser = createBuildBrowserController(f.database, f.hub, secret);
          let [closeUnavailable, browserCalls] = [!cleanupConfirmed, 0];
          try {
            f.hub.parentOperation = async (_attempt, payload, beforeSend) => {
              await beforeSend?.(() => {});
              if (payload.action === "browser-call") {
                browserCalls++;
                throw new RuntimeParentOperationError(
                  "browser-call",
                  "browser App proxy did not become ready within five seconds",
                );
              }
              if (closeUnavailable) throw new Error("Owned cleanup response unavailable");
              return {};
            };
            const grant = await browser.prepare(turn.id, turn.ownerToken);
            const admitted = await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
            if (!admitted) throw new Error("Missing owned review grant");
            await rc.scenario(
              "app-unavailable",
              "Actual candidate App",
              "Inspect the candidate App",
              "case-before-browser",
              { observationKind: "app" },
            );
            await expect(
              browser.call(
                admitted.session,
                turn.ownerToken,
                { name: "browser_open", arguments: { app: "app" } },
                "failed-open",
              ),
            ).rejects.toThrow("Browser inspection was not confirmed");
            expect(await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`)).toBeNull();
            const endpoint = createBuildBrowserEndpoint(browser, review);
            const rpc = (name: string, args: unknown, id: string) =>
              endpoint(
                new Request("https://kabiro.invalid/internal/build-browser/owned", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${runtimeBuildBrowserToken(secret, f.attemptID, 1)}`,
                  },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    method: "tools/call",
                    params: { name, arguments: args },
                  }),
                }),
                { attemptID: f.attemptID, turnID: turn.id },
              );
            for (const [name, args, id, isError] of [
              ["review_read", { path: source.path }, "source-after-browser", false],
              [
                "review_scenario_result",
                {
                  id: "app-unavailable",
                  status: "unverified",
                  observed: "The App proxy did not start.",
                },
                "unverified-case",
                false,
              ],
              ["review_report", { ...reviewPassed, ui: "checked" }, "cannot-pass", true],
            ] as const) {
              const res = await rpc(name, args, id);
              expect(res.status).toBe(200);
              expect(Boolean((await res.json()).result.isError)).toBe(isError);
            }
            expect((await f.review())?.result).toBeNull();
            const incomplete = await rpc(
              "review_report",
              {
                ...reviewPassed,
                verdict: "incomplete",
                summary: "Source was inspected; the candidate App could not be inspected.",
                criteria: [
                  { criterion: 1, status: "unverified", evidence: "App proxy startup failed." },
                ],
                ui: "unverified",
              },
              "retain-incomplete",
            );
            expect(incomplete.status).toBe(200);
            expect((await incomplete.json()).result.isError).not.toBe(true);
            expect((await f.review())?.result).toMatchObject({
              verdict: "incomplete",
              ui: "unverified",
            });
            expect((await rpc("browser_snapshot", {}, "no-app-authority")).status).toBe(403);
            expect(browserCalls).toBe(1);
            await f.turns.settle(
              turn.id,
              turn.ownerToken,
              "completed",
              "Owned incomplete review retained",
            );
            expect((await rpc("review_read", { path: source.path }, "settled-turn")).status).toBe(
              403,
            );
          } finally {
            closeUnavailable = false;
            const [current] = await f.database.client<
              { turn_id: string | null }[]
            >`SELECT turn_id FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
            if (current?.turn_id) await browser.closeTurn(current.turn_id);
          }
        },
        { ui: true },
      ),
  );

  test("independent review freezes the exact candidate and the original Coding configuration", () =>
    withReview(async (f) => {
      const sql = f.database.client;
      const aborting = {
        ...f.database,
        client: new Proxy(sql, {
          get(client, key, receiver) {
            if (key !== "begin") return Reflect.get(client, key, receiver);
            return (work: (tx: DatabaseTransaction) => Promise<unknown>) =>
              client.begin(async (tx) => {
                await work(tx);
                const [recorded] =
                  await tx`SELECT review.turn_id,turn.coding_session_id AS session_id,(turn.meta->>'codingBootstrap')::boolean AS bootstrap,
                  turn.coding_runtime_attempt_id AS runtime_attempt_id
                  FROM kabiro.candidate_review review JOIN kabiro.agent_turn turn ON turn.id=review.turn_id
                  WHERE review.id=${f.reviewID} AND turn.coding_prompt_id IS NOT NULL`;
                expect(recorded).toMatchObject({
                  session_id: `ses_kabiro_review_${f.reviewID.replaceAll("-", "")}`,
                  bootstrap: true,
                  runtime_attempt_id: null,
                });
                throw new Error("Owned review admission rollback");
              });
          },
        }),
      };
      await expect(
        createReviewAdmission(aborting)(f.changeID, f.reviewID, f.userID),
      ).rejects.toThrow("Owned review admission rollback");
      expect(await f.turns.getByCommand(f.reviewID)).toBe(null);
      expect((await f.review())?.turnID).toBe(null);
      expect(f.requests()).toBe(0);
      const admission = createReviewAdmission(f.database);
      const [a, b] = [
        await admission(f.changeID, f.reviewID, f.userID),
        await admission(f.changeID, f.reviewID, f.userID),
      ];
      expect(a.turn.id).toBe(b.turn.id);
      expect(a.turn.authority).toMatchObject({
        mode: "build",
        modelId: buildModelID,
        codingReasoning: "medium",
        review: {
          commitSha: f.commit,
          baseSha: sha("a"),
          verificationId: f.verificationID,
          reviewId: f.reviewID,
        },
      });
      const [intent] = await sql<{ session: string; text: string }[]>`
        SELECT coding_session_id AS session,meta->>'codingPromptText' AS text FROM kabiro.agent_turn WHERE id=${a.turn.id} AND coding_prompt_id IS NOT NULL`;
      expect(intent?.session).not.toBe(f.sessionID);
      expect(intent?.text).toContain("independent candidate reviewer");
      expect(intent?.text).toContain(
        `Successful protected Forgejo Verification ${f.verificationID}`,
      );
      await expect(
        createChangeAdmission(f.database, buildModelID).admit(f.changeID, f.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "Do not race the reviewer.",
        }),
      ).rejects.toThrow();
    }));

  test.each([
    [
      "review source comes only from immutable Git refs and a report needs observed evidence",
      {} as ReviewClientOpts,
      async ({ source, rc: { call }, ...f }: ReviewClientCtx) => {
        await expect(call("review_report", reviewPassed, 1)).rejects.toThrow("source evidence");
        expect(JSON.stringify(await call("review_diff", { path: source.path }, 2))).toContain(
          "+export const sum = (a, b) => a + b",
        );
        expect(source.refs.every((ref) => [f.commit, sha("a")].includes(ref))).toBe(true);
        await expect(
          call(
            "review_report",
            { ...reviewPassed, criteria: [{ ...reviewPassed.criteria[0], criterion: 2 }] },
            3,
          ),
        ).rejects.toThrow("every approved");
        await call("review_report", reviewPassed, 4);
        expect((await f.review())?.state).toBe("running");
        await call("review_report", reviewPassed, 4);
        await expect(
          call("review_report", { ...reviewPassed, summary: "Changed report" }, 5),
        ).rejects.toThrow("immutable");
        await expect(call("review_diff", { path: source.path }, 6)).rejects.toThrow(
          "already recorded",
        );
        await f.controller().stop(f.changeID);
        await expect(call("review_report", reviewPassed, 7)).rejects.toThrow();
        expect((await f.review())?.state).not.toBe("passed");
      },
    ],
    [
      "frontend review rejects missing, dirty and different-commit screenshots",
      { ui: true } as ReviewClientOpts,
      async ({ source, ctl, turn, rc: { call, screenshot }, ...f }: ReviewClientCtx) => {
        await call("review_diff", { path: source.path }, 1);
        await expect(call("review_report", reviewPassed, 2)).rejects.toThrow("actual App review");
        const checked = { ...reviewPassed, ui: "checked" };
        await expect(call("review_report", checked, 3)).rejects.toThrow("screenshot");
        const ctx = appContext(f, turn.id);
        for (const changed of [{ headCommit: sha("b") }, { workingTreeModified: true }])
          await expect(screenshot(4, { ...ctx, ...changed })).rejects.toThrow(
            "clean reviewed commit",
          );
        await screenshot(5, ctx);
        await observedCases(ctl, turn, source.path, ctx);
        await call("review_report", checked, 6);
        expect((await f.review())?.result).toMatchObject({ verdict: "passed", ui: "checked" });
        expect(JSON.stringify((await f.review())?.evidence)).toContain("screenshotSHA256");
        expect(JSON.stringify((await f.review())?.evidence)).not.toContain("aGVsbG8=");
      },
    ],
    [
      "frontend review passes with observed source and screenshot without scenario lockstep",
      { ui: true } as ReviewClientOpts,
      async ({ source, turn, rc: { call, screenshot }, ...f }: ReviewClientCtx) => {
        await call("review_diff", { path: source.path }, "diff-before-case");
        await screenshot("global-screenshot", appContext(f, turn.id));
        await call("review_report", { ...reviewPassed, ui: "checked" }, "passes-without-lockstep");
        expect((await f.review())?.result).toMatchObject({ verdict: "passed", ui: "checked" });
      },
    ],
    [
      "App scenarios retain compact recording positions independently of observation wall time",
      { ui: true } as ReviewClientOpts,
      async ({ turn, rc: { obs, scenario, scenarioResult }, ...f }: ReviewClientCtx) => {
        const browser = createBuildBrowserController(f.database, f.hub, "owned-compact-positions");
        const grant = await browser.prepare(turn.id, turn.ownerToken);
        const cases = [
          { id: "first-app", observedAt: "2020-01-01T00:00:00.000Z", positions: [0, 250] },
          { id: "second-app", observedAt: "2026-01-01T00:00:00.000Z", positions: [750, 1000] },
        ];
        for (const item of cases) {
          await scenario(item.id, item.id, "The App retains the draft", `start-${item.id}`, {
            observationKind: "app",
          });
          for (const recordingTimeMs of item.positions)
            await obs(
              "browser_snapshot",
              `${item.id}-${recordingTimeMs}`,
              appContext(f, turn.id, {
                sessionId: grant.sessionID,
                observedAt: item.observedAt,
                recordingTimeMs,
              }),
              [{ type: "text", text: "The draft remains visible." }],
            );
          await scenarioResult(item.id, "passed", "The draft remains visible.", `end-${item.id}`);
        }
        expect((await f.review())?.evidence).toMatchObject(
          cases.flatMap((item) =>
            item.positions.map((recordingTimeMs) => ({
              scenarioId: item.id,
              context: { sessionId: grant.sessionID, observedAt: item.observedAt, recordingTimeMs },
            })),
          ),
        );
        const scenarios = await f.database.client<
          { id: string; position: number; session: string }[]
        >`
          SELECT scenario->>'id' AS id,(scenario->>'mediaStartedMs')::float8 AS position,scenario->>'mediaSessionId' AS session
          FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario
          WHERE id=${f.reviewID} ORDER BY scenario->>'startedAt',scenario->>'id'`;
        expect([...scenarios]).toEqual([
          { id: "first-app", position: 0, session: grant.sessionID },
          { id: "second-app", position: 750, session: grant.sessionID },
        ]);
      },
    ],
    [
      "a frontend review can cover protected checks with an observed source-only case",
      {
        ui: true,
        canonical: canonicalRequirementContent({
          summary: "Review the App and its protected checks",
          acceptanceCriteria: ["The App behaves correctly", "The protected repository checks pass"],
          nonGoals: [],
        }),
      } as ReviewClientOpts,
      async ({
        source,
        ctl,
        turn,
        rc: { call, obs, screenshot, scenario, scenarioResult },
        ...f
      }: ReviewClientCtx) => {
        const ctx = appContext(f, turn.id);
        await screenshot("candidate-screenshot", ctx);
        await observedCases(ctl, turn, source.path, ctx);
        await scenario(
          "protected-checks",
          "Protected source checks",
          "The exact verified candidate has relevant protected checks",
          "checks-start",
          { observationKind: "source", criterion: 2 },
        );
        await expect(
          scenario(
            "protected-checks",
            "Protected source checks",
            "Cannot replace an active case with a different observation kind",
            "checks-overwrite",
            { observationKind: "app", criterion: 2 },
          ),
        ).rejects.toThrow("Finish the current case");
        await call("review_read", { path: source.path }, "checks-read");
        await obs(
          "browser_snapshot",
          "incidental-source-case-app-view",
          { ...ctx, recordingTimeMs: 5000 },
          [{ type: "text", text: "The App remained visible during source inspection" }],
        );
        await scenarioResult(
          "protected-checks",
          "passed",
          "Inspected the immutable source; Kabiro already confirmed this exact candidate's CI",
          "checks-result",
        );
        await expect(
          scenarioResult(
            "protected-checks",
            "failed",
            "Completed case cannot be mutated",
            "checks-mutate",
          ),
        ).rejects.toThrow("Case is not currently active");
        const [sourceCase] = await f.database.client<
          { kind: string; position: string | null; session: string | null }[]
        >`
          SELECT scenario->>'observationKind' AS kind,scenario->>'mediaStartedMs' AS position,scenario->>'mediaSessionId' AS session
          FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario WHERE id=${f.reviewID} AND scenario->>'id'='protected-checks'`;
        expect(sourceCase).toEqual({ kind: "source", position: null, session: null });
        await call(
          "review_report",
          {
            ...reviewPassed,
            ui: "checked",
            criteria: [
              reviewPassed.criteria[0],
              {
                criterion: 2,
                status: "passed",
                evidence: "Exact successful CI and inspected source",
              },
            ],
          },
          "mixed-report",
        );
        expect((await f.review())?.result).toMatchObject({ verdict: "passed" });
        await expect(
          scenario(
            "after-report",
            "Late case",
            "Cannot add scenarios after review report is recorded",
            "after-report",
            { observationKind: "source", criterion: 2 },
          ),
        ).rejects.toThrow("Review report is already recorded");
      },
    ],
    [
      "an App case cannot be closed as passing before its own App observation",
      { ui: true } as ReviewClientOpts,
      async ({
        source,
        turn,
        rc: { call, obs, scenario, scenarioResult },
        ...f
      }: ReviewClientCtx) => {
        await scenario(
          "app-case",
          "Actual App behavior",
          "The visible App behaves correctly",
          "app-start",
        );
        await call("review_read", { path: source.path }, "source-only");
        await expect(
          scenarioResult("app-case", "passed", "Only source was inspected", "premature-result"),
        ).rejects.toThrow("actual App observation");
        await obs("browser_http_observations", "response-metadata-only", appContext(f, turn.id), [
          { type: "text", text: '{"observations":[]}' },
        ]);
        await expect(
          scenarioResult(
            "app-case",
            "passed",
            "Only prior HTTP metadata was read",
            "metadata-cannot-replace-app-case",
          ),
        ).rejects.toThrow("actual App observation");
        const readCase = () =>
          f.database.client<{ active: boolean; status: string | null }[]>`
            SELECT (scenario->>'endedAt') IS NULL AS active,scenario->>'status' AS status
            FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario WHERE id=${f.reviewID} AND scenario->>'id'='app-case'`;
        expect((await readCase())[0]).toEqual({ active: true, status: null });
        await obs("browser_snapshot", "actual-app-observation", appContext(f, turn.id), [
          { type: "text", text: "The active case inspected the actual App" },
        ]);
        await scenarioResult(
          "app-case",
          "passed",
          "The App matched its expected state",
          "observed-result",
        );
        expect((await readCase())[0]).toEqual({ active: false, status: "passed" });
      },
    ],
  ] as const)("%s", (_label, opts, run) => withReviewClient(run, opts));

  test("literal source search is revision-bound, paginated, cached and never searches the checkout", () => {
    let reads = 0;
    return withReviewClient(
      async ({ rc: { call }, ...f }) => {
        const search = async (args: Record<string, unknown>, id: string) =>
          jsonText(
            await call("review_search", { query: "guard", pathPrefix: "src/", ...args }, id),
          );
        const first = await search({}, "first");
        expect([first.commit, first.nextOffset]).toEqual([f.commit, 0]);
        expect(first.matches.length).toBeGreaterThan(0);
        expect(first.nextLine).toBeGreaterThan(1);
        expect((await search({}, "again")).matches).toEqual(first.matches);
        expect(reads).toBe(1);
        expect(
          (await search({ query: "[literal]", pathPrefix: "files" }, "literal")).matches,
        ).toEqual([{ path: "files", line: 1, text: "guard [literal]" }]);
        const next = await search({ offset: first.nextOffset, startLine: first.nextLine }, "next");
        expect(next.matches[0].line).toBeGreaterThan(first.matches.at(-1).line);
        await expect(search({ revision: "previous" }, "absent")).rejects.toThrow("no previous");
        await f.controller().stop(f.changeID);
        await expect(search({}, "stale-cache")).rejects.toThrow();
      },
      {
        forge: (f) =>
          ({
            listFiles: async () => [
              { path: "files", sha: sha("f"), size: 20 },
              { path: "src/guard.ts", sha: sha("c"), size: 1_000_000 },
              { path: "src/other.ts", sha: sha("b"), size: 100 },
              { path: "src/image.bin", sha: sha("e"), size: 10 },
            ],
            getFile: async (_repo: unknown, path: string, ref: string) => {
              reads++;
              expect([f.commit, sha("a")]).toContain(ref);
              if (path === "src/image.bin") return "\0image";
              return path === "src/guard.ts"
                ? Array.from({ length: 100 }, (_, i) => `guard ${i} ${"x".repeat(900)}`).join("\n")
                : "guard [literal]\n";
            },
          }) as unknown as ForgeClient,
      },
    );
  });

  test.each([false, true])(
    "a focused correction repeats App QA only when the correction changes frontend source: %s",
    (changesApp) => {
      const newer = sha("e");
      return withReviewClient(
        async ({ ctl: reviewer, turn: old, rc: oldRc, ...f }) => {
          const ctx = appContext(f, old.id);
          await oldRc.screenshot("old-screenshot", ctx);
          await observedCases(reviewer, old, "src/app.tsx", ctx);
          await oldRc.call("review_report", { ...reviewPassed, ui: "checked" }, "old-report");
          await f.turns.settle(
            old.id,
            old.ownerToken,
            "completed",
            "Original App inspected",
            async (sql) => {
              await sql`UPDATE kabiro.candidate_review SET state='passed',completed_at=now() WHERE id=${f.reviewID}`;
              await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
            },
          );
          const { reviewID } = await seedNextCandidate(f, newer, true);
          const turn = await f.activeReview(reviewID);
          await observedCases(reviewer, turn, "test/app.test.ts");
          const report = reviewClient(reviewer, turn).call(
            "review_report",
            reviewPassed,
            "current-report",
          );
          if (changesApp) await expect(report).rejects.toThrow("actual App review");
          else {
            await report;
            expect((await f.review(reviewID))?.result).toMatchObject({
              verdict: "passed",
              ui: "not-applicable",
            });
          }
          expect((await f.review())?.result).toMatchObject({ verdict: "passed", ui: "checked" });
        },
        {
          forge: {
            listFiles: async (_repo: unknown, ref: string) => [
              {
                path: "src/app.tsx",
                sha:
                  ref === sha("a") ? sha("a") : ref === newer && changesApp ? sha("f") : sha("b"),
                size: 100,
              },
              { path: "test/app.test.ts", sha: ref === newer ? sha("c") : sha("d"), size: 100 },
            ],
            getFile: async () => "export const checked = true;\n",
          } as unknown as ForgeClient,
        },
      );
    },
  );

  test.each(["base", sha("c")])(
    "a source case needs its own candidate read or diff, not merely a historical read: %s",
    (revision) =>
      withReviewClient(async ({ source, rc: { call, scenario, scenarioResult } }) => {
        await scenario(
          "source-case",
          "Current source check",
          "The candidate uses correct addition",
          "source-start",
          { observationKind: "source" },
        );
        await call("review_read", { path: source.path, revision }, "base-read");
        await expect(
          scenarioResult("source-case", "passed", "Inspected addition", "too-early"),
        ).rejects.toThrow("immutable candidate source");
        await call("review_diff", { path: source.path }, "candidate-diff");
        await scenarioResult("source-case", "passed", "Inspected addition", "source-observed");
      }),
  );

  test("full commit source comparisons stay in the exact authorized repository and retain provenance", () => {
    const [path, historical] = ["src/sum.ts", sha("c")];
    const repositoryReads: unknown[] = [];
    return withReviewClient(
      async ({ turn, rc: { call }, ...f }) => {
        expect(
          jsonText(await call("review_read", { path, revision: historical }, "historical-read")),
        ).toMatchObject({ commit: historical, revision: historical });
        const patch = jsonText(
          await call("review_diff", { path, comparison: historical }, "historical-diff"),
        ).text;
        for (const expected of [
          historical,
          f.commit,
          "-export const sum = (a, b) => a - b;",
          "+export const sum = (a, b) => a + b;",
        ])
          expect(patch).toContain(expected);
        expect(repositoryReads.length).toBeGreaterThan(3);
        expect(
          repositoryReads.every((r) => JSON.stringify(r) === JSON.stringify(repositoryReads[0])),
        ).toBe(true);
        const [review] = await f.database.client<
          { evidence: Array<Record<string, unknown>> }[]
        >`SELECT evidence FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
        expect(review?.evidence).toContainEqual(
          expect.objectContaining({
            revision: historical,
            sourceCommit: historical,
            commit: f.commit,
          }),
        );
        await f.turns.settle(turn.id, turn.ownerToken, "completed", "Owned read scope settled");
        await expect(
          call("review_read", { path, revision: historical }, "stale-read"),
        ).rejects.toMatchObject({ code: "conflict" });
      },
      {
        forge: {
          listFiles: async (repository: unknown, ref: string) => {
            repositoryReads.push(repository);
            return [{ path, sha: ref, size: 100 }];
          },
          getFile: async (repository: unknown, _path: string, ref: string) => {
            repositoryReads.push(repository);
            return ref === historical
              ? "export const sum = (a, b) => a - b;\n"
              : "export const sum = (a, b) => a + b;\n";
          },
        } as unknown as ForgeClient,
      },
    );
  });

  test("large immutable inventories keep valid bounded pages and an advancing cursor", () => {
    const files = Array.from({ length: 50 }, (_, index) => ({
      path: `src/${index}-${"component".repeat(70)}.tsx`,
      sha: sha("b"),
      size: 100,
    }));
    return withReviewClient(
      async ({ rc: { call } }) => {
        const result = await call("review_files", {}, 1);
        const part = result.content[0];
        if (part?.type !== "text") throw new Error("Missing bounded source page");
        expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(32_000);
        const page = JSON.parse(part.text);
        expect(page.files.length).toBeGreaterThan(0);
        expect(page.files.length).toBeLessThan(50);
        expect(page.nextOffset).toBe(page.files.length);
      },
      {
        forge: (f) =>
          ({
            listFiles: async (_r: unknown, ref: string) => (ref === f.commit ? files : []),
          }) as unknown as ForgeClient,
      },
    );
  });

  test.each([false, true])(
    "native finish with accepted report=%s never commits review code and retains implementation identity",
    (hasReport) =>
      withReview(async (f) => {
        const request = f.hub.request.bind(f.hub);
        let native: { id: string; permissions: unknown } | undefined;
        f.hub.request = async (attempt, channel, input, path) => {
          const pathname = new URL(input.url).pathname;
          if (pathname === "/api/skill") {
            const id = "kabiro-faca0002-0000-4000-8000-000000000002";
            return Response.json({
              data: [
                { id, name: id, path: `/opt/kabiro/admitted-skills/${id}/SKILL.md`, content: "" },
              ],
            });
          }
          if (pathname === "/api/session" && input.method === "POST")
            native = await input.clone().json();
          return request(attempt, channel, input, path);
        };
        await f.controller().review(f.changeID, f.reviewID, f.userID);
        const dispatched = await observe(
          () => f.turn(f.reviewID),
          (turn) => f.requests() > 0 || ["failed", "uncertain"].includes(turn?.state ?? ""),
          "Review did not reach its prompt boundary or settle",
        );
        expect(f.requests(), JSON.stringify(dispatched)).toBe(1);
        if (!native) throw new Error("Missing independent review Session");
        expect(native.permissions).toEqual(candidateReviewPermissions);
        expect(native.id).not.toBe(f.sessionID);
        const retained = await createOpenCodeClient((input, path) =>
          f.hub.request(f.attemptID, "agent", input, path),
        ).session.get({ sessionID: native.id });
        expect(retained.permissions).toEqual([
          ...candidateReviewPermissions,
          { action: "question", resource: "*", effect: "deny" },
        ]);
        f.release();
        f.acceptResponse();
        await observe(
          () => f.review(),
          (review) => review?.state === "running",
        );
        if (hasReport) {
          const source = sourceFixture();
          const review = createCandidateReviewController(f.database, source.forge);
          const [turn] = await f.database.client<
            { id: string; token: string }[]
          >`SELECT id,owner_token AS token FROM kabiro.agent_turn WHERE command_id=${f.reviewID}`;
          if (!turn) throw new Error("Missing running review");
          const reviewTurn = { id: turn.id, ownerToken: turn.token };
          const rc = reviewClient(review, reviewTurn);
          await rc.call("review_read", { path: source.path }, 1);
          await observedCases(review, reviewTurn, source.path);
          await rc.call("review_report", reviewPassed, 2);
        }
        f.finish("Independent review finished.");
        await observe(
          () => f.review(),
          (review) => review?.state === (hasReport ? "passed" : "incomplete"),
        );
        expect(
          await changeRow(
            f.database.client,
            f.changeID,
            "session_state AS state,opencode_session_id AS current,meta->>'sessionImplementationSessionId' AS implementation",
          ),
        ).toMatchObject({ state: "committed", current: native.id, implementation: f.sessionID });
        expect(f.commitCalls).toEqual([]);
        const correction = await createChangeAdmission(f.database, buildModelID).admit(
          f.changeID,
          f.userID,
          {
            kind: "change-prompt",
            commandId: uid(),
            text: "Correct the retained implementation.",
          },
        );
        const [intent] = await f.database.client<{ session: string }[]>`
          SELECT coding_session_id AS session FROM kabiro.agent_turn WHERE id=${correction.turn.id} AND coding_prompt_id IS NOT NULL`;
        expect(intent?.session).toBe(f.sessionID);
      }),
  );
});

describe("Verification evidence and repair diagnostics", () => {
  test.each([
    [
      "competing reconcilers use one saved diagnosis and one admitted correction",
      async (f: ReviewFixture) => {
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const packets: string[] = [];
        let secondRun: Promise<void> | undefined;
        const first = checkFailedDiagnosis("First observed validation failure", {
          attempt: 1,
          name: "Checks",
          output: "Expected 200",
        });
        const later = {
          ...first,
          summary: "Later native attempt must not change the admitted packet",
        };
        const make = (diagnose: () => Promise<VerificationDiagnosis>) =>
          makeRepairVerification(f, { diagnose, onRepair: (text) => void packets.push(text) });
        try {
          await seedChangePullRequest(f, "Owned diagnostics", true);
          secondRun = make(async () => {
            entered.resolve();
            await release.promise;
            return later;
          }).reconcile(f.changeID);
          await entered.promise;
          await make(async () => first).reconcile(f.changeID);
          release.resolve();
          await secondRun;
          expect(packets).toHaveLength(2);
          expect(packets[1]).toBe(packets[0]);
          expect(packets[0]).toContain(first.summary);
          expect(packets[0]).not.toContain(later.summary);
          expect(
            await f.database
              .client`SELECT id FROM kabiro.agent_turn WHERE command_id=${f.verificationID}`,
          ).toHaveLength(1);
        } finally {
          release.resolve();
          await secondRun;
        }
      },
    ],
    [
      "independent review cannot acquire implementation Verification tools",
      async (f: ReviewFixture) => {
        let reads = 0;
        const turn = await f.activeReview();
        const tools = createVerificationTools(f.database, {
          readVerificationLog: async () => {
            reads++;
            return { output: "must not be read", nextOffset: null };
          },
        } as unknown as ForgeClient);
        expect(await tools.tools(turn.id)).toEqual([]);
        await expect(
          tools.call(turn.id, turn.ownerToken, {
            name: "verification_read",
            arguments: { verificationId: f.verificationID, jobId: 1, attempt: 1, step: 1 },
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
        expect(reads).toBe(0);
      },
    ],
  ] as const)("%s", (_label, run) => withReview(run));

  test.each(["check-failed", "execution-failed", "cancelled", "skipped", "unavailable"] as const)(
    "saved Verification diagnosis %s controls admission and survives lost repair acknowledgement",
    (kind) =>
      withReview(async (f) => {
        const corrections: string[] = [];
        let [reads, lost] = [0, true];
        let observedStatus: string = ["cancelled", "skipped"].includes(kind) ? kind : "failure";
        const diagnosis: VerificationDiagnosis =
          kind === "check-failed"
            ? checkFailedDiagnosis(`Owned ${kind} observation`)
            : { kind, summary: `Owned ${kind} observation`, jobs: [] };
        const controller = makeRepairVerification(f, {
          status: () => observedStatus,
          extraForge: {
            observeVerification: async () => verificationReceipt(f.commit),
            listFiles: async () => [{ path: "src/app.ts", sha: f.commit }],
          },
          diagnose: async () => {
            reads++;
            return diagnosis;
          },
          onRepair: (text, replayed) => {
            if (!replayed) corrections.push(text);
            if (lost) {
              lost = false;
              throw new Error("Owned lost repair acknowledgement");
            }
          },
        });
        await seedChangePullRequest(f, "Owned diagnostics", true);
        await controller.reconcile(f.changeID);
        const readDiagnosis = async () =>
          (
            await f.database.client<
              { diagnosis: VerificationDiagnosis }[]
            >`SELECT NULLIF(meta->'diagnosis', 'null'::jsonb) AS diagnosis FROM kabiro.verification WHERE id=${f.verificationID}`
          )[0]?.diagnosis;
        expect(await readDiagnosis()).toEqual(diagnosis);
        expect(corrections).toHaveLength(kind === "check-failed" ? 1 : 0);
        if (kind === "check-failed") {
          for (const s of [
            "Expected 200, received 500",
            f.commit,
            "kabiro_browser_verification_read",
          ])
            expect(corrections[0]).toContain(s);
          diagnosis.summary = "Later mutable observation must not replace the request";
        }
        await controller.reconcile(f.changeID);
        expect(reads).toBe(1);
        expect(corrections.length).toEqual(kind === "check-failed" ? 1 : 0);
        expect((await controller.get(f.changeID))?.["verificationFailureKind"]).toEqual(kind);
        if (kind === "execution-failed") {
          observedStatus = "success";
          await controller.reconcile(f.changeID);
          expect(await controller.get(f.changeID)).toMatchObject({
            verificationState: "succeeded",
            verificationFailureKind: null,
          });
          expect(corrections).toEqual([]);
          const history = await readDiagnosis();
          expect(history?.kind).toBe("execution-failed");
          expect(history).toHaveProperty("receipt.commit", f.commit);
          expect(history).toHaveProperty("receipt.jobs.0.attempt", 1);
          await controller.reconcile(f.changeID);
          expect(reads).toBe(1);
        }
      }),
  );

  test("Verification output is bound to the correction, exact failed job/attempt and current authority", () =>
    withOwnedResource(fixture, async (f) => {
      const verificationID = uid();
      const diagnosis = checkFailedDiagnosis("Validation test failed.", { name: "Project checks" });
      let reads = 0;
      let duringRead: (() => Promise<void>) | undefined;
      const forge = {
        async readVerificationLog() {
          reads++;
          await duringRead?.();
          return { output: "Expected 200, received 500", nextOffset: null };
        },
      } as unknown as ForgeClient;
      await f.database
        .client`UPDATE kabiro.project SET repository_url='https://forge.invalid/owned/app.git' WHERE id=${f.projectID}`;
      await f.database
        .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,completed_at,meta)
        VALUES(${verificationID},${f.changeID},${sha("a")},1,7,${f.userID},'failed',now(),${JSON.stringify({ diagnosis })}::jsonb)`;
      const admitted = await createChangeAdmission(f.database, buildModelID).admit(
        f.changeID,
        f.userID,
        {
          kind: "change-repair",
          commandId: verificationID,
          text: "Fix the observed validation test.",
        },
      );
      const turn = await createAgentTurnStore(f.database).claimPending(admitted.turn.id);
      if (!turn?.ownerToken) throw new Error("Missing owned correction lease");
      const tools = createVerificationTools(f.database, forge);
      expect((await tools.tools(turn.id)).map((i) => i.name)).toEqual(["verification_read"]);
      const call = {
        name: "verification_read",
        arguments: { verificationId: verificationID, jobId: 8, attempt: 2, step: 1, offset: 0 },
      };
      expect(JSON.stringify(await tools.call(turn.id, turn.ownerToken, call))).toContain(
        "Expected 200",
      );
      for (const changed of [{ verificationId: uid() }, { jobId: 9 }, { attempt: 1 }, { step: 0 }])
        await expect(
          tools.call(turn.id, turn.ownerToken, {
            ...call,
            arguments: { ...call.arguments, ...changed },
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      expect(reads).toBe(1);
      duringRead = async () => {
        await f.database
          .client`UPDATE kabiro.agent_turn SET state='stopped',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn.id}`;
      };
      await expect(tools.call(turn.id, turn.ownerToken, call)).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(reads).toBe(2);
      await expect(tools.call(turn.id, turn.ownerToken, call)).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(reads).toBe(2);
    }));
});
