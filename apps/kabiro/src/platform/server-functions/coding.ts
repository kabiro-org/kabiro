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
  withActor as fn,
  idInput as id,
  idAndInput as idWith,
  type KabiroFunctionContext,
  twoIdsInput as twoIds,
  twoIdsAndInput as twoIdsWith,
  schemaInput as v,
  writeMiddleware,
} from "./context";

const filePath = z.string().min(1).max(500);
const pcView = v(
  z.strictObject({ workspaceId: z.uuid(), options: personalCodingViewInput.optional() }),
);
const pcDiscard = v(
  z.strictObject({
    workspaceId: z.uuid(),
    path: filePath.nullish().transform((x) => x ?? undefined),
    options: personalCodingViewInput.optional(),
  }),
);
const pcShip = v(
  z.strictObject({ workspaceId: z.uuid(), input: personalCodingShipInput.optional() }),
);
const saveEnv = v(
  z.strictObject({
    projectId: z.uuid(),
    environment: projectEnvironment,
    input: environmentWrite.refine(
      (x) => new TextEncoder().encode(JSON.stringify(x)).byteLength <= 2_097_152,
      { message: "Environment settings are too large" },
    ),
  }),
);
const topologyIn = v(
  z.strictObject({
    projectId: z.uuid(),
    options: z.strictObject({ includeRepo: z.boolean().optional() }).optional(),
  }),
);
const pc = (svc: KabiroFunctionContext["workspaces"]["personalCoding"]) => {
  if (!svc) throw new CommandError("unavailable", "Personal coding agent is unavailable");
  return svc;
};
const pcOp = <K extends "view" | "stop" | "reset" | "undoLast">(
  svc: KabiroFunctionContext["workspaces"]["personalCoding"],
  m: K,
  a: string,
  d: { workspaceId: string; options?: Parameters<NonNullable<typeof svc>[K]>[2] },
) => pc(svc)[m](a, d.workspaceId, d.options);

// Delivery
export const getDelivery = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.delivery.view(a, d)));
export const getChangeDiff = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.delivery.diff(a, d)));
export const approveDelivery = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.delivery.approveView(a, d)));
export const retryCandidateReview = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(candidateReviewRetryInput))
  .handler(
    fn((kabiro, a, d) =>
      kabiro.delivery.retryStepView(a, d.id, d.input.commandId, {
        kind: "review",
        previousReviewID: d.input.reviewId,
      }),
    ),
  );
export const retryStagingPromotion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(promotionRetryInput))
  .handler(
    fn((kabiro, a, d) =>
      kabiro.delivery.retryStepView(a, d.id, d.input.commandId, {
        kind: "promotion",
        promotionID: d.input.promotionId,
      }),
    ),
  );
export const resumeVerification = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(verificationResumeInput))
  .handler(
    fn((kabiro, a, { id: cid, input: i }) =>
      kabiro.delivery.retryStepView(
        a,
        cid,
        i.commandId,
        "runtimeAttemptId" in i
          ? {
              kind: "bootstrap",
              verificationID: i.verificationId,
              runtimeAttemptID: i.runtimeAttemptId,
            }
          : { kind: "resume-checks" },
      ),
    ),
  );

// Review
export const getVisualReview = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.review.get(d, a)));
export const createReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(feedbackCreateInput))
  .handler(fn((kabiro, a, d) => kabiro.review.create(d.id, a, d.input)));
export const updateReviewFeedback = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(feedbackUpdateInput))
  .handler(fn((kabiro, a, d) => kabiro.review.update(d.id, a, d.input)));
export const sendReviewRevision = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(feedbackDispatchInput))
  .handler(fn((kabiro, a, d) => kabiro.review.send(a, d.id, d.input)));

// Runtime
export const startPersonalWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.runtime.startPersonal(a, d)));
export const startTicketWorkspace = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.runtime.startTicket(a, d)));
export const stopRuntimeAttempt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.runtime.stop(a, d)));
export const cancelChange = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.runtime.cancelChange(a, d)));
export const getProjectLifecycle = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.runtime.projectLifecycle(a, d)));
export const ensureStaging = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.runtime.ensureStaging(a, d)));

