import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import { deliveryViewSchema, type VerificationJobView } from "./contracts";
import { createDeliveryController } from "./controller";
import { extractVerificationJobs } from "./state";

test("Delivery shutdown joins admitted observation, refuses new work, and validates PR numbers", async () => {
  const [entered, finish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let queries = 0;
  const query = async () => {
    queries++;
    entered.resolve();
    await finish.promise;
    return [];
  };
  const controller = createDeliveryController(
    {
      client: Object.assign(query, { unsafe: () => ({ values: query }) }),
    } as unknown as ReturnType<typeof createDatabase>,
    {
      startVerification: async () => null,
      startStagingReplacement: async () => null,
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
  for (const ok of [28, "28"])
    expect(deliveryViewSchema.parse({ pullRequestNumber: ok }).pullRequestNumber).toBe(28);
  for (const empty of [undefined, null])
    expect(
      deliveryViewSchema.parse({ pullRequestNumber: empty }).pullRequestNumber,
    ).toBeUndefined();
  for (const bad of ["", " ", "not-a-number", "1.5", "-1", "9007199254740993", 1.5, -1])
    expect(deliveryViewSchema.safeParse({ pullRequestNumber: bad }).success).toBe(false);
});

test.each<{
  name: string;
  meta: Record<string, unknown> | null;
  expected: VerificationJobView[] | undefined;
}>([
  {
    name: "empty metadata returns undefined",
    meta: null,
    expected: undefined,
  },
  {
    name: "merges observations with diagnosis failure excerpts",
    meta: {
      observations: {
        jobs: [
          {
            id: 10,
            name: "unit-tests",
            status: "failure",
            steps: [
              { number: 1, name: "Checkout", status: "success" },
              { number: 2, name: "bun test", status: "failure" },
            ],
          },
          { id: 11, name: "lint", status: "success", steps: [] },
        ],
      },
      diagnosis: {
        kind: "check-failed",
        jobs: [
          {
            id: 10,
            name: "unit-tests",
            stepName: "bun test",
            output: "Expected 1 to be 2",
          },
        ],
      },
    },
    expected: [
      {
        id: 10,
        name: "unit-tests",
        status: "failure",
        steps: [
          { number: 1, name: "Checkout", status: "success" },
          { number: 2, name: "bun test", status: "failure" },
        ],
        failedStepName: "bun test",
        failureOutput: "Expected 1 to be 2",
      },
      { id: 11, name: "lint", status: "success", steps: [] },
    ],
  },
  {
    name: "falls back to diagnosis-only jobs when observations are absent",
    meta: {
      diagnosis: {
        kind: "check-failed",
        jobs: [{ id: 7, name: "typecheck", stepName: "tsc", output: "TS2322" }],
      },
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
])("extractVerificationJobs: $name", ({ meta, expected }) => {
  expect(extractVerificationJobs(meta)).toEqual(expected);
});
