import { and, desc, eq } from "drizzle-orm";
import { operation, project, projectAgent, projectRelease } from "#db/schema";
import {
  canApproveDeployTarget,
  type DeployPromotionView,
  type DeployTargetView,
  type StoredPromotionPayload,
} from "#domain/project/deploy-targets";
import { CommandError } from "../command-error";
import { buildRunnerRequest, settleApplyOutcome, settlePlanOutcome } from "./controller-execution";
import { createSynthesizedPreview } from "./controller-plan-preview";
import {
  type DeployTargetsContext,
  PROMOTION_KIND,
  parsePromotionPayload,
  parseTargetPayload,
  repositoryNameFromURL,
  requireSystemAuthority,
  resolveCloneURL,
  TARGET_KIND,
  toPromotionView,
  toTargetView,
} from "./controller-views";
import type { DeployRunnerRequest } from "./pulumi-runner";

async function inspectRepoForPulumi(
  ctx: DeployTargetsContext,
  repositoryUrl: string | null | undefined,
  workingDir: string,
  hasRelease: boolean,
  initialCommitSha: string,
): Promise<{ commitSha: string; hasPulumiProgram: boolean }> {
  let commitSha = initialCommitSha;
  if (!ctx.forge || !ctx.forgeOwner || !repositoryUrl) {
    return { commitSha, hasPulumiProgram: false };
  }
  const repoName = repositoryNameFromURL(repositoryUrl);
  if (!repoName) return { commitSha, hasPulumiProgram: false };
  try {
    const repository = { owner: ctx.forgeOwner, name: repoName };
    const branch = await ctx.forge.getDefaultBranch(repository);
    if (!hasRelease) commitSha = branch.headSha;
    const pulumiYaml = await ctx.forge.getOptionalFile(
      repository,
      `${workingDir}/Pulumi.yaml`,
      commitSha,
    );
    return { commitSha, hasPulumiProgram: Boolean(pulumiYaml) };
  } catch {
    return { commitSha, hasPulumiProgram: false };
  }
}

async function loadActiveTargetRow(ctx: DeployTargetsContext, projectID: string, targetID: string) {
  const [targetRow] = await ctx.database.db
    .select()
    .from(operation)
    .where(
      and(
        eq(operation.id, targetID),
        eq(operation.kind, TARGET_KIND),
        eq(operation.scopeId, projectID),
        eq(operation.state, "active"),
      ),
    )
    .limit(1);
  if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
  return {
    targetRow,
    target: toTargetView(targetRow),
    rawTargetPayload: parseTargetPayload(targetRow.payload),
  };
}

async function loadPromotionRow(
  ctx: DeployTargetsContext,
  projectID: string,
  promotionID: string,
  notFoundMessage: string,
) {
  const [promoRow] = await ctx.database.db
    .select()
    .from(operation)
    .where(
      and(
        eq(operation.id, promotionID),
        eq(operation.kind, PROMOTION_KIND),
        eq(operation.scopeId, projectID),
      ),
    )
    .limit(1);
  if (!promoRow) throw new CommandError("not-found", notFoundMessage);
  return promoRow;
}

async function runOrStartPlan(
  ctx: DeployTargetsContext,
  promoId: string,
  target: DeployTargetView,
  initialPayload: StoredPromotionPayload,
  fallbackRow: typeof operation.$inferSelect,
  request: DeployRunnerRequest,
): Promise<DeployPromotionView> {
  if (ctx.runner.start) {
    const started = await ctx.runner.start(request);
    if (started.status === "started") {
      const [runningRow] = await ctx.database.db
        .update(operation)
        .set({
          payload: {
            ...initialPayload,
            executionMode: started.executionMode,
            runnerHandle: started.handle,
          },
          updatedAt: new Date(),
        })
        .where(eq(operation.id, promoId))
        .returning();
      return toPromotionView(runningRow ?? fallbackRow);
    }
    return settlePlanOutcome(ctx, promoId, target, initialPayload, started);
  }
  const runResult = await ctx.runner.execute(request);
  return settlePlanOutcome(ctx, promoId, target, initialPayload, runResult);
}

