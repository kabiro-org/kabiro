import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { DeliveryApprovalRecord, StagingPromotionRecord } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { deliveryViewSchema } from "./contracts";
import { createDeliveryController } from "./controller";
import { appendDeliveryApproval, MAX_DELIVERY_APPROVALS } from "./controller-review";
import { appendStagingPromotion, MAX_STAGING_PROMOTIONS } from "./promotion";

test("Delivery shutdown joins admitted observation, refuses new work, and validates PR numbers", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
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

const promotionEntry = (
  ordinal: number,
  state: StagingPromotionRecord["state"] = "failed",
): StagingPromotionRecord => ({
  id: `promo-${ordinal}`,
  ordinal,
  commitSha: "a".repeat(40),
  previousRuntimeAttemptId: null,
  replacementRuntimeAttemptId: null,
  supersedesId: null,
  retryCommandId: null,
  state,
  lastError: null,
  activeKey: state === "pending" ? "delivery.promotion:proj" : null,
  idempotencyKey: `delivery.promotion:chg:${ordinal}`,
  createdBy: null,
  requestedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  completedAt: state === "pending" ? null : "2026-01-01T00:00:01.000Z",
});

test.each([
  [
    "retains latest 5 promotions when all older entries failed",
    [1, 2, 3, 4, 5].map((n) => promotionEntry(n, "failed")),
    promotionEntry(6, "pending"),
    ["promo-2", "promo-3", "promo-4", "promo-5", "promo-6"],
  ],
  [
    "preserves older succeeded promotion while capping total to 5",
    [
      promotionEntry(1, "succeeded"),
      promotionEntry(2, "failed"),
      promotionEntry(3, "failed"),
      promotionEntry(4, "failed"),
      promotionEntry(5, "failed"),
    ],
    promotionEntry(6, "pending"),
    ["promo-1", "promo-3", "promo-4", "promo-5", "promo-6"],
  ],
])("appendStagingPromotion: %s", (_label, existing, next, expectedIds) => {
  expect(MAX_STAGING_PROMOTIONS).toBe(5);
  expect(appendStagingPromotion(existing, next).map((item) => item.id)).toEqual(expectedIds);
});

const approvalEntry = (index: number): DeliveryApprovalRecord => ({
  id: `app-${index}`,
  verificationId: `ver-${index}`,
  commitSha: "b".repeat(40),
  approvedBy: "user-1",
  approvedAt: "2026-01-01T00:00:00.000Z",
  candidateReviewId: null,
});

test.each([
  [
    "retains latest 10 approvals",
    Array.from({ length: 10 }, (_, i) => approvalEntry(i + 1)),
    approvalEntry(11),
    null,
    ["app-2", "app-3", "app-4", "app-5", "app-6", "app-7", "app-8", "app-9", "app-10", "app-11"],
  ],
  [
    "preserves pinned merge approval while capping total to 10",
    Array.from({ length: 10 }, (_, i) => approvalEntry(i + 1)),
    approvalEntry(11),
    "app-1",
    ["app-1", "app-3", "app-4", "app-5", "app-6", "app-7", "app-8", "app-9", "app-10", "app-11"],
  ],
])("appendDeliveryApproval: %s", (_label, existing, next, pinnedId, expectedIds) => {
  expect(MAX_DELIVERY_APPROVALS).toBe(10);
  expect(appendDeliveryApproval(existing, next, pinnedId).map((item) => item.id)).toEqual(
    expectedIds,
  );
});
