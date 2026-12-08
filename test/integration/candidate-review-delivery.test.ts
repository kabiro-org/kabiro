import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type CandidateReviewResult,
  candidateReviewResultInput,
} from "#domain/conversation/candidate-review";
import type { createForgejoClient } from "#forge/forge";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createDeliveryService } from "../../apps/kabiro/src/coding/delivery/service";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { observe } from "../fixtures/pinned-opencode";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

type DeliveryFixture = Awaited<ReturnType<typeof setup>>;

const uid = () => crypto.randomUUID();
const sha = (ch: string) => ch.repeat(40);

const passed = candidateReviewResultInput.parse({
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

async function setup(autofix = false) {
  const f = await candidateReviewFixture(undefined, undefined, autofix);
  const sql = f.database.client;
  await sql`INSERT INTO kabiro.operation(
    id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,result,created_by,completed_at)
    SELECT ${uid()},'delivery.pull_request','change',id::text,
      'delivery.pull_request:owned-'||id,NULL,'succeeded',
      jsonb_build_object(
        'changeId',id::text,'repositoryOwner','owned','repositoryName','review',
        'baseBranch','main','headBranch',branch_name,'commitSha',${f.commit}::text,
        'firstHeadSha',${f.commit}::text,'title','Owned review','body',''
      ),
      jsonb_build_object('number',1,'url','https://forge.invalid/owned/review/pulls/1'),
      created_by,now()
    FROM kabiro.change WHERE id=${f.changeID}`;
  let head = f.commit;
  let base = sha("a");
  let merges = 0;
  let changedFiles = ["src/invoice.ts", "test/invoice.test.ts"];
  let baseReads = 0;
  let beforeMergeRead: (() => Promise<void>) | undefined;
  const reviews: string[] = [];
  const corrections: string[] = [];
  const forge = {
    getPullRequest: async () => ({ number: 1, headSha: head, merged: false }),
    getDefaultBranch: async () => {
      if (++baseReads > 1) await beforeMergeRead?.();
      return { headSha: base };
    },
    listFiles: async (_repo: unknown, ref: string) =>
      changedFiles.map((path) => ({ path, sha: ref === sha("a") ? sha("b") : sha("c"), size: 10 })),
    listActionRuns: async () => [],
    getFile: async () => "export const owned = true;\n",
    mergeFastForward: async () => {
      merges++;
      base = head;
      return { headSha: head };
    },
  } as unknown as ReturnType<typeof createForgejoClient>;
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
  async function complete(result: CandidateReviewResult | null) {
    const turn = await f.activeReview();
    await f.turns.settle(
      turn.id,
      turn.ownerToken,
      "completed",
      result?.summary ?? "Incomplete",
      async (tx) => {
        await tx`UPDATE kabiro.candidate_review SET state=${result?.verdict ?? "incomplete"},
          result=${result === null ? null : JSON.stringify(result)}::jsonb,completed_at=now() WHERE id=${f.reviewID}`;
        await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
      },
    );
  }
  async function completeCheck(status: "confirmed" | "dismissed" | "unresolved" = "confirmed") {
    const [latest] = await sql<{ id: string; source: string }[]>`
      SELECT id,finding_source_id AS source FROM kabiro.candidate_review
      WHERE change_id=${f.changeID} ORDER BY ordinal DESC LIMIT 1`;
    if (!latest?.source) throw new Error("No focused finding check was admitted");
    const [source] = await sql<{ result: CandidateReviewResult }[]>`
      SELECT result FROM kabiro.candidate_review WHERE id=${latest.source}`;
    if (!source) throw new Error("Missing original claim batch");
    const turn = await f.activeReview(latest.id);
    const reviewer = createCandidateReviewController(f.database, forge);
    await reviewer.call(
      turn.id,
      turn.ownerToken,
      { name: "review_read", arguments: { path: changedFiles[0] } },
      "own-check",
    );
    await reviewer.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_finding_report",
        arguments: {
          summary: `Independent finding check: ${status}.`,
          checks: source.result.findings.flatMap((finding, index) =>
            finding.severity === "blocking"
              ? [
                  {
                    finding: index + 1,
                    status,
                    evidence: "Inspected the exact candidate and triggering conditions.",
                    evidenceIds: ["source:string:own-check"],
                  },
                ]
              : [],
          ),
        },
      },
      "checked",
    );
    await f.turns.settle(
      turn.id,
      turn.ownerToken,
      "completed",
      "Owned check settled",
      async (tx) => {
        await tx`UPDATE kabiro.candidate_review SET state=result->>'verdict',completed_at=now() WHERE id=${latest.id}`;
        await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
      },
    );
    return latest.id;
  }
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
  async function native(name: string, args: unknown[], userID = f.userID) {
    const result = await decodeResponse<ServerResult<unknown>>(
      await endpoint(await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": userID })),
    );
    if (!result) throw new Error("Owned Delivery command returned no result");
    return serverCall(Promise.resolve(result));
  }
  return {
    ...f,
    sql,
    controller,
    native,
    reviews,
    corrections,
    complete,
    completeCheck,
    merges: () => merges,
    base: () => base,
    setFiles: (files: string[]) => {
      changedFiles = files;
    },
    beforeMergeRead: (cb: () => Promise<void>) => {
      beforeMergeRead = cb;
    },
    setHead: (v: string) => {
      head = v;
    },
    setBase: (v: string) => {
      base = v;
    },
  };
}

async function withSetup<T>(fn: (f: DeliveryFixture) => Promise<T>, autofix = false) {
  const f = await setup(autofix);
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

const waitMergeState = (f: DeliveryFixture, state: string) =>
  observe(
    () => f.controller.get(f.changeID),
    (v) => v?.["mergeState"] === state,
  );

const approvalRows = (f: DeliveryFixture) =>
  f.sql`SELECT id FROM kabiro.delivery_approval WHERE change_id=${f.changeID}`;

test("Autofix records delegated Delivery provenance and merges only the exact independently reviewed application candidate", () =>
  withSetup(async (f) => {
    const monitoring = fixtureValue(f.monitoring, "Missing owned monitoring delegation");
    await expect(f.controller.approve(f.changeID, f.userID, monitoring.incidentID)).rejects.toThrow(
      "eligible",
    );
    await f.complete(passed);
    const review = await f.turns.getByCommand(f.reviewID);
    expect(review?.authority).toMatchObject({
      mode: "build",
      monitoringIncidentId: monitoring.incidentID,
    });
    expect(
      await f.sql`SELECT id FROM kabiro.agent_turn WHERE id=${review?.id ?? null} AND COALESCE(meta->'admittedMcp', '{}'::jsonb) <> '{}'::jsonb`,
    ).toHaveLength(0);
    await f.controller.approve(f.changeID, f.userID, monitoring.incidentID);
    await waitMergeState(f, "succeeded");
    expect(f.merges()).toBe(1);
    expect(f.base()).toBe(f.commit);
    const [approval] = await f.sql<
      {
        incident: string;
        policy: string;
        commit: string;
        review: string;
      }[]
    >`SELECT monitoring_incident_id AS incident,monitoring_policy_id AS policy,commit_sha AS commit,candidate_review_id AS review
      FROM kabiro.delivery_approval WHERE change_id=${f.changeID}`;
    expect(approval).toEqual({
      incident: monitoring.incidentID,
      policy: monitoring.policyID,
      commit: f.commit,
      review: f.reviewID,
    });
    expect(
      await f.sql`SELECT id FROM kabiro.audit_event
        WHERE kind='monitoring.evidence' AND scope_type='incident' AND scope_id=${monitoring.incidentID}
          AND payload->>'kind'='delivery-candidate' AND payload->>'commitSha'=${f.commit}`,
    ).toHaveLength(1);
  }, true));

test.each(["package.json", ".forgejo/workflows/check.yml", "infra/runtime.ts"])(
  "Autofix cannot approve operational or dependency changes in %s",
  (path) =>
    withSetup(async (f) => {
      const monitoring = fixtureValue(f.monitoring, "Missing owned monitoring delegation");
      await f.complete(passed);
      f.setFiles([path]);
      await expect(
        f.controller.approve(f.changeID, f.userID, monitoring.incidentID),
      ).rejects.toThrow("application-code");
      expect(f.merges()).toBe(0);
      expect(await approvalRows(f)).toHaveLength(0);
    }, true),
);

test("Autofix cannot approve an open human Thread or stale candidate", () =>
  withSetup(async (f) => {
    const monitoring = fixtureValue(f.monitoring, "Missing owned monitoring delegation");
    await f.complete(passed);
    const human = createVisualReviewController(f.database);
    const feedback = await human.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "thread",
      body: "The observed edge case still needs checking.",
    });
    await expect(f.controller.approve(f.changeID, f.userID, monitoring.incidentID)).rejects.toThrow(
      "open review Threads",
    );
    await human.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: feedback.feedbackId,
      expectedVersion: 1,
      action: "resolve",
    });
    f.setHead(sha("e"));
    await expect(f.controller.approve(f.changeID, f.userID, monitoring.incidentID)).rejects.toThrow(
      "eligible",
    );
    expect(f.merges()).toBe(0);
  }, true));

