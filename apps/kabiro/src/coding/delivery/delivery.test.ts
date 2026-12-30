import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { installationSetting, project as projectTable, ticket as ticketTable } from "#db/schema";
import { createForgejoClient } from "#forge/forge";
import {
  assessBlastRadius,
  detectScopeOverlaps,
  mergeBlastRadius,
  readReportedBlastRadius,
} from "#domain/review";
import { CommandError } from "../../shared/command-error";
import type { VerificationJobView } from "./contracts";
import { createDeliveryController } from "./controller";
import { enqueueApprovedTicket } from "./promotion";
import type { DeliveryState } from "./state";
import {
  checkReadyForDelivery,
  extractVerificationJobs,
  isAutoQueueEligible,
  observeCandidateChecks,
  prNum,
  projectDeliveryStatus,
} from "./state";
import { createDeliveryVerification } from "./verification";

test.each([200, 404])("Forge exact run lookup uses the run endpoint (%s)", async (status) => {
  const paths: string[] = [];
  const forge = createForgejoClient({
    apiURL: "https://forge.invalid/api/v1",
    token: "owned",
    fetch: async (input) => {
      paths.push(new URL(String(input)).pathname);
      return Response.json(
        {
          id: 42,
          html_url: "https://forge.invalid/runs/42",
          commit_sha: "a".repeat(40),
          workflow_id: "kabiro-verification.yml",
          event: "pull_request",
          status: "running",
        },
        { status },
      );
    },
  });
  const run = await forge.getActionRun({ owner: "owned", name: "project" }, 42);
  expect(paths).toEqual(["/api/v1/repos/owned/project/actions/runs/42"]);
  expect(run?.id ?? null).toBe(status === 200 ? 42 : null);
});

test.each([
  [{}, "building"],
  [{ commitSHA: "candidate" }, "verifying"],
  [{ commitSHA: "candidate", verification: { state: "succeeded" } }, "reviewing"],
  [
    {
      commitSHA: "candidate",
      verification: { state: "succeeded" },
      latestReview: { state: "passed", hasBlockingFindings: false },
    },
    "ready",
  ],
  [{ codingAdmission: { kind: "build" }, deliveryError: "Earlier failure" }, "building"],
  [{ codingAdmission: { kind: "review" } }, "reviewing"],
  [{ humanControl: { userId: "u1" } }, "building"],
  [{ humanControl: { userId: "u1" }, codingStoppedAt: new Date() }, "building"],
  [{ codingStoppedAt: new Date() }, "stopped"],
  [{ deliveryError: "Failed to submit" }, "failed"],
  [
    { commitSHA: "candidate", deliveryApproval: { commitSha: "candidate", baseSha: "main" } },
    "delivering",
  ],
  [
    {
      commitSHA: "candidate",
      deliveryApproval: { commitSha: "candidate", baseSha: "main" },
      queuePosition: 2,
    },
    "queued",
  ],
  [
    {
      commitSHA: "new-candidate",
      deliveryApproval: { commitSha: "old-candidate", baseSha: "main" },
    },
    "verifying",
  ],
  [{ mergeSha: "merged", deliveredAt: new Date(), codingStoppedAt: new Date() }, "delivered"],
] as const)("delivery projection derives %j as %s", (facts, expected) => {
  expect(
    projectDeliveryStatus({
      branchName: "ticket",
      ticketState: "in-progress",
      trashed: false,
      baseSHA: "main",
      commitSHA: null,
      mergeSha: null,
      deliveredAt: null,
      deliveryApproval: null,
      codingAdmission: null,
      codingStoppedAt: null,
      deliveryError: null,
      verification: null,
      latestReview: null,
      ...facts,
    }),
  ).toBe(expected);
});

