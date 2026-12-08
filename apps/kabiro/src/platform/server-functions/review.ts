import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type {
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
} from "#domain/conversation/visual-review";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getVisualReview = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) => context.review.get(context.actorID, z.uuid().parse(changeID))),
  );
export const createReviewFeedback = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof feedbackCreateInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.review.create(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const updateReviewFeedback = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof feedbackUpdateInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.review.update(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const sendReviewRevision = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof feedbackDispatchInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) => context.review.send(context.actorID, z.uuid().parse(changeID), input)),
  );

registerSharedReads(getVisualReview);
