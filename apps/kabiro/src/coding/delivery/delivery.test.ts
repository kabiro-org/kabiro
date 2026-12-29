import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import type { VerificationJobView } from "./contracts";
import { createDeliveryController } from "./controller";
import { extractVerificationJobs, observeCandidateChecks, prNum } from "./state";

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
  eligible: boolean;
}>([
  { status: "success", eligible: true },
  { status: "unknown", eligible: true },
  { status: "failure", eligible: false },
  { status: "pending", eligible: false },
])(
  "exact receipt $status controls eligibility even when the run list says success",
  async ({ status, eligible }) => {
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
          complete: status !== "unknown",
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
