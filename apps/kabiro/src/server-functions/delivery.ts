import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { deliveryDelegationInput, promotionRetryInput } from "#domain/change/delivery";
import {
  candidateReviewRetryInput,
  verificationResumeInput,
} from "#domain/conversation/candidate-review";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getDeliverySettings = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.delivery.settings(context.actorID, z.uuid().parse(projectID))),
  );
export const configureDelivery = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof deliveryDelegationInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.delivery.configure(
        context.actorID,
        z.uuid().parse(projectID),
        deliveryDelegationInput.parse(input),
      ),
    ),
  );

export const getDelivery = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) => context.delivery.get(context.actorID, z.uuid().parse(changeID))),
  );
export const approveDelivery = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) => context.delivery.approve(context.actorID, z.uuid().parse(changeID))),
  );
export const retryCandidateReview = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof candidateReviewRetryInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.delivery.retryReview(
        context.actorID,
        z.uuid().parse(changeID),
        candidateReviewRetryInput.parse(input),
      ),
    ),
  );
export const retryStagingPromotion = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof promotionRetryInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.delivery.retryPromotion(
        context.actorID,
        z.uuid().parse(changeID),
        promotionRetryInput.parse(input),
      ),
    ),
  );
export const resumeVerification = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof verificationResumeInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.delivery.resumeChecks(
        context.actorID,
        z.uuid().parse(changeID),
        verificationResumeInput.parse(input),
      ),
    ),
  );

registerSharedReads(getDeliverySettings, getDelivery);