test("disabling Autofix after approval but before merge fences the irreversible command", () =>
  withSetup(async (f) => {
    const [reached, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    try {
      const monitoring = fixtureValue(f.monitoring, "Missing owned monitoring delegation");
      await f.complete(passed);
      f.beforeMergeRead(async () => {
        reached.resolve();
        await release.promise;
      });
      await f.controller.approve(f.changeID, f.userID, monitoring.incidentID);
      await reached.promise;
      await createMonitoringController(
        f.database,
        "owned-key",
        "https://kabiro.example",
        () => {},
      ).change(f.projectID, monitoring.hookID, f.userID, "disable", {
        commandId: uid(),
        expectedVersion: 1,
      });
      release.resolve();
      await waitMergeState(f, "failed");
      expect(f.merges()).toBe(0);
      expect(f.base()).toBe(sha("a"));
    } finally {
      release.resolve();
    }
  }, true));

test("human source takeover disables delegated Delivery without removing explicit human approval", () =>
  withSetup(async (f) => {
    const monitoring = fixtureValue(f.monitoring, "Missing owned monitoring delegation");
    await f.complete(passed);
    expect((await f.writers.takeOver(f.changeID, f.userID, uid())).canWrite).toBe(true);
    const details = await f.controller.get(f.changeID);
    expect(details?.["monitoringState"]).toBe("blocked");
    expect(details?.["monitoringReason"]).toContain("source editing");
    await expect(
      f.controller.approve(f.changeID, f.userID, monitoring.incidentID),
    ).rejects.toThrow();
    expect(f.merges()).toBe(0);
    await f.controller.approve(f.changeID, f.userID);
    await waitMergeState(f, "succeeded");
    const [approval] = await f.sql<{ policy: string | null }[]>`
      SELECT monitoring_policy_id AS policy FROM kabiro.delivery_approval WHERE change_id=${f.changeID}`;
    expect(approval?.policy).toBeNull();
  }, true));

test("ordinary comments do not block Delivery, but open and implemented Threads do", () =>
  withSetup(async (f) => {
    await f.complete(passed);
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
    await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("open review Threads");
    await f.sql`UPDATE kabiro.review_feedback SET state='implemented' WHERE id=${fixtureValue(thread.feedbackId, "thread.feedbackId")}`;
    await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("open review Threads");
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
  }));

test("Delivery rechecks Threads after waiting on the shared Change lock", () =>
  withSetup(async (f) => {
    const [locked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let writer: Promise<unknown> | undefined;
    try {
      await f.complete(passed);
      writer = f.sql.begin(async (tx) => {
        await tx`SELECT id FROM kabiro.change WHERE id=${f.changeID} FOR UPDATE`;
        await tx`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha)
          VALUES(${uid()},${f.changeID},${f.userID},'thread',${f.commit})`;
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
            await f.sql<{ waiting: boolean }[]>`
              SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                AND wait_event_type='Lock' AND LOWER(query) LIKE '%for update of%'
                AND LOWER(query) LIKE '%change%' AND LOWER(query) LIKE '%ticket%') AS waiting`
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
  }));

test("a settled Stop can resume submitted checks without repeating implementation or clearing a later Stop", () =>
  withSetup(async (f) => {
    const stopID = uid();
    await f.sql`UPDATE kabiro.change SET session_state='stopped',meta=meta || jsonb_build_object('sessionStopId', ${stopID}::text),session_stop_pending=false WHERE id=${f.changeID}`;
    await f.controller.reconcile(f.changeID);
    expect(f.reviews).toHaveLength(0);
    expect(await f.native("getDelivery", [f.changeID])).toMatchObject({ checksStopId: stopID });
    const commandID = uid();
    const resumeArgs = [
      f.changeID,
      { commandId: commandID, verificationId: f.verificationID, stopId: stopID },
    ];
    await Promise.all([
      f.native("resumeVerification", resumeArgs),
      f.native("resumeVerification", resumeArgs),
    ]);
    await f.controller.reconcile(f.changeID);
    expect(f.reviews).toHaveLength(1);
    expect(f.requests()).toBe(0);
    expect(f.corrections).toHaveLength(0);
    expect(
      (
        await f.sql<
          { state: string }[]
        >`SELECT state FROM kabiro.agent_turn WHERE id=${f.initial.id}`
      )[0]?.state,
    ).toBe("completed");
    const laterStopID = uid();
    await f.sql`UPDATE kabiro.change SET session_state='stopped',meta=meta || jsonb_build_object('sessionStopId', ${laterStopID}::text),session_stop_pending=false WHERE id=${f.changeID}`;
    await f.native("resumeVerification", resumeArgs);
    const [session] = await f.sql<{ state: string; stopID: string }[]>`
      SELECT session_state AS state,meta->>'sessionStopId' AS "stopID" FROM kabiro.change WHERE id=${f.changeID}`;
    expect(session).toMatchObject({ state: "stopped", stopID: laterStopID });
    await expect(
      f.native("resumeVerification", [
        f.changeID,
        { commandId: commandID, verificationId: f.verificationID, stopId: laterStopID },
      ]),
    ).rejects.toMatchObject({ status: 409 });
  }));

test.each([
  "unconfirmed-stop",
  "newer-stop",
  "human-writer",
  "unfinished-source",
  "contributor",
  "wrong-verification",
  "cancelling",
])("resuming checks refuses %s instead of bypassing its authority or source fence", (condition) =>
  withSetup(async (f) => {
    const stopID = uid();
    await f.sql`UPDATE kabiro.change SET session_state='stopped',
        meta=meta || jsonb_build_object('sessionStopId', ${stopID}::text),session_stop_pending=${condition === "unconfirmed-stop"} WHERE id=${f.changeID}`;
    if (condition === "human-writer") {
      await f.sql`UPDATE kabiro.change SET writer_state='human',
          meta=meta || jsonb_build_object('writerTurnId', NULL::text, 'writerFenceRequired', false),
          writer_user_id=${f.userID},writer_fence_attempt_id=NULL WHERE id=${f.changeID}`;
    }
    if (condition === "unfinished-source")
      await f.sql`UPDATE kabiro.change SET session_active_turn_id=NULL WHERE id=${f.changeID}`;
    if (condition === "contributor") {
      await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    }
    if (condition === "cancelling")
      await f.sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
    if (!["contributor", "newer-stop", "wrong-verification"].includes(condition))
      expect((await f.controller.get(f.changeID))?.["checksStopId"]).toBeNull();
    await expect(
      f.controller.resumeChecks(
        f.changeID,
        f.userID,
        uid(),
        condition === "wrong-verification" ? uid() : f.verificationID,
        condition === "newer-stop" ? uid() : stopID,
      ),
    ).rejects.toMatchObject({ code: condition === "contributor" ? "forbidden" : "conflict" });
    expect(
      (
        await f.sql<
          { state: string }[]
        >`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`
      )[0]?.state,
    ).toBe("stopped");
    expect(f.reviews).toHaveLength(0);
    expect(f.requests()).toBe(0);
  }),
);

test("successful CI alone cannot deliver and admits just one independent review", () =>
  withSetup(async (f) => {
    await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("not eligible");
    await f.controller.reconcile(f.changeID);
    await f.controller.reconcile(f.changeID);
    expect(f.reviews).toHaveLength(1);
    expect(f.corrections).toHaveLength(0);
    expect(await approvalRows(f)).toHaveLength(0);
    expect((await f.controller.get(f.changeID))?.["reviewState"]).toBe("pending");
  }));

test.each([
  "missing-candidate",
  "pending-review",
  "failed-verification",
  "changed-head",
  "changed-base",
])(
  "normal Delivery approval returns a conflict for %s without recording approval or merging",
  (condition) =>
    withSetup(async (f) => {
      if (!["missing-candidate", "pending-review"].includes(condition)) await f.complete(passed);
      if (condition === "missing-candidate")
        await f.sql`UPDATE kabiro.change_commit_operation SET state='failed' WHERE change_id=${f.changeID}`;
      if (condition === "failed-verification")
        await f.sql`UPDATE kabiro.verification SET state='failed' WHERE id=${f.verificationID}`;
      if (condition === "changed-head") f.setHead(sha("e"));
      if (condition === "changed-base") f.setBase(sha("b"));
      await expect(f.native("approveDelivery", [f.changeID])).rejects.toMatchObject({
        status: 409,
        message:
          condition === "missing-candidate"
            ? "Change has no delivered commit candidate"
            : "Current commit is not eligible for delivery",
      });
      expect(await approvalRows(f)).toHaveLength(0);
      expect(
        await f.sql`SELECT id FROM kabiro.operation WHERE kind='delivery.merge' AND scope_type='change' AND scope_id=${f.changeID}`,
      ).toHaveLength(0);
      expect(f.merges()).toBe(0);
      expect(f.reviews).toHaveLength(0);
      expect(f.corrections).toHaveLength(0);
    }),
);

test("human approval records the exact completed review and newer source cannot reuse it", () =>
  withSetup(async (f) => {
    await f.complete(passed);
    expect((await approvalRows(f))[0]).toBeUndefined();
    await f.native("approveDelivery", [f.changeID]);
    const [approval] = await f.sql<{ review: string; sha: string }[]>`
      SELECT candidate_review_id AS review,commit_sha AS sha FROM kabiro.delivery_approval WHERE change_id=${f.changeID}`;
    expect(approval).toEqual({ review: f.reviewID, sha: f.commit });
    await observe(
      async () =>
        (
          await f.sql<{ state: string }[]>`
            SELECT state FROM kabiro.operation WHERE kind='delivery.merge' AND scope_type='change' AND scope_id=${f.changeID}`
        )[0]?.state,
      (state) => state === "succeeded",
    );
  }));

test("a changed candidate needs new Verification and review, not the previous pass", () =>
  withSetup(async (f) => {
    await f.complete(passed);
    const newer = sha("e");
    f.setHead(newer);
    await f.sql`INSERT INTO kabiro.change_commit_operation(
      id,change_id,runtime_attempt_id,sequence,commit_sha,idempotency_key,state,created_by,completed_at,meta)
      SELECT ${uid()},id,runtime_attempt_id,2,${newer},
        ${uid()},'succeeded',created_by,now(),
        jsonb_build_object('branchName',branch_name,'expectedParentSha',${f.commit}::text,'observedRemoteSha',${newer}::text,'commitMessage','Owned correction')
      FROM kabiro.change WHERE id=${f.changeID}`;
    await f.sql`INSERT INTO kabiro.verification(
      id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,completed_at)
      VALUES(${uid()},${f.changeID},${newer},1,2,${f.userID},'succeeded',now())`;
    await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("not eligible");
    const replay = await createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID);
    expect(replay.replayed).toBe(true);
    expect(replay.turn.state).toBe("completed");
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
    } as unknown as ReturnType<typeof createForgejoClient>);
    const diff = await source.call(
      turn.id,
      turn.ownerToken,
      { name: "review_diff", arguments: { path: "src/invoice.ts", comparison: "previous" } },
      "correction-diff",
    );
    expect(JSON.stringify(diff)).toContain("-export const fixed = false;");
    expect(JSON.stringify(diff)).toContain("+export const fixed = true;");
    expect(
      await f.sql`SELECT id FROM kabiro.candidate_review WHERE change_id=${f.changeID}`,
    ).toHaveLength(2);
  }));

test("changed Requirements cannot reuse a review of the earlier approved scope", () =>
  withSetup(async (f) => {
    await f.complete(passed);
    const content = JSON.stringify({
      summary: "A new requirement",
      acceptanceCriteria: ["A different accepted behavior"],
      nonGoals: [],
    });
    await f.sql`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
      VALUES(${uid()},${f.ticketID},2,${content},${createHash("sha256").update(content).digest("hex")},${f.userID})`;
    await expect(f.controller.approve(f.changeID, f.userID)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await approvalRows(f)).toHaveLength(0);
  }));

test("only reproducible blocking review findings feed one targeted correction", () =>
  withSetup(async (f) => {
    await f.complete(
      candidateReviewResultInput.parse({
        ...passed,
        verdict: "changes-requested",
        summary: "Numeric addition is wrong.",
        criteria: [{ criterion: 1, status: "failed", evidence: "2+3 returned -1." }],
        findings: [
          {
            severity: "blocking",
            title: "Addition subtracts",
            path: "sum.ts",
            line: 1,
            explanation: "Expected 5, observed -1.",
            reproduction: "Call sum(2,3).",
          },
          {
            severity: "advisory",
            title: "Rename everything",
            explanation: "A personal preference.",
            reproduction: "Not a defect.",
          },
        ],
      }),
    );
    await f.controller.reconcile(f.changeID);
    await f.controller.reconcile(f.changeID);
    expect(f.corrections).toHaveLength(0);
    expect(f.reviews).toHaveLength(1);
    expect((await f.review(await f.completeCheck()))?.state).toBe("changes-requested");
    await f.controller.reconcile(f.changeID);
    expect(f.corrections).toHaveLength(1);
    expect(f.corrections[0]).toContain("Call sum(2,3)");
    expect(f.corrections[0]).toContain("sum.ts:1");
    expect(f.corrections[0]).not.toContain("Rename everything");
    expect((await f.review())?.state).toBe("changes-requested");
  }));

test("explicit incomplete-review retry gets a fresh identity and does not rewrite or replay the first attempt", () =>
  withSetup(async (f) => {
    await f.complete(null);
    const old = await f.review();
    await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    const commandID = uid();
    await Promise.all([
      f.native("retryCandidateReview", [
        f.changeID,
        { commandId: commandID, reviewId: f.reviewID },
      ]),
      f.native("retryCandidateReview", [
        f.changeID,
        { commandId: commandID, reviewId: f.reviewID },
      ]),
    ]);
    await expect(
      f.native("retryCandidateReview", [f.changeID, { commandId: commandID, reviewId: uid() }]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.native("retryCandidateReview", [f.changeID, { commandId: uid(), reviewId: f.reviewID }]),
    ).rejects.toMatchObject({ status: 409 });
    expect(f.reviews).toHaveLength(1);
    const sessions = await f.sql<{ session: string }[]>`
      SELECT turn.coding_session_id AS session FROM kabiro.agent_turn turn
      JOIN kabiro.candidate_review review ON review.turn_id=turn.id WHERE review.change_id=${f.changeID} AND turn.coding_prompt_id IS NOT NULL`;
    expect(new Set(sessions.map((i) => i.session)).size).toBe(2);
    expect(await f.review()).toEqual(old);
    expect(await f.native("getDelivery", [f.changeID])).toMatchObject({ reviewState: "pending" });
    await expect(f.native("approveDelivery", [f.changeID])).rejects.toMatchObject({ status: 403 });
  }));

test("an unresolved finding check requests no repair and explicit retry stays focused on the immutable claim batch", () =>
  withSetup(async (f) => {
    await f.complete(
      candidateReviewResultInput.parse({
        ...passed,
        verdict: "changes-requested",
        findings: [
          {
            severity: "blocking",
            title: "Concrete concern",
            explanation: "A material triggering condition needs investigation.",
            reproduction: "Use the affected state.",
          },
        ],
      }),
    );
    await f.controller.reconcile(f.changeID);
    const checkID = await f.completeCheck("unresolved");
    const before = await f.review(checkID);
    await f.controller.reconcile(f.changeID);
    expect(f.corrections).toEqual([]);
    await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow("not eligible");
    const commandID = uid();
    await f.controller.retryReview(f.changeID, f.userID, commandID, checkID);
    await f.controller.retryReview(f.changeID, f.userID, commandID, checkID);
    const [retry] = await f.sql<{ source: string; supersedes: string; prompt: string }[]>`
      SELECT review.finding_source_id AS source,review.supersedes_id AS supersedes,turn.meta->>'codingPromptText' AS prompt
      FROM kabiro.candidate_review review JOIN kabiro.agent_turn turn ON turn.id=review.turn_id
      WHERE review.id=${commandID} AND turn.coding_prompt_id IS NOT NULL`;
    expect(retry).toMatchObject({ source: f.reviewID, supersedes: checkID });
    expect(retry?.prompt).toContain("fresh independent finding checker");
    expect(retry?.prompt).not.toContain("Cover every approved criterion with a concrete case");
    expect(await f.review(checkID)).toEqual(before);
    expect(f.reviews).toHaveLength(2);
    expect(f.corrections).toEqual([]);
  }));

test.each(
  (["starting", "failed"] as const).flatMap((changeState) =>
    (["stopped", "failed", "cleanup-failed", "starting", "ready"] as const).map(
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
      await f.sql`UPDATE kabiro.change SET state=${changeState} WHERE id=${f.changeID}`;
      await f.sql`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${f.attemptID}`;
      await f.sql`UPDATE kabiro.change SET session_state=${changeState === "failed" ? "failed" : "stopped"},session_stop_pending=false WHERE id=${f.changeID}`;
      const commandID = uid();
      if (["stopped", "failed"].includes(runtimeState)) {
        await f.controller.retryReview(f.changeID, f.userID, commandID, f.reviewID);
        expect(f.reviews).toHaveLength(1);
        const fresh = await f.turns.get(fixtureValue(f.reviews[0], "f.reviews[0]"));
        expect(fresh?.command.kind).toBe("change-review");
        expect(fresh?.authority).toMatchObject({ mode: "build", review: { commitSha: f.commit } });
        expect(
          (
            await f.sql<{ state: string }[]>`SELECT state FROM kabiro.change WHERE id=${f.changeID}`
          )[0]?.state,
        ).toBe("starting");
      } else {
        await expect(
          f.controller.retryReview(f.changeID, f.userID, commandID, f.reviewID),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(f.reviews).toHaveLength(0);
      }
      expect(await f.review(f.reviewID)).toEqual(originalReview);
      expect(f.requests()).toBe(0);
      expect(f.corrections).toEqual([]);
      await expect(f.controller.approve(f.changeID, f.userID)).rejects.toThrow();
    }),
);

test("automatic correction retains every compact finding rather than cutting feedback at the chat limit", () =>
  withSetup(async (f) => {
    const findings = Array.from({ length: 5 }, (_, index) => ({
      severity: "blocking" as const,
      title: `Reproducible defect ${index + 1}`,
      explanation: "Observed behavior does not satisfy the approved criterion. ".repeat(30),
      reproduction: `Reproduce defect ${index + 1} using the approved action.`,
    }));
    await f.complete(
      candidateReviewResultInput.parse({
        ...passed,
        verdict: "changes-requested",
        summary: "Several within-scope defects.",
        criteria: [{ criterion: 1, status: "failed", evidence: "Observed the listed defects." }],
        findings,
      }),
    );
    await f.controller.reconcile(f.changeID);
    expect(f.corrections).toHaveLength(0);
    await f.completeCheck();
    await f.controller.reconcile(f.changeID);
    expect(f.corrections).toHaveLength(1);
    expect(fixtureValue(f.corrections[0], "f.corrections[0]").length).toBeGreaterThan(8_000);
    expect(f.corrections[0]).toContain("Reproduce defect 5 using the approved action.");
    expect(f.corrections[0]).toEndWith(
      "Kabiro will submit the corrected candidate for new exact Verification and independent review.",
    );
  }));
