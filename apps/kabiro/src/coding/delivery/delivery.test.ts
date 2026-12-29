import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { createForgejoClient } from "#forge/forge";
import type { VerificationJobView } from "./contracts";
import { createDeliveryController } from "./controller";
import type { DeliveryState } from "./state";
import {
  extractVerificationJobs,
  observeCandidateChecks,
  prNum,
  projectDeliveryStatus,
  checkReadyForDelivery,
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
  [{ codingStoppedAt: new Date() }, "stopped"],
  [{ deliveryError: "Failed to submit" }, "failed"],
  [
    { commitSHA: "candidate", deliveryApproval: { commitSha: "candidate", baseSha: "main" } },
    "delivering",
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

test.each(["review-crashed", "stopped"] as const)(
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
    } as unknown as DeliveryState;
    const approve = () => checkReadyForDelivery(state, { commitSHA: "candidate", baseSHA: "main" });
    if (reason === "stopped") expect(approve).toThrow("current implementation");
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

test.each(["success", "running"])(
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
        observeVerification: async () => {
          throw new Error("Summary should not read receipts");
        },
        diagnoseVerification: async () => {
          throw new Error("Summary should not diagnose");
        },
      },
      "https://forge.invalid/owned/project.git",
      { commitSHA, actionRunID: 42 },
      [],
    );
    expect(calls).toEqual([42]);
    expect(observed.state).toBe(status === "success" ? "succeeded" : "running");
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
        observeVerification: async () => ({
          commit: commitSHA,
          runId: 1,
          workflow: "kabiro-verification.yml",
          status,
          complete,
          jobs: [],
          changes: null,
        }),
        diagnoseVerification: async () => {
          throw new Error("No failure was listed");
        },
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
