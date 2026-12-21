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
      db: { execute: query },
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
      jobs: [{ id: 7, name: "typecheck", stepName: "tsc", output: "TS2322" }],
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