// Workspaces & Personal Coding
export const getWorkspaceSource = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.workspaces.sources.get(d, a)));
export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.workspaces.sources.ensure(d, a)));
export const ensurePersonalSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.workspaces.sources.ensurePersonal(d, a)));
export const ensureChangeSource = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.workspaces.sources.ensureChange(d, a)));
export const listPersonalCodingSessions = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => pc(kabiro.workspaces.personalCoding).listSessions(a, d)));
export const getPersonalCodingView = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(pcView)
  .handler(fn((kabiro, a, d) => pcOp(kabiro.workspaces.personalCoding, "view", a, d)));
export const sendPersonalCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(personalCodingPromptInput))
  .handler(fn((kabiro, a, d) => pc(kabiro.workspaces.personalCoding).prompt(a, d.id, d.input)));
export const replyPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(personalCodingFormReplyInput))
  .handler(fn((kabiro, a, d) => pc(kabiro.workspaces.personalCoding).replyForm(a, d.id, d.input)));
export const cancelPersonalCodingForm = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(personalCodingFormCancelInput))
  .handler(fn((kabiro, a, d) => pc(kabiro.workspaces.personalCoding).cancelForm(a, d.id, d.input)));
export const stopPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(pcView)
  .handler(fn((kabiro, a, d) => pcOp(kabiro.workspaces.personalCoding, "stop", a, d)));
export const resetPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(pcView)
  .handler(fn((kabiro, a, d) => pcOp(kabiro.workspaces.personalCoding, "reset", a, d)));
export const undoPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(pcView)
  .handler(fn((kabiro, a, d) => pcOp(kabiro.workspaces.personalCoding, "undoLast", a, d)));
export const diffPersonalCodingFile = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idWith(filePath))
  .handler(fn((kabiro, a, d) => pc(kabiro.workspaces.personalCoding).diffFile(a, d.id, d.input)));
export const discardPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(pcDiscard)
  .handler(
    fn((kabiro, a, d) =>
      pc(kabiro.workspaces.personalCoding).discard(a, d.workspaceId, d.path, d.options),
    ),
  );
export const shipPersonalCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(pcShip)
  .handler(
    fn((kabiro, a, d) =>
      pc(kabiro.workspaces.personalCoding).shipToReview(a, d.workspaceId, d.input),
    ),
  );

// Environments
export const getEnvironment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idWith(projectEnvironment))
  .handler(fn((kabiro, a, d) => kabiro.environments.get(d.id, a, d.input)));
export const saveEnvironment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(saveEnv)
  .handler(fn((kabiro, a, d) => kabiro.environments.save(d.projectId, a, d.environment, d.input)));

// Releases & System Topology
export const getProjectReleases = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(fn((kabiro, a, d) => kabiro.releases.view(a, d)));
export const publishProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(publishRelease))
  .handler(fn((kabiro, a, d) => kabiro.releases.publish(a, d.id, d.input)));
export const reconcileProjectRelease = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIds)
  .handler(fn((kabiro, a, d) => kabiro.releases.reconcile(a, d.projectId, d.id)));
export const createReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(externalAccessInput))
  .handler(fn((kabiro, a, d) => kabiro.releases.createAccess(a, d.id, d.input)));
export const revokeReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIds)
  .handler(fn((kabiro, a, d) => kabiro.releases.revokeAccess(a, d.projectId, d.id)));
export const rotateReleaseAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsWith(z.uuid()))
  .handler(fn((kabiro, a, d) => kabiro.releases.rotateAccess(a, d.projectId, d.id, d.input)));
export const endProjectPublication = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIds)
  .handler(fn((kabiro, a, d) => kabiro.releases.end(a, d.projectId, d.id)));
export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(topologyIn)
  .handler(fn((kabiro, a, d) => kabiro.systemTopology.snapshot(a, d.projectId, d.options)));
