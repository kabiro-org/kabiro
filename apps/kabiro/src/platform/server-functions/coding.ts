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
  idAndInput,
  idInput,
  type KabiroFunctionContext,
  schemaInput,
  twoIdsAndInput,
  twoIdsInput,
  withActor,
  writeMiddleware,
} from "./context";

const codingFilePath = z.string().min(1).max(500);
const personalViewInput = schemaInput(
  z.strictObject({
    workspaceId: z.uuid(),
    options: personalCodingViewInput.optional(),
  }),
);
const discardPersonalCodingInput = schemaInput(
  z.strictObject({
    workspaceId: z.uuid(),
    path: codingFilePath.nullish().transform((value) => value ?? undefined),
    options: personalCodingViewInput.optional(),
  }),
);
const shipPersonalCodingInput = schemaInput(
  z.strictObject({
    workspaceId: z.uuid(),
    input: personalCodingShipInput.optional(),
  }),
);

// --- Delivery ---

export const getDelivery = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.delivery.view(actor, id)));

export const getChangeDiff = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.delivery.diff(actor, id)));

export const approveDelivery = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.delivery.approveView(actor, id)));

export const retryCandidateReview = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(candidateReviewRetryInput))
  .handler(
    withActor((kabiro, actor, { id: changeID, input }) =>
      kabiro.delivery.retryStepView(actor, changeID, input.commandId, {
        kind: "review",
        previousReviewID: input.reviewId,
      }),
    ),
  );

export const retryStagingPromotion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(promotionRetryInput))
  .handler(
    withActor((kabiro, actor, { id: changeID, input }) =>
      kabiro.delivery.retryStepView(actor, changeID, input.commandId, {
        kind: "promotion",
        promotionID: input.promotionId,
      }),
    ),
  );

export const resumeVerification = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(verificationResumeInput))
  .handler(
    withActor((kabiro, actor, { id: changeID, input }) =>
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
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.review.get(id, actor)));

export const createReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(feedbackCreateInput))
  .handler(
    withActor((kabiro, actor, { id: changeID, input }) =>
      kabiro.review.create(changeID, actor, input),
    ),
  );

export const updateReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(feedbackUpdateInput))
  .handler(
    withActor((kabiro, actor, { id: changeID, input }) =>
      kabiro.review.update(changeID, actor, input),
    ),
  );

export const sendReviewRevision = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(feedbackDispatchInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.review.send(actor, id, input)));

// --- Runtime ---

export const startPersonalWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.runtime.startPersonal(actor, id)));

export const startTicketWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.runtime.startTicket(actor, id)));

export const stopRuntimeAttempt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.runtime.stop(actor, id)));

export const cancelChange = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.runtime.cancelChange(actor, id)));

export const getProjectLifecycle = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.runtime.projectLifecycle(actor, id)));

export const ensureStaging = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.runtime.ensureStaging(actor, id)));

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
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.workspaces.sources.get(id, actor)));

export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.workspaces.sources.ensure(id, actor)));

export const ensurePersonalSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.workspaces.sources.ensurePersonal(id, actor)));

export const ensureChangeSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.workspaces.sources.ensureChange(id, actor)));

export const listPersonalCodingSessions = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(
    withActor((kabiro, actor, id) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).listSessions(actor, id),
    ),
  );

export const getPersonalCodingView = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(personalViewInput)
  .handler(
    withActor((kabiro, actor, { workspaceId, options }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).view(actor, workspaceId, options),
    ),
  );

export const sendPersonalCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(personalCodingPromptInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).prompt(actor, id, input),
    ),
  );

export const replyPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(personalCodingFormReplyInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).replyForm(actor, id, input),
    ),
  );

export const cancelPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(personalCodingFormCancelInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).cancelForm(actor, id, input),
    ),
  );

export const stopPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewInput)
  .handler(
    withActor((kabiro, actor, { workspaceId, options }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).stop(actor, workspaceId, options),
    ),
  );

export const resetPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewInput)
  .handler(
    withActor((kabiro, actor, { workspaceId, options }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).reset(actor, workspaceId, options),
    ),
  );

export const undoPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(personalViewInput)
  .handler(
    withActor((kabiro, actor, { workspaceId, options }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).undoLast(actor, workspaceId, options),
    ),
  );

export const diffPersonalCodingFile = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAndInput(codingFilePath))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).diffFile(actor, id, input),
    ),
  );

export const discardPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(discardPersonalCodingInput)
  .handler(
    withActor((kabiro, actor, { workspaceId, path, options }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).discard(
        actor,
        workspaceId,
        path,
        options,
      ),
    ),
  );

export const shipPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(shipPersonalCodingInput)
  .handler(
    withActor((kabiro, actor, { workspaceId, input }) =>
      requirePersonalCoding(kabiro.workspaces.personalCoding).shipToReview(
        actor,
        workspaceId,
        input,
      ),
    ),
  );

// --- Environments ---

export const getEnvironment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAndInput(projectEnvironment))
  .handler(
    withActor((kabiro, actor, { id: projectID, input: environment }) =>
      kabiro.environments.get(projectID, actor, environment),
    ),
  );

const boundedEnvironmentWrite = environmentWrite.refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
  { message: "Environment settings are too large" },
);

const saveEnvironmentInput = schemaInput(
  z.strictObject({
    projectId: z.uuid(),
    environment: projectEnvironment,
    input: boundedEnvironmentWrite,
  }),
);

export const saveEnvironment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(saveEnvironmentInput)
  .handler(
    withActor((kabiro, actor, { projectId, environment, input }) =>
      kabiro.environments.save(projectId, actor, environment, input),
    ),
  );

// --- Releases ---

export const getProjectReleases = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.releases.view(actor, id)));

export const publishProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(publishRelease))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.releases.publish(actor, id, input)));

export const reconcileProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsInput)
  .handler(
    withActor((kabiro, actor, { projectId, id }) =>
      kabiro.releases.reconcile(actor, projectId, id),
    ),
  );

export const createReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(externalAccessInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.releases.createAccess(actor, id, input)),
  );

export const revokeReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsInput)
  .handler(
    withActor((kabiro, actor, { projectId, id }) =>
      kabiro.releases.revokeAccess(actor, projectId, id),
    ),
  );

export const rotateReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAndInput(z.uuid()))
  .handler(
    withActor((kabiro, actor, { projectId, id, input }) =>
      kabiro.releases.rotateAccess(actor, projectId, id, input),
    ),
  );

export const endProjectPublication = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsInput)
  .handler(
    withActor((kabiro, actor, { projectId, id }) => kabiro.releases.end(actor, projectId, id)),
  );

// --- System Topology ---

const systemTopologyInput = schemaInput(
  z.strictObject({
    projectId: z.uuid(),
    options: z.strictObject({ includeRepo: z.boolean().optional() }).optional(),
  }),
);

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(systemTopologyInput)
  .handler(
    withActor((kabiro, actor, { projectId, options }) =>
      kabiro.systemTopology.snapshot(actor, projectId, options),
    ),
  );
