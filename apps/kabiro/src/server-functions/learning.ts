import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  learningDecisionCommand,
  learningPolicyCommand,
  learningReviewNowCommand,
  learningRollbackCommand,
  learningView,
} from "#domain/conversation/learning";
import { kabiroFreshWrite, kabiroRead } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getLearning = createServerFn({ method: "POST" })
  .validator((args: [projectId: string | null, personal?: boolean | undefined]) => args)
  .handler(async ({ data: [projectId, personal = false] }) =>
    kabiroRead(async (context) =>
      learningView.parse(
        await context.learning.get(
          context.actorID,
          z.uuid().nullable().parse(projectId),
          z.boolean().parse(personal),
        ),
      ),
    ),
  );
export const saveLearning = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningPolicyCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.set(context.actorID, learningPolicyCommand.parse(input)),
    ),
  );
export const decideLearning = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningDecisionCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.decide(context.actorID, learningDecisionCommand.parse(input)),
    ),
  );
export const rollbackLearning = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningRollbackCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.rollback(context.actorID, learningRollbackCommand.parse(input)),
    ),
  );
export const reviewLearningNow = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningReviewNowCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.reviewNow(context.actorID, learningReviewNowCommand.parse(input)),
    ),
  );

registerSharedReads(getLearning);
