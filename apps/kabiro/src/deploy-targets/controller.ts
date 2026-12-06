import type {
  DeployTargetSaveInput,
  DeployTargetVerifyDraftInput,
} from "#domain/project/deploy-targets";
import { recoverActivePromotions } from "./controller-execution";
import {
  approveAndApplyPromotion,
  cancelDeployPromotion,
  planDeployPromotion,
  reconcileDeployPromotion,
} from "./controller-promotions";
import {
  listTargetsAndPromotions,
  removeDeployTarget,
  saveDeployTarget,
  scaffoldTargetInfra,
  testTargetConnection,
  verifyDraftTargetConnection,
} from "./controller-targets";
import type { DeployTargetsContext, DeployTargetsControllerDeps } from "./controller-views";
import { createKabiroDeployOidcIssuer } from "./oidc";
import { createOpenBaoDeployTargetSecrets } from "./openbao";
import { createPulumiDeployRunner } from "./pulumi-runner";

export function createDeployTargetsController(dependencies: DeployTargetsControllerDeps) {
  const ctx: DeployTargetsContext = {
    database: dependencies.database,
    forge: dependencies.forge,
    forgeOwner: dependencies.forgeOwner,
    forgeTransportOrigin: dependencies.forgeTransportOrigin,
    forgePublicOrigin: dependencies.forgePublicOrigin,
    kabiroOrigin: dependencies.kabiroOrigin,
    runtimeSecret: dependencies.runtimeSecret,
    secrets: dependencies.secrets ?? createOpenBaoDeployTargetSecrets(),
    runner:
      dependencies.runner ??
      createPulumiDeployRunner({ runtimeSecret: dependencies.runtimeSecret ?? "" }),
    oidcIssuer:
      dependencies.oidcIssuer ??
      (dependencies.kabiroOrigin
        ? createKabiroDeployOidcIssuer({ kabiroOrigin: dependencies.kabiroOrigin })
        : undefined),
    doFetch: dependencies.fetchImpl ?? fetch,
    ensureDefaultOtelHook: dependencies.ensureDefaultOtelHook,
    resolveRegistryPullCredential: dependencies.resolveRegistryPullCredential,
    lastProjectPollAt: new Map<string, number>(),
  };

  return {
    recover: () => recoverActivePromotions(ctx),
    list: (userID: string, projectID: string) => listTargetsAndPromotions(ctx, userID, projectID),
    save: (userID: string, projectID: string, rawInput: DeployTargetSaveInput) =>
      saveDeployTarget(ctx, userID, projectID, rawInput),
    remove: (userID: string, projectID: string, targetID: string) =>
      removeDeployTarget(ctx, userID, projectID, targetID),
    scaffoldInfra: (userID: string, projectID: string, targetID: string) =>
      scaffoldTargetInfra(ctx, userID, projectID, targetID),
    plan: (userID: string, projectID: string, targetID: string, releaseID?: string | undefined) =>
      planDeployPromotion(ctx, userID, projectID, targetID, releaseID),
    approveAndApply: (
      userID: string,
      projectID: string,
      promotionID: string,
      expectedPlanHash: string,
    ) => approveAndApplyPromotion(ctx, userID, projectID, promotionID, expectedPlanHash),
    cancelPromotion: (userID: string, projectID: string, promotionID: string) =>
      cancelDeployPromotion(ctx, userID, projectID, promotionID),
    reconcile: (userID: string, projectID: string, promotionID: string) =>
      reconcileDeployPromotion(ctx, userID, projectID, promotionID),
    testConnection: (userID: string, projectID: string, targetID: string) =>
      testTargetConnection(ctx, userID, projectID, targetID),
    verifyDraft: (userID: string, projectID: string, rawInput: DeployTargetVerifyDraftInput) =>
      verifyDraftTargetConnection(ctx, userID, projectID, rawInput),
  };
}
