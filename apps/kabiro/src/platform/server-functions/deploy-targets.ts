import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type {
  DeployTargetSaveInput,
  DeployTargetVerifyDraftInput,
} from "#domain/project/deploy-targets";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const listProjectDeployTargets = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.deployTargets.list(context.actorID, z.uuid().parse(projectID))),
  );

export const saveProjectDeployTarget = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: DeployTargetSaveInput]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.deployTargets.save(context.actorID, z.uuid().parse(projectID), input),
    ),
  );

export const deleteProjectDeployTarget = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, targetID: string]) => args)
  .handler(async ({ data: [projectID, targetID] }) =>
    kabiroFreshWrite((context) =>
      context.deployTargets.remove(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(targetID),
      ),
    ),
  );

export const planProjectDeployPromotion = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, targetID: string, releaseID?: string]) => args)
  .handler(async ({ data: [projectID, targetID, releaseID] }) =>
    kabiroWrite((context) =>
      context.deployTargets.plan(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(targetID),
        releaseID ? z.uuid().parse(releaseID) : undefined,
      ),
    ),
  );

export const approveAndApplyDeployPromotion = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, promotionID: string, expectedPlanHash: string]) => args)
  .handler(async ({ data: [projectID, promotionID, expectedPlanHash] }) =>
    kabiroFreshWrite((context) =>
      context.deployTargets.approveAndApply(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(promotionID),
        z.string().min(16).max(128).parse(expectedPlanHash),
      ),
    ),
  );

export const cancelDeployPromotion = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, promotionID: string]) => args)
  .handler(async ({ data: [projectID, promotionID] }) =>
    kabiroWrite((context) =>
      context.deployTargets.cancelPromotion(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(promotionID),
      ),
    ),
  );

export const reconcileDeployPromotion = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, promotionID: string]) => args)
  .handler(async ({ data: [projectID, promotionID] }) =>
    kabiroWrite((context) =>
      context.deployTargets.reconcile(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(promotionID),
      ),
    ),
  );

export const scaffoldDeployTargetInfra = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, targetID: string]) => args)
  .handler(async ({ data: [projectID, targetID] }) =>
    kabiroWrite((context) =>
      context.deployTargets.scaffoldInfra(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(targetID),
      ),
    ),
  );

export const testDeployTargetConnection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, targetID: string]) => args)
  .handler(async ({ data: [projectID, targetID] }) =>
    kabiroWrite((context) =>
      context.deployTargets.testConnection(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(targetID),
      ),
    ),
  );

export const verifyDeployTargetDraft = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: DeployTargetVerifyDraftInput]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.deployTargets.verifyDraft(context.actorID, z.uuid().parse(projectID), input),
    ),
  );

registerSharedReads(listProjectDeployTargets);