test.each(["review-crashed", "stopped", "handover"] as const)(
  "Delivery refuses an exact candidate when %s",
  (reason) => {
    const state = {
      commitSHA: "candidate",
      baseSHA: "main",
      verification: { commitSHA: "candidate", state: "succeeded" },
      latestReview: { state: "incomplete", hasBlockingFindings: false },
      openReviewThreads: 0,
      ticketState: "in-progress",
      deliveryError: reason === "review-crashed" ? "Independent review crashed" : null,
      codingStoppedAt: reason === "stopped" ? new Date() : null,
      humanControl:
        reason === "handover"
          ? { userId: "u1", userName: "Max", takenOverAt: new Date().toISOString() }
          : null,
    } as unknown as DeliveryState;
    const approve = () => checkReadyForDelivery(state, { commitSHA: "candidate", baseSHA: "main" });
    if (reason === "stopped") expect(approve).toThrow("current implementation");
    else if (reason === "handover") expect(approve).toThrow("Hand back or submit");
    else expect(approve()).toBe(false);
  },
);

test.each(["success", "failure", "cancelled", "skipped"])(
  "pending checks keep the runner alive despite terminal run status %s",
  async (status) => {
    const commitSHA = "a".repeat(40);
    const calls: string[] = [];
    const chain = () => {
      const q = {
        from: () => q,
        innerJoin: () => q,
        where: () => q,
        limit: async () => [{ id: "verification" }],
      };
      return q;
    };
    const verification = createDeliveryVerification(
      { db: { select: chain } } as unknown as ReturnType<typeof createDatabase>,
      {
        startVerification: async () => {
          calls.push("start");
          return null;
        },
        stop: async () => {
          calls.push("stop");
          return null;
        },
      },
      {
        deleteRunner: async () => {
          calls.push("revoke");
        },
      } as unknown as ReturnType<typeof createForgejoClient>,
      { prompt: async () => {} },
    );
    const c = {
      id: "ticket",
      commitSHA,
      userID: "user",
      repositoryURL: "https://forge.invalid/owned/repo.git",
      verification: {
        id: "verification",
        commitSHA,
        actionRunID: 1,
        cancelledAt: null,
        executionError: null,
        actorName: "actor",
        actorState: "ready",
        runnerID: "1",
        runnerUUID: "runner",
        runnerToken: "token",
        state: "pending",
        run: { id: 1, status },
      },
    } as unknown as DeliveryState;
    const result = await verification.ensure(
      c,
      { owner: "owned", name: "repo" },
      { number: 1, headSha: commitSHA, merged: false },
    );
    expect(result?.row.state).toBe("pending");
    expect(calls).toEqual(["start"]);
  },
);

test.each(["success", "running", "failure"])(
  "persisted run outside the recent list retains %s status",
  async (status) => {
    const commitSHA = "a".repeat(40);
    const calls: number[] = [];
    const observed = await observeCandidateChecks(
      {
        listActionRuns: async () => [],
        getActionRun: async (_repo, id) => {
          calls.push(id);
          return {
            id,
            commitSha: commitSHA,
            workflowID: "kabiro-verification.yml",
            event: "pull_request",
            status,
            url: "https://forge.invalid/runs/42",
          };
        },
        readVerificationEvidence: async () => {
          throw new Error("Summary should not read receipts");
        },
      },
      "https://forge.invalid/owned/project.git",
      { commitSHA, actionRunID: 42 },
      [],
    );
    expect(calls).toEqual([42]);
    expect(observed.state).toBe(
      status === "success" ? "succeeded" : status === "failure" ? "failed" : "running",
    );
  },
);

