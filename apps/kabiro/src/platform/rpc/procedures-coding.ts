import { z } from "zod";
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
  personalCodingDeleteInput,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingRenameInput,
  personalCodingRevertInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "../../coding/workspace/personal-coding";
import {
  idInput as id,
  idAndInput as idWith,
  procedure as p,
  twoIdsInput as twoIds,
  schemaInput as v,
} from "./server";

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

export const codingProcedures = {
  // Delivery
  getDelivery: p(id, (k, a, d) => k.delivery.view(a, d)),
  getChangeDiff: p(id, (k, a, d) => k.delivery.diff(a, d)),
  approveDelivery: p(id, (k, a, d) => k.delivery.approveView(a, d)),
  retryCandidateReview: p(idWith(candidateReviewRetryInput), (k, a, d) =>
    k.delivery.retryStepView(a, d.id, {
      kind: "review",
      previousReviewID: d.input.reviewId,
    }),
  ),
  resumeVerification: p(idWith(verificationResumeInput), (k, a, { id: cid, input: i }) =>
    k.delivery.retryStepView(a, cid, {
      kind: "bootstrap",
      verificationID: i.verificationId,
    }),
  ),

  // Review
  getVisualReview: p(id, (k, a, d) => k.review.get(d, a)),
  createReviewFeedback: p(idWith(feedbackCreateInput), (k, a, d) =>
    k.review.create(d.id, a, d.input),
  ),
  updateReviewFeedback: p(idWith(feedbackUpdateInput), (k, a, d) =>
    k.review.update(d.id, a, d.input),
  ),
  sendReviewRevision: p(idWith(feedbackDispatchInput), (k, a, d) =>
    k.review.send(a, d.id, d.input),
  ),

  // Runtime
  startPersonalWorkspace: p(id, (k, a, d) => k.runtime.start(d, a)),
  startTicketWorkspace: p(id, (k, a, d) => k.runtime.startTicket(a, d)),
  getProjectLifecycle: p(id, (k, a, d) => k.projectLifecycle(a, d)),
  ensureStaging: p(id, (k, a, d) => k.runtime.ensureStaging(d, a)),

  // Workspaces & Personal Coding
  getWorkspaceSource: p(id, (k, a, d) => k.workspaces.sources.get(d, a)),
  ensureWorkspaceSource: p(id, (k, a, d) => k.workspaces.sources.ensure(d, a)),
  ensurePersonalSource: p(id, (k, a, d) => k.workspaces.sources.ensurePersonal(d, a)),
  ensureChangeSource: p(id, (k, a, d) => k.workspaces.sources.ensureChange(d, a)),
  listPersonalCodingSessions: p(id, (k, a, d) => k.workspaces.personalCoding.listSessions(a, d)),
  getPersonalCodingView: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.view(a, d.workspaceId, d.options),
  ),
  sendPersonalCodingPrompt: p(idWith(personalCodingPromptInput), (k, a, d) =>
    k.workspaces.personalCoding.prompt(a, d.id, d.input),
  ),
  replyPersonalCodingForm: p(idWith(personalCodingFormReplyInput), (k, a, d) =>
    k.workspaces.personalCoding.replyForm(a, d.id, d.input),
  ),
  cancelPersonalCodingForm: p(idWith(personalCodingFormCancelInput), (k, a, d) =>
    k.workspaces.personalCoding.cancelForm(a, d.id, d.input),
  ),
  stopPersonalCoding: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.stop(a, d.workspaceId, d.options),
  ),
  resetPersonalCoding: p(id, (k, a, d) => k.workspaces.personalCoding.reset(a, d)),
  undoPersonalCoding: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.undoLast(a, d.workspaceId, d.options),
  ),
  revertPersonalCoding: p(idWith(personalCodingRevertInput), (k, a, d) =>
    k.workspaces.personalCoding.revertToMessage(a, d.id, d.input),
  ),
  renamePersonalCodingSession: p(idWith(personalCodingRenameInput), (k, a, d) =>
    k.workspaces.personalCoding.renameSession(a, d.id, d.input),
  ),
  deletePersonalCodingSession: p(idWith(personalCodingDeleteInput), (k, a, d) =>
    k.workspaces.personalCoding.deleteSession(a, d.id, d.input),
  ),
  compactPersonalCodingSession: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.compactSession(a, d.workspaceId, d.options),
  ),
  diffPersonalCodingFile: p(idWith(filePath), (k, a, d) =>
    k.workspaces.personalCoding.diffFile(a, d.id, d.input),
  ),
  discardPersonalCoding: p(pcDiscard, (k, a, d) =>
    k.workspaces.personalCoding.discard(a, d.workspaceId, d.path, d.options),
  ),
  shipPersonalCoding: p(pcShip, (k, a, d) =>
    k.workspaces.personalCoding.shipToReview(a, d.workspaceId, d.input),
  ),

  // Environments
  getEnvironment: p(idWith(projectEnvironment), (k, a, d) => k.environments.get(d.id, a, d.input)),
  saveEnvironment: p(saveEnv, (k, a, d) =>
    k.environments.save(d.projectId, a, d.environment, d.input),
  ),

  // Releases & System Topology
  getProjectReleases: p(id, (k, a, d) => k.releases.view(a, d)),
  publishProjectRelease: p(idWith(publishRelease), (k, a, d) =>
    k.releases.publish(a, d.id, d.input),
  ),
  reconcileProjectRelease: p(twoIds, (k, a, d) => k.releases.reconcile(a, d.projectId, d.id)),
  createReleaseAccess: p(idWith(externalAccessInput), (k, a, d) =>
    k.releases.createAccess(a, d.id, d.input),
  ),
  revokeReleaseAccess: p(twoIds, (k, a, d) => k.releases.revokeAccess(a, d.projectId, d.id)),
  rotateReleaseAccess: p(twoIds, (k, a, d) => k.releases.rotateAccess(a, d.projectId, d.id)),
  endProjectPublication: p(twoIds, (k, a, d) => k.releases.end(a, d.projectId, d.id)),
  getProjectSystemTopology: p(topologyIn, (k, a, d) =>
    k.systemTopology.snapshot(a, d.projectId, d.options),
  ),
} as const;
