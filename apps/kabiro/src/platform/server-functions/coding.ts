import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { promotionRetryInput } from "#domain/change";
import {
  environmentWrite,
  externalAccessInput,
  type ProjectEnvironment,
  projectEnvironment,
  publishRelease,
} from "#domain/project";
import {
  candidateReviewRetryInput,
  type feedbackCreateInput,
  type feedbackDispatchInput,
  type feedbackUpdateInput,
  verificationResumeInput,
} from "#domain/review";
import {
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "../../coding/workspace/personal-coding";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

const idArg = (args: [id: string]) => args;
const uuid = (value: string) => z.uuid().parse(value);
const parsePersonalView = (options?: z.input<typeof personalCodingViewInput>) =>
  options ? personalCodingViewInput.parse(options) : undefined;

// --- Delivery ---

export const getDelivery = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) => context.delivery.get(context.actorID, uuid(changeID))),
  );

export const approveDelivery = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) => context.delivery.approve(context.actorID, uuid(changeID))),
  );

export const retryCandidateReview = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof candidateReviewRetryInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.delivery.retryReview(
        context.actorID,
        uuid(changeID),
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
        uuid(changeID),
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
        uuid(changeID),
        verificationResumeInput.parse(input),
      ),
    ),
  );

// --- Review ---

export const getVisualReview = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) => context.review.get(context.actorID, uuid(changeID))),
  );

export const createReviewFeedback = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof feedbackCreateInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) => context.review.create(context.actorID, uuid(changeID), input)),
  );

export const updateReviewFeedback = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof feedbackUpdateInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) => context.review.update(context.actorID, uuid(changeID), input)),
  );

export const sendReviewRevision = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof feedbackDispatchInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) => context.review.send(context.actorID, uuid(changeID), input)),
  );

// --- Runtime ---

export const startPersonalWorkspace = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) => context.runtime.startPersonal(context.actorID, uuid(projectID))),
  );

export const startTicketWorkspace = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) => context.runtime.startTicket(context.actorID, uuid(changeID))),
  );

export const stopRuntimeAttempt = createServerFn({ method: "POST" })
  .validator((args: [attemptID: string]) => args)
  .handler(async ({ data: [attemptID] }) =>
    kabiroWrite((context) => context.runtime.stop(context.actorID, uuid(attemptID))),
  );

export const cancelChange = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) => context.runtime.cancelChange(context.actorID, uuid(changeID))),
  );

export const getProjectLifecycle = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.runtime.projectLifecycle(context.actorID, uuid(projectID))),
  );

export const ensureStaging = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) => context.runtime.ensureStaging(context.actorID, uuid(projectID))),
  );

// --- Workspaces & Personal Coding ---

export const getWorkspaceSource = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) => context.workspaces.getSource(context.actorID, uuid(workspaceID))),
  );

export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroWrite((context) => context.workspaces.ensureSource(context.actorID, uuid(workspaceID))),
  );

export const ensurePersonalSource = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensurePersonalSource(context.actorID, uuid(projectID)),
    ),
  );

export const ensureChangeSource = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureChangeSource(context.actorID, uuid(changeID)),
    ),
  );

export const listPersonalCodingSessions = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) =>
      context.workspaces.listPersonalCodingSessions(context.actorID, uuid(workspaceID)),
    ),
  );

export const getPersonalCodingView = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroRead((context) =>
      context.workspaces.personalCodingView(
        context.actorID,
        uuid(workspaceID),
        parsePersonalView(options),
      ),
    ),
  );

export const sendPersonalCodingPrompt = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, input: unknown]) => args)
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.sendPersonalCodingPrompt(
        context.actorID,
        uuid(workspaceID),
        personalCodingPromptInput.parse(input),
      ),
    ),
  );

export const replyPersonalCodingForm = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, input: z.input<typeof personalCodingFormReplyInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.replyPersonalCodingForm(
        context.actorID,
        uuid(workspaceID),
        personalCodingFormReplyInput.parse(input),
      ),
    ),
  );

export const cancelPersonalCodingForm = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, input: z.input<typeof personalCodingFormCancelInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.cancelPersonalCodingForm(
        context.actorID,
        uuid(workspaceID),
        personalCodingFormCancelInput.parse(input),
      ),
    ),
  );

