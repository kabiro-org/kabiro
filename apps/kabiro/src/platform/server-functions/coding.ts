import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { promotionRetryInput } from "#domain/change";
import {
  environmentWrite,
  externalAccessInput,
  projectEnvironment,
  publishRelease,
} from "#domain/project";
import {
  candidateReviewRetryInput,
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
  verificationResumeInput,
} from "#domain/review";
import {
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "../../coding/workspace/personal-coding";
import { CommandError } from "../../shared/command-error";
import { idArg, type KabiroFunctionContext, twoIdArgs, writeMiddleware, zodArgs } from "./context";

const codingFilePath = z.string().min(1).max(500);
const personalViewTuple = z.tuple([z.uuid(), personalCodingViewInput.optional()]);
const discardPersonalCodingTuple = z.tuple([
  z.uuid(),
  codingFilePath.nullish().transform((value) => value ?? undefined),
  personalCodingViewInput.optional(),
]);
const shipPersonalCodingTuple = z.tuple([z.uuid(), personalCodingShipInput.optional()]);

const personalViewArgs = (
  args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>],
) => personalViewTuple.parse(args);

// --- Delivery ---

export const getDelivery = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.delivery.view(kabiro.actorID, changeID),
  );

export const approveDelivery = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.delivery.approveView(kabiro.actorID, changeID),
  );

export const retryCandidateReview = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), candidateReviewRetryInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.delivery.retryStepView(kabiro.actorID, changeID, input.commandId, {
      kind: "review",
      previousReviewID: input.reviewId,
    }),
  );

export const retryStagingPromotion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), promotionRetryInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.delivery.retryStepView(kabiro.actorID, changeID, input.commandId, {
      kind: "promotion",
      promotionID: input.promotionId,
    }),
  );

export const resumeVerification = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), verificationResumeInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.delivery.retryStepView(
      kabiro.actorID,
      changeID,
      input.commandId,
      "runtimeAttemptId" in input
        ? {
            kind: "bootstrap",
            verificationID: input.verificationId,
            runtimeAttemptID: input.runtimeAttemptId,
          }
        : { kind: "resume-checks" },
    ),
  );

// --- Review ---

export const getVisualReview = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.review.get(changeID, kabiro.actorID),
  );

export const createReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), feedbackCreateInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.review.create(changeID, kabiro.actorID, input),
  );

export const updateReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), feedbackUpdateInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.review.update(changeID, kabiro.actorID, input),
  );

export const sendReviewRevision = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), feedbackDispatchInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.review.send(kabiro.actorID, changeID, input),
  );

// --- Runtime ---

export const startPersonalWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.runtime.startPersonal(kabiro.actorID, projectID),
  );

export const startTicketWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.runtime.startTicket(kabiro.actorID, changeID),
  );

export const stopRuntimeAttempt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [attemptID], context: { kabiro } }) =>
    kabiro.runtime.stop(kabiro.actorID, attemptID),
  );

export const cancelChange = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.runtime.cancelChange(kabiro.actorID, changeID),
  );

export const getProjectLifecycle = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.runtime.projectLifecycle(kabiro.actorID, projectID),
  );

export const ensureStaging = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.runtime.ensureStaging(kabiro.actorID, projectID),
  );

// --- Workspaces & Personal Coding ---

const requirePersonalCoding = (
  personalCoding: KabiroFunctionContext["workspaces"]["personalCoding"],
) => {
  if (!personalCoding)
    throw new CommandError("unavailable", "Personal coding agent is unavailable");
  return personalCoding;
};

export const getWorkspaceSource = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [workspaceID], context: { kabiro } }) =>
    kabiro.workspaces.sources.get(workspaceID, kabiro.actorID),
  );

export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [workspaceID], context: { kabiro } }) =>
    kabiro.workspaces.sources.ensure(workspaceID, kabiro.actorID),
  );

export const ensurePersonalSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.workspaces.sources.ensurePersonal(projectID, kabiro.actorID),
  );

export const ensureChangeSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.workspaces.sources.ensureChange(changeID, kabiro.actorID),
  );

export const listPersonalCodingSessions = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [workspaceID], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).listSessions(
      kabiro.actorID,
      workspaceID,
    ),
  );

