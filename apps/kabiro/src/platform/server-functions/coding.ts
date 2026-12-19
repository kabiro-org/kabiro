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
import {
  authMiddleware,
  idAnd,
  idArg,
  type KabiroFunctionContext,
  twoIdArgs,
  twoIdsAnd,
  withActor,
  writeMiddleware,
  zodArgs,
} from "./context";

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
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.delivery.view(actor, ...args)));

export const getChangeDiff = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.delivery.diff(actor, ...args)));

export const approveDelivery = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.delivery.approveView(actor, ...args)));

export const retryCandidateReview = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(candidateReviewRetryInput))
  .handler(
    withActor((kabiro, actor, [changeID, input]) =>
      kabiro.delivery.retryStepView(actor, changeID, input.commandId, {
        kind: "review",
        previousReviewID: input.reviewId,
      }),
    ),
  );

export const retryStagingPromotion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(promotionRetryInput))
  .handler(
    withActor((kabiro, actor, [changeID, input]) =>
      kabiro.delivery.retryStepView(actor, changeID, input.commandId, {
        kind: "promotion",
        promotionID: input.promotionId,
      }),
    ),
  );

export const resumeVerification = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(verificationResumeInput))
  .handler(
    withActor((kabiro, actor, [changeID, input]) =>
      kabiro.delivery.retryStepView(
        actor,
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
    ),
  );

// --- Review ---

export const getVisualReview = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.review.get(...args, actor)));

export const createReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(feedbackCreateInput))
  .handler(
    withActor((kabiro, actor, [changeID, input]) => kabiro.review.create(changeID, actor, input)),
  );

export const updateReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(feedbackUpdateInput))
  .handler(
    withActor((kabiro, actor, [changeID, input]) => kabiro.review.update(changeID, actor, input)),
  );

export const sendReviewRevision = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(feedbackDispatchInput))
  .handler(withActor((kabiro, actor, args) => kabiro.review.send(actor, ...args)));

// --- Runtime ---

export const startPersonalWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.runtime.startPersonal(actor, ...args)));

export const startTicketWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.runtime.startTicket(actor, ...args)));

export const stopRuntimeAttempt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.runtime.stop(actor, ...args)));

export const cancelChange = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.runtime.cancelChange(actor, ...args)));

export const getProjectLifecycle = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.runtime.projectLifecycle(actor, ...args)));

export const ensureStaging = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.runtime.ensureStaging(actor, ...args)));

// --- Workspaces & Personal Coding ---

const requirePersonalCoding = (
  personalCoding: KabiroFunctionContext["workspaces"]["personalCoding"],
) => {
  if (!personalCoding)
    throw new CommandError("unavailable", "Personal coding agent is unavailable");
  return personalCoding;
};

export const getWorkspaceSource = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.workspaces.sources.get(...args, actor)));

export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.workspaces.sources.ensure(...args, actor)));

export const ensurePersonalSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(
    withActor((kabiro, actor, args) => kabiro.workspaces.sources.ensurePersonal(...args, actor)),
  );

export const ensureChangeSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(
    withActor((kabiro, actor, args) => kabiro.workspaces.sources.ensureChange(...args, actor)),
  );

export const listPersonalCodingSessions = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).listSessions(actor, ...args),
    ),
  );

export const getPersonalCodingView = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(personalViewArgs)
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).view(actor, ...args),
    ),
  );

export const sendPersonalCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(personalCodingPromptInput))
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).prompt(actor, ...args),
    ),
  );

export const replyPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(personalCodingFormReplyInput))
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).replyForm(actor, ...args),
    ),
  );

export const cancelPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(personalCodingFormCancelInput))
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).cancelForm(actor, ...args),
    ),
  );

export const stopPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewArgs)
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).stop(actor, ...args),
    ),
  );

export const resetPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewArgs)
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).reset(actor, ...args),
    ),
  );

export const undoPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewArgs)
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).undoLast(actor, ...args),
    ),
  );

export const diffPersonalCodingFile = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAnd(codingFilePath))
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).diffFile(actor, ...args),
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
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).discard(actor, ...args),
    ),
  );

export const shipPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator((args: [workspaceID: string, input?: z.input<typeof personalCodingShipInput>]) =>
    shipPersonalCodingTuple.parse(args),
  )
  .handler(
    withActor((kabiro, actor, args) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).shipToReview(actor, ...args),
    ),
  );

// --- Environments ---

export const getEnvironment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAnd(projectEnvironment))
  .handler(
    withActor((kabiro, actor, [projectID, environment]) =>
      kabiro.environments.get(projectID, actor, environment),
    ),
  );

const boundedEnvironmentWrite = environmentWrite.refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
  { message: "Environment settings are too large" },
);

export const saveEnvironment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), projectEnvironment, boundedEnvironmentWrite))
  .handler(
    withActor((kabiro, actor, [projectID, environment, input]) =>
      kabiro.environments.save(projectID, actor, environment, input),
    ),
  );

// --- Releases ---

export const getProjectReleases = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.releases.view(actor, ...args)));

export const publishProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(publishRelease))
  .handler(withActor((kabiro, actor, args) => kabiro.releases.publish(actor, ...args)));

export const reconcileProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(withActor((kabiro, actor, args) => kabiro.releases.reconcile(actor, ...args)));

export const createReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(externalAccessInput))
  .handler(withActor((kabiro, actor, args) => kabiro.releases.createAccess(actor, ...args)));

export const revokeReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(withActor((kabiro, actor, args) => kabiro.releases.revokeAccess(actor, ...args)));

export const rotateReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAnd(z.uuid()))
  .handler(withActor((kabiro, actor, args) => kabiro.releases.rotateAccess(actor, ...args)));

export const endProjectPublication = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(withActor((kabiro, actor, args) => kabiro.releases.end(actor, ...args)));

// --- System Topology ---

const systemTopologyArgs = z.tuple([
  z.uuid(),
  z.object({ includeRepo: z.boolean().optional() }).strict().optional(),
]);

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((args: [projectID: string, options?: { includeRepo?: boolean }]) =>
    systemTopologyArgs.parse(args),
  )
  .handler(withActor((kabiro, actor, args) => kabiro.systemTopology.snapshot(actor, ...args)));