export async function planDeployPromotion(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
  releaseID?: string | undefined,
): Promise<DeployPromotionView> {
  await requireSystemAuthority(ctx, userID, projectID);
  const { target, rawTargetPayload } = await loadActiveTargetRow(ctx, projectID, targetID);

  const [[proj], releaseRows, studioAgents] = await Promise.all([
    ctx.database.db
      .select({ slug: project.slug, name: project.name, repositoryUrl: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1),
    releaseID
      ? ctx.database.db
          .select()
          .from(projectRelease)
          .where(and(eq(projectRelease.id, releaseID), eq(projectRelease.projectId, projectID)))
          .limit(1)
      : ctx.database.db
          .select()
          .from(projectRelease)
          .where(
            and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
          )
          .orderBy(desc(projectRelease.publishedAt))
          .limit(1),
    ctx.database.db
      .select({ slug: projectAgent.slug, name: projectAgent.name })
      .from(projectAgent)
      .where(eq(projectAgent.projectId, projectID)),
  ]);

  const rel = releaseRows[0];
  const releaseVersion = rel?.version ?? "0.0.0-head";
  const { commitSha, hasPulumiProgram } = await inspectRepoForPulumi(
    ctx,
    proj?.repositoryUrl,
    target.workingDir,
    Boolean(rel),
    rel?.commitSha ?? "head",
  );

  const cloneUrl = resolveCloneURL(proj?.repositoryUrl, ctx.forgeTransportOrigin);
  const shouldRunIsolatedPulumi =
    ctx.runner.configured && (hasPulumiProgram || (!ctx.forge && Boolean(cloneUrl)));

  if (!shouldRunIsolatedPulumi) {
    return createSynthesizedPreview(ctx, {
      userID,
      projectID,
      projectSlug: proj?.slug ?? "app",
      target,
      releaseId: rel?.id ?? null,
      releaseVersion,
      commitSha,
      hasPulumiProgram,
      studioAgents,
    });
  }

  const promoId = crypto.randomUUID();
  const startedAt = new Date();
  const initialPayload: StoredPromotionPayload = {
    targetId: target.id,
    releaseId: rel?.id ?? null,
    releaseVersion,
    commitSha,
    executionMode: ctx.runner.mode === "disabled" ? "preview" : ctx.runner.mode,
    planHash: null,
    plan: null,
    plannedBy: userID,
    approvedBy: null,
    approvedAt: null,
    runnerHandle: null,
  };

  const [insertedRow] = await ctx.database.db
    .insert(operation)
    .values({
      id: promoId,
      kind: PROMOTION_KIND,
      scopeType: "project",
      scopeId: projectID,
      idempotencyKey: `${PROMOTION_KIND}:${target.id}:${promoId}`,
      state: "planning",
      payload: initialPayload,
      result: { summaryMessage: "Running Pulumi preview in isolated runner…" },
      createdBy: userID,
      createdAt: startedAt,
      updatedAt: startedAt,
    })
    .returning();

  const request = await buildRunnerRequest(ctx, {
    mode: "plan",
    promotionId: promoId,
    projectID,
    userID,
    projectSlug: proj?.slug ?? "app",
    repositoryUrl: proj?.repositoryUrl,
    target,
    secretRevisionId: rawTargetPayload.secretRevisionId,
    commitSha,
    releaseVersion,
    rawArtifacts: rel?.artifacts,
  });

  return runOrStartPlan(
    ctx,
    promoId,
    target,
    initialPayload,
    insertedRow as typeof operation.$inferSelect,
    request,
  );
}

function assertApprovablePromotion(
  ctx: DeployTargetsContext,
  promoRow: typeof operation.$inferSelect,
  promoPayload: StoredPromotionPayload,
  expectedPlanHash: string,
) {
  if (promoRow.state !== "plan_ready") {
    throw new CommandError("conflict", "Only a ready deployment plan can be approved.");
  }
  if (!promoPayload.planHash || promoPayload.planHash !== expectedPlanHash) {
    throw new CommandError(
      "conflict",
      "Deployment plan hash mismatch. Refresh the plan before approving.",
    );
  }
  if (promoPayload.plan?.engine !== "pulumi" || promoPayload.executionMode === "preview") {
    throw new CommandError(
      "unavailable",
      "This is a dry-run preview estimate and cannot be applied. Add Pulumi infrastructure files in the repository and enable the Pulumi runner to deploy live.",
    );
  }
  if (!ctx.runner.configured) {
    throw new CommandError(
      "unavailable",
      "No live Pulumi deployment runner is configured on this installation.",
    );
  }
}

export async function approveAndApplyPromotion(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  promotionID: string,
  expectedPlanHash: string,
): Promise<{ target: DeployTargetView; promotion: DeployPromotionView }> {
  const access = await requireSystemAuthority(ctx, userID, projectID);
  const promoRow = await loadPromotionRow(
    ctx,
    projectID,
    promotionID,
    "Deployment plan not found.",
  );
  const promoPayload = parsePromotionPayload(promoRow.payload);
  assertApprovablePromotion(ctx, promoRow, promoPayload, expectedPlanHash);

  const { targetRow, target, rawTargetPayload } = await loadActiveTargetRow(
    ctx,
    projectID,
    promoPayload.targetId,
  );
  if (!canApproveDeployTarget(target.environment, access)) {
    throw new CommandError(
      "forbidden",
      "Project Manager approval is required to deploy to production.",
    );
  }

  const now = new Date();
  const approvedPayload: StoredPromotionPayload = {
    ...promoPayload,
    approvedBy: userID,
    approvedAt: now.toISOString(),
    runnerHandle: null,
  };
  const [applyingRow] = await ctx.database.db
    .update(operation)
    .set({
      state: "applying",
      payload: approvedPayload,
      result: { summaryMessage: `Applying v${promoPayload.releaseVersion} to ${target.name}…` },
      updatedAt: now,
    })
    .where(eq(operation.id, promoRow.id))
    .returning();

  const [[proj], relRows] = await Promise.all([
    ctx.database.db
      .select({ slug: project.slug, repositoryUrl: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1),
    promoPayload.releaseId
      ? ctx.database.db
          .select({ artifacts: projectRelease.artifacts })
          .from(projectRelease)
          .where(eq(projectRelease.id, promoPayload.releaseId))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const request = await buildRunnerRequest(ctx, {
    mode: "apply",
    promotionId: promoRow.id,
    projectID,
    userID,
    projectSlug: proj?.slug ?? "app",
    repositoryUrl: proj?.repositoryUrl,
    target,
    secretRevisionId: rawTargetPayload.secretRevisionId,
    commitSha: promoPayload.commitSha,
    releaseVersion: promoPayload.releaseVersion,
    rawArtifacts: relRows[0]?.artifacts,
  });

  if (ctx.runner.start) {
    const started = await ctx.runner.start(request);
    if (started.status === "started") {
      const [runningRow] = await ctx.database.db
        .update(operation)
        .set({
          payload: {
            ...approvedPayload,
            executionMode: started.executionMode,
            runnerHandle: started.handle,
          },
          updatedAt: new Date(),
        })
        .where(eq(operation.id, promoRow.id))
        .returning();
      return {
        target,
        promotion: toPromotionView(runningRow ?? (applyingRow as typeof operation.$inferSelect)),
      };
    }
    return settleApplyOutcome(ctx, promoRow.id, targetRow.id, target, approvedPayload, started);
  }

  const applyResult = await ctx.runner.execute(request);
  return settleApplyOutcome(ctx, promoRow.id, targetRow.id, target, approvedPayload, applyResult);
}

export async function cancelDeployPromotion(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  promotionID: string,
): Promise<DeployPromotionView> {
  await requireSystemAuthority(ctx, userID, projectID);
  const promoRow = await loadPromotionRow(
    ctx,
    projectID,
    promotionID,
    "Deployment promotion not found.",
  );
  if (promoRow.state === "applying") {
    throw new CommandError(
      "conflict",
      "Cannot cancel an active deployment while live infrastructure is being updated. Wait for completion or refresh state.",
    );
  }
  if (promoRow.state !== "planning" && promoRow.state !== "plan_ready") {
    return toPromotionView(promoRow);
  }
  const now = new Date();
  const [updated] = await ctx.database.db
    .update(operation)
    .set({
      state: "cancelled",
      result: { summaryMessage: "Deployment plan cancelled before apply." },
      completedAt: now,
      updatedAt: now,
    })
    .where(eq(operation.id, promoRow.id))
    .returning();
  if (!updated) throw new CommandError("conflict", "Failed to cancel deployment plan.");
  return toPromotionView(updated);
}

export async function reconcileDeployPromotion(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  promotionID: string,
): Promise<DeployPromotionView> {
  await requireSystemAuthority(ctx, userID, projectID);
  const promoRow = await loadPromotionRow(ctx, projectID, promotionID, "Promotion not found.");
  const payload = parsePromotionPayload(promoRow.payload);
  return planDeployPromotion(
    ctx,
    userID,
    projectID,
    payload.targetId,
    payload.releaseId ?? undefined,
  );
}