export const getPersonalCodingView = createServerFn({ method: "POST" })
  .validator(personalViewArgs)
  .handler(({ data: [workspaceID, options], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).view(
      kabiro.actorID,
      workspaceID,
      options,
    ),
  );

export const sendPersonalCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), personalCodingPromptInput))
  .handler(({ data: [workspaceID, input], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).prompt(
      kabiro.actorID,
      workspaceID,
      input,
    ),
  );

export const replyPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), personalCodingFormReplyInput))
  .handler(({ data: [workspaceID, input], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).replyForm(
      kabiro.actorID,
      workspaceID,
      input,
    ),
  );

export const cancelPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), personalCodingFormCancelInput))
  .handler(({ data: [workspaceID, input], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).cancelForm(
      kabiro.actorID,
      workspaceID,
      input,
    ),
  );

export const stopPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewArgs)
  .handler(({ data: [workspaceID, options], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).stop(
      kabiro.actorID,
      workspaceID,
      options,
    ),
  );

export const resetPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewArgs)
  .handler(({ data: [workspaceID, options], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).reset(
      kabiro.actorID,
      workspaceID,
      options,
    ),
  );

export const undoPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewArgs)
  .handler(({ data: [workspaceID, options], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).undoLast(
      kabiro.actorID,
      workspaceID,
      options,
    ),
  );

export const diffPersonalCodingFile = createServerFn({ method: "POST" })
  .validator(zodArgs(z.uuid(), codingFilePath))
  .handler(({ data: [workspaceID, path], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).diffFile(
      kabiro.actorID,
      workspaceID,
      path,
    ),
  );

export const discardPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(
    (
      args: [
        workspaceID: string,
        path?: string | null | undefined,
        options?: z.input<typeof personalCodingViewInput>,
      ],
    ) => discardPersonalCodingTuple.parse(args),
  )
  .handler(({ data: [workspaceID, path, options], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).discard(
      kabiro.actorID,
      workspaceID,
      path,
      options,
    ),
  );

export const shipPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator((args: [workspaceID: string, input?: z.input<typeof personalCodingShipInput>]) =>
    shipPersonalCodingTuple.parse(args),
  )
  .handler(({ data: [workspaceID, input], context: { kabiro } }) =>
    requirePersonalCoding(kabiro.workspaces.personalCoding).shipToReview(
      kabiro.actorID,
      workspaceID,
      input,
    ),
  );

// --- Environments ---

export const getEnvironment = createServerFn({ method: "POST" })
  .validator(zodArgs(z.uuid(), projectEnvironment))
  .handler(({ data: [projectID, environment], context: { kabiro } }) =>
    kabiro.environments.get(projectID, kabiro.actorID, environment),
  );

const boundedEnvironmentWrite = environmentWrite.refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
  { message: "Environment settings are too large" },
);

export const saveEnvironment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), projectEnvironment, boundedEnvironmentWrite))
  .handler(({ data: [projectID, environment, input], context: { kabiro } }) =>
    kabiro.environments.save(projectID, kabiro.actorID, environment, input),
  );

// --- Releases ---

export const getProjectReleases = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.releases.view(kabiro.actorID, projectID),
  );

export const publishProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), publishRelease))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.releases.publish(kabiro.actorID, projectID, input),
  );

export const reconcileProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, id], context: { kabiro } }) =>
    kabiro.releases.reconcile(kabiro.actorID, projectID, id),
  );

export const createReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), externalAccessInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.releases.createAccess(kabiro.actorID, projectID, input),
  );

export const revokeReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, id], context: { kabiro } }) =>
    kabiro.releases.revokeAccess(kabiro.actorID, projectID, id),
  );

export const rotateReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), z.uuid()))
  .handler(({ data: [projectID, id, commandID], context: { kabiro } }) =>
    kabiro.releases.rotateAccess(kabiro.actorID, projectID, id, commandID),
  );

export const endProjectPublication = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, id], context: { kabiro } }) =>
    kabiro.releases.end(kabiro.actorID, projectID, id),
  );

// --- System Topology ---

const systemTopologyArgs = z.tuple([
  z.uuid(),
  z.object({ includeRepo: z.boolean().optional() }).strict().optional(),
]);

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, options?: { includeRepo?: boolean }]) =>
    systemTopologyArgs.parse(args),
  )
  .handler(({ data: [projectID, options], context: { kabiro } }) =>
    kabiro.systemTopology.snapshot(kabiro.actorID, projectID, options),
  );