export const stopPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.stopPersonalCoding(
        context.actorID,
        uuid(workspaceID),
        parsePersonalView(options),
      ),
    ),
  );

export const resetPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.resetPersonalCoding(
        context.actorID,
        uuid(workspaceID),
        parsePersonalView(options),
      ),
    ),
  );

export const undoPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.undoPersonalCoding(
        context.actorID,
        uuid(workspaceID),
        parsePersonalView(options),
      ),
    ),
  );

export const diffPersonalCodingFile = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, path: string]) => args)
  .handler(async ({ data: [workspaceID, path] }) =>
    kabiroRead((context) =>
      context.workspaces.diffPersonalCodingFile(
        context.actorID,
        uuid(workspaceID),
        z.string().min(1).max(500).parse(path),
      ),
    ),
  );

export const discardPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        workspaceID: string,
        path?: string | undefined,
        options?: z.input<typeof personalCodingViewInput>,
      ],
    ) => args,
  )
  .handler(async ({ data: [workspaceID, path, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.discardPersonalCoding(
        context.actorID,
        uuid(workspaceID),
        path ? z.string().min(1).max(500).parse(path) : undefined,
        parsePersonalView(options),
      ),
    ),
  );

export const shipPersonalCoding = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, input?: z.input<typeof personalCodingShipInput>]) => args)
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.shipPersonalCoding(
        context.actorID,
        uuid(workspaceID),
        input ? personalCodingShipInput.parse(input) : undefined,
      ),
    ),
  );

// --- Environments ---

export const getEnvironment = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, environment: ProjectEnvironment]) => args)
  .handler(async ({ data: [projectID, environment] }) =>
    kabiroRead((context) =>
      context.environments.get(
        uuid(projectID),
        context.actorID,
        projectEnvironment.parse(environment),
      ),
    ),
  );

const boundedEnvironmentWrite = environmentWrite.refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
  { message: "Environment settings are too large" },
);

export const saveEnvironment = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        projectID: string,
        environment: ProjectEnvironment,
        input: z.input<typeof environmentWrite>,
      ],
    ) => args,
  )
  .handler(async ({ data: [projectID, environment, input] }) =>
    kabiroFreshWrite((context) =>
      context.environments.save(
        uuid(projectID),
        context.actorID,
        projectEnvironment.parse(environment),
        boundedEnvironmentWrite.parse(input),
      ),
    ),
  );

// --- Releases ---

export const getProjectReleases = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.releases.view(context.actorID, uuid(projectID))),
  );

export const publishProjectRelease = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof publishRelease>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.releases.publish(context.actorID, uuid(projectID), publishRelease.parse(input)),
    ),
  );

export const reconcileProjectRelease = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) =>
      context.releases.reconcile(context.actorID, uuid(projectID), uuid(id)),
    ),
  );

export const createReleaseAccess = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof externalAccessInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.releases.createAccess(
        context.actorID,
        uuid(projectID),
        externalAccessInput.parse(input),
      ),
    ),
  );

export const revokeReleaseAccess = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroFreshWrite((context) =>
      context.releases.revokeAccess(context.actorID, uuid(projectID), uuid(id)),
    ),
  );

export const rotateReleaseAccess = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string, commandID: string]) => args)
  .handler(async ({ data: [projectID, id, commandID] }) =>
    kabiroFreshWrite((context) =>
      context.releases.rotateAccess(context.actorID, uuid(projectID), uuid(id), uuid(commandID)),
    ),
  );

export const endProjectPublication = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) => context.releases.end(context.actorID, uuid(projectID), uuid(id))),
  );

// --- System Topology ---

const systemTopologyOptionsSchema = z
  .object({ includeRepo: z.boolean().optional() })
  .strict()
  .optional();

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, options?: { includeRepo?: boolean }]) => args)
  .handler(async ({ data: [projectID, options] }) =>
    kabiroRead((context) =>
      context.systemTopology.snapshot(
        context.actorID,
        uuid(projectID),
        systemTopologyOptionsSchema.parse(options),
      ),
    ),
  );

registerSharedReads(
  getDelivery,
  getVisualReview,
  getProjectLifecycle,
  getWorkspaceSource,
  listPersonalCodingSessions,
  getPersonalCodingView,
  getEnvironment,
  getProjectReleases,
  getProjectSystemTopology,
);