test("Delivery shutdown joins admitted observation, refuses new work, and validates PR numbers", async () => {
  const [entered, finish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let queries = 0;
  const query = async () => {
    queries++;
    entered.resolve();
    await finish.promise;
    return [];
  };
  const chain = (): Record<string, unknown> => {
    const obj: Record<string, unknown> = {
      from: () => obj,
      innerJoin: () => obj,
      leftJoin: () => obj,
      leftJoinLateral: () => obj,
      where: () => obj,
      orderBy: () => obj,
      as: () => obj,
      $dynamic: () => obj,
      limit: query,
    };
    return obj;
  };
  const controller = createDeliveryController(
    {
      db: { execute: query, select: () => chain() },
      client: Object.assign(query, { unsafe: () => ({ values: query }) }),
    } as unknown as ReturnType<typeof createDatabase>,
    {
      startVerification: async () => null,
      ensureStaging: async () => null,
      pause: async () => {
        throw new Error("Observation must not pause Workspace compute");
      },
      stop: async () => null,
    },
    { prompt: async () => {} },
    async () => {},
    { owner: "owned", client: {} as ReturnType<typeof createForgejoClient> },
  );
  const work = controller.reconcile("owned-change");
  await entered.promise;
  let drained = false;
  const closing = controller.close().then(() => {
    drained = true;
  });
  expect(controller.close()).toBe(controller.close());
  await controller.reconcile("another-change");
  await Bun.sleep(5);
  expect({ queries, drained }).toEqual({ queries: 1, drained: false });
  finish.resolve();
  await Promise.all([work, closing]);
  expect(drained).toBe(true);
  for (const ok of [28, "28"]) expect(prNum(ok)).toBe(28);
  for (const empty of [undefined, null]) expect(prNum(empty)).toBeUndefined();
  for (const bad of ["", " ", "not-a-number", "1.5", "-1", "9007199254740993", 1.5, -1])
    expect(prNum(bad)).toBeUndefined();
});

test.each<{
  status: "success" | "failure" | "pending" | "unknown";
  complete: boolean;
  eligible: boolean;
}>([
  { status: "success", complete: true, eligible: true },
  { status: "success", complete: false, eligible: false },
  { status: "unknown", complete: true, eligible: false },
  { status: "unknown", complete: false, eligible: false },
  { status: "failure", complete: true, eligible: false },
  { status: "pending", complete: false, eligible: false },
])(
  "exact receipt $status controls eligibility even when the run list says success",
  async ({ status, complete, eligible }) => {
    const commitSHA = "a".repeat(40);
    const observed = await observeCandidateChecks(
      {
        listActionRuns: async () => [
          {
            id: 1,
            commitSha: commitSHA,
            workflowID: "kabiro-verification.yml",
            event: "pull_request",
            status: "success",
            url: "https://forge.invalid/runs/1",
          },
        ],
        readVerificationEvidence: async () => ({
          receipt: {
            commit: commitSHA,
            runId: 1,
            workflow: "kabiro-verification.yml",
            status,
            complete,
            jobs: [],
            changes: null,
          },
          diagnosis: null,
        }),
      },
      "https://forge.invalid/owned/project.git",
      { commitSHA, actionRunID: 1 },
    );
    expect(observed.state === "succeeded").toBe(eligible);
  },
);

test.each<{
  name: string;
  diagnosis: Parameters<typeof extractVerificationJobs>[0];
  expected: VerificationJobView[] | undefined;
}>([
  {
    name: "empty diagnosis returns undefined",
    diagnosis: null,
    expected: undefined,
  },
  {
    name: "extracts diagnosis jobs",
    diagnosis: {
      kind: "check-failed",
      jobs: [{ id: 7, attempt: 1, name: "typecheck", stepName: "tsc", output: "TS2322" }],
    },
    expected: [
      {
        id: 7,
        name: "typecheck",
        status: "failure",
        steps: [{ number: 1, name: "tsc", status: "failure" }],
        failedStepName: "tsc",
        failureOutput: "TS2322",
      },
    ],
  },
  {
    name: "extracts passed receipt jobs with steps",
    diagnosis: {
      receipt: {
        jobs: [
          {
            id: 3,
            attempt: 1,
            name: "verify",
            status: "success",
            steps: [
              { number: 0, name: "Set up job", status: "success" },
              { number: 1, name: "Check the starter", status: "success" },
            ],
          },
        ],
      },
    },
    expected: [
      {
        id: 3,
        name: "verify",
        status: "success",
        steps: [
          { number: 0, name: "Set up job", status: "success" },
          { number: 1, name: "Check the starter", status: "success" },
        ],
      },
    ],
  },
])("extractVerificationJobs: $name", ({ diagnosis, expected }) => {
  expect(extractVerificationJobs(diagnosis)).toEqual(expected);
});

test.each([
  [[{ filename: "apps/kabiro/src/ui/button.tsx", additions: 12, deletions: 4 }], "low"],
  [[{ filename: "packages/db/migrations/0002_queue.sql", additions: 20, deletions: 0 }], "high"],
  [
    [{ filename: ".forgejo/workflows/kabiro-verification.yml", additions: 5, deletions: 2 }],
    "high",
  ],
  [
    [{ filename: "apps/kabiro/src/platform/access/authority.ts", additions: 8, deletions: 3 }],
    "high",
  ],
  [[{ filename: "package.json", additions: 1, deletions: 1 }], "high"],
  [
    [{ filename: "apps/kabiro/src/coding/delivery/contracts.ts", additions: 15, deletions: 2 }],
    "medium",
  ],
  [[{ filename: "apps/kabiro/src/ui/page.tsx", additions: 320, deletions: 100 }], "medium"],
  [
    [
      { filename: "apps/kabiro/src/coding/delivery/state.ts", additions: 5, deletions: 2 },
      { filename: "apps/kabiro/src/planning/board/service.ts", additions: 5, deletions: 2 },
      { filename: "apps/kabiro/src/agents/orchestrator/tools.ts", additions: 5, deletions: 2 },
      { filename: "apps/kabiro/src/integrations/monitoring/otel.ts", additions: 5, deletions: 2 },
    ],
    "medium",
  ],
] as const)("assessBlastRadius deterministically classifies %j as %s", (files, expected) => {
  expect(assessBlastRadius(files)).toBe(expected);
});

test("assessBlastRadius elevates truncated PR diffs to at least medium", () => {
  expect(
    assessBlastRadius([{ filename: "apps/kabiro/src/ui/button.tsx", additions: 2, deletions: 1 }], {
      truncated: true,
    }),
  ).toBe("medium");
});

test("mergeBlastRadius elevates risk monotonically and bridges legacy delivery flags", () => {
  expect([
    mergeBlastRadius("low", "high"),
    mergeBlastRadius("high", "low"),
    mergeBlastRadius("medium", undefined),
    readReportedBlastRadius({ delivery: "human-required" }),
    readReportedBlastRadius({ delivery: "ordinary" }),
    readReportedBlastRadius({ blastRadius: "medium", delivery: "human-required" }),
  ]).toEqual(["high", "high", "medium", "high", "low", "medium"]);
});

test("detectScopeOverlaps reports shared files between active parallel Changes", () => {
  const overlaps = detectScopeOverlaps([
    {
      id: "t1",
      title: "Queue engine",
      files: ["src/delivery/promotion.ts", "src/delivery/state.ts"],
    },
    {
      id: "t2",
      title: "Wave trigger",
      files: ["src/delivery/promotion.ts", "src/planning/waves.ts"],
    },
    { id: "t3", title: "Icon polish", files: ["src/ui/icon.tsx"] },
  ]);
  expect(overlaps.get("t1")).toEqual([
    { ticketId: "t2", title: "Wave trigger", sharedFiles: ["src/delivery/promotion.ts"] },
  ]);
  expect(overlaps.get("t2")).toEqual([
    { ticketId: "t1", title: "Queue engine", sharedFiles: ["src/delivery/promotion.ts"] },
  ]);
  expect(overlaps.get("t3")).toBeUndefined();
});

test.each([
  [{}, true],
  [{ blastRadius: "medium" as const }, false],
  [{ blastRadius: "high" as const }, false],
  [{ hasDeterministicBlastRadius: false }, false],
  [{ humanReviewRequired: true }, false],
  [{ policyAllowsAutoQueue: false }, false],
  [{ openReviewThreads: 1 }, false],
  [{ reviewState: "changes-requested" }, false],
  [{ verificationState: "running" }, false],
  [{ alreadyQueued: true }, false],
] as const)("consolidated Delivery Gate auto-queue eligibility %j => %s", (overrides, expected) => {
  expect(
    isAutoQueueEligible({
      verificationState: "succeeded",
      reviewState: "passed",
      blastRadius: "low",
      hasDeterministicBlastRadius: true,
      openReviewThreads: 0,
      hasActiveTurn: false,
      alreadyQueued: false,
      humanReviewRequired: false,
      policyAllowsAutoQueue: true,
      ...overrides,
    }),
  ).toBe(expected);
});

test("checkReadyForDelivery allows stale base when queueing into the Merge Queue", () => {
  const state = {
    commitSHA: "candidate",
    baseSHA: "old-main",
    verification: { commitSHA: "candidate", state: "succeeded" },
    latestReview: { state: "passed", hasBlockingFindings: false },
    openReviewThreads: 0,
    ticketState: "in-progress",
    deliveryError: null,
    codingStoppedAt: null,
  } as unknown as DeliveryState;
  expect(checkReadyForDelivery(state, { commitSHA: "candidate", baseSHA: "new-main" })).toBe(false);
  expect(
    checkReadyForDelivery(state, {
      commitSHA: "candidate",
      baseSHA: "new-main",
      requireCurrentBase: false,
    }),
  ).toBe(true);
});

test.each([
  ["four-eyes", "user-a", "user-a", "a".repeat(40), true],
  ["four-eyes", "user-a", "user-b", "a".repeat(40), false],
  ["four-eyes", "user-a", "user-b", "c".repeat(40), true],
  ["human-approval", "user-a", "user-a", "a".repeat(40), false],
  ["standard", "user-a", "user-a", "a".repeat(40), false],
] as const)(
  "delivery policy %s initiator=%s approver=%s receiptSha=%s blocks=%s",
  async (deliveryPolicy, initiatorId, approverId, receiptSha, shouldBlock) => {
    const mockTx = {
      select: (cols: Record<string, unknown>) => ({
        from: (table: unknown) => ({
          where: () => {
            const rows =
              table === installationSetting
                ? [{ payload: { policy: { deliveryPolicy }, timezone: "UTC" } }]
                : table === projectTable
                  ? [{ executionPolicy: null }]
                  : table === ticketTable && "lastExecutionReceipt" in cols
                    ? [
                        {
                          createdBy: initiatorId,
                          lastExecutionReceipt: {
                            runId: "run-1",
                            kind: "build",
                            commitSha: receiptSha,
                            userId: initiatorId,
                            modelId: "gpt-5.4",
                            provider: "openai",
                            connectionId: null,
                            connectionLabel: null,
                            skillRevisionIds: [],
                            completedAt: "2026-12-30T00:00:00.000Z",
                          },
                        },
                      ]
                    : [];
            return Object.assign(Promise.resolve(rows), { limit: async () => rows });
          },
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
    };
    const db = {
      transaction: async <T>(fn: (tx: typeof mockTx) => Promise<T>) => fn(mockTx),
    };
    const state = {
      id: "ticket-1",
      projectID: "project-1",
      commitSHA: "a".repeat(40),
      baseSHA: "b".repeat(40),
      defaultBranch: "main",
      repositoryURL: "https://forge.invalid/owned/project.git",
    } as unknown as DeliveryState;
    let caught: unknown;
    try {
      await enqueueApprovedTicket(db as never, state, approverId);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommandError);
    if (shouldBlock) {
      expect((caught as CommandError).code).toBe("forbidden");
      expect((caught as CommandError).message).toContain("Four-eyes");
    } else {
      // Proceeded past four-eyes check into patchTicket (which returns [] in this minimal mock)
      expect((caught as CommandError).code).toBe("conflict");
    }
  },
);
