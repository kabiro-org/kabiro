import { and, desc, eq, inArray } from "drizzle-orm";
import { deployPromotion, deployTarget, projectAgent, projectRelease } from "#db/schema";
import {
  canApproveDeployTarget,
  type DeployPlanResource,
  type DeployPromotionState,
  type DeployPromotionView,
  type DeployTargetView,
  deployPlanDiffSchema,
  type StoredPromotionPayload,
  storedPromotionPayloadSchema,
  storedPromotionResultSchema,
  summarizeDeployPlan,
} from "#domain/deploy-targets";
import { releasePackageOwner } from "#domain/project";
import { CommandError } from "../../shared/command-error";
import {
  computeDeployPlanHash,
  type DeployTargetsContext,
  loadActiveTargetRow,
  loadProjectMeta,
  loadTargetCredentials,
  mintOidcTokenIfNeeded,
  parsePromotionPayload,
  parseTargetPayload,
  repositoryNameFromURL,
  requireSystemAuthority,
  resolveCloneURL,
  resolveProjectOtelCredentials,
  resolveRegistryHost,
  resolveReleaseArtifacts,
  toPromotionView,
  toTargetView,
} from "./controller-views";
import { buildFallbackStackOutputs, collectCredentialSecrets } from "./pulumi-env";
import type { DeployRunnerRequest, DeployRunnerResult } from "./pulumi-runner";

function isActivePromotionUniqueViolation(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const pg = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (
      pg.code === "23505" &&
      (pg.constraint_name === "deploy_promotion_active_key_key" ||
        pg.constraint === "deploy_promotion_active_key_key")
    )
      return true;
    current = pg.cause;
  }
  return false;
}

const PROVIDER_SYNTHETIC_RESOURCE: Record<DeployTargetView["provider"], string> = {
  kubernetes: "kubernetes:apps/v1:Deployment",
  cloudflare: "cloudflare:index:WorkerScript",
  aws: "aws:ecs:Service",
  gcp: "gcp:cloudrunv2:Service",
  azure: "azure-native:app:ContainerApp",
  hetzner: "hcloud:index:Server",
};

async function createSynthesizedPreview(
  ctx: DeployTargetsContext,
  input: {
    userID: string;
    projectID: string;
    projectSlug: string;
    target: DeployTargetView;
    releaseId: string | null;
    releaseVersion: string;
    commitSha: string;
    hasPulumiProgram: boolean;
    studioAgents: ReadonlyArray<{ slug: string; name: string }>;
  },
): Promise<DeployPromotionView> {
  const action: "create" | "update" = input.target.lastReleaseVersion ? "update" : "create";
  const providerPrefix = PROVIDER_SYNTHETIC_RESOURCE[input.target.provider];
  const resources: DeployPlanResource[] = [
    {
      urn: `urn:pulumi:${input.target.stackName}::${input.projectSlug}::${providerPrefix}::app`,
      type: providerPrefix,
      name: input.projectSlug,
      action,
      detail: `${input.target.provider} (${input.target.environment}) · v${input.releaseVersion}`,
    },
    ...input.studioAgents.map((a) => ({
      urn: `urn:pulumi:${input.target.stackName}::${input.projectSlug}::mastra:Agent::${a.slug}`,
      type: "mastra:Agent",
      name: a.name,
      action,
      detail: "OTLP telemetry wired via KABIRO_OTEL_ENDPOINT",
    })),
  ];

  const plan = deployPlanDiffSchema.parse({
    engine: "synthesized",
    refreshed: false,
    driftDetected: false,
    resources,
    summary: summarizeDeployPlan(resources),
    outputs: buildFallbackStackOutputs(input.target, input.releaseVersion),
    urls: [],
  });

  const planHash = computeDeployPlanHash({
    targetId: input.target.id,
    releaseVersion: input.releaseVersion,
    commitSha: input.commitSha,
    plan,
  });

  const now = new Date();
  const payload: StoredPromotionPayload = {
    targetId: input.target.id,
    releaseId: input.releaseId,
    releaseVersion: input.releaseVersion,
    commitSha: input.commitSha,
    executionMode: "preview",
    planHash,
    plan,
    plannedBy: input.userID,
    approvedBy: null,
    approvedAt: null,
    runnerHandle: null,
  };

  let created: typeof deployPromotion.$inferSelect | undefined;
  try {
    [created] = await ctx.database.db
      .insert(deployPromotion)
      .values({
        id: crypto.randomUUID(),
        projectId: input.projectID,
        targetId: input.target.id,
        activeKey: input.target.id,
        state: "plan_ready",
        payload,
        result: {
          summaryMessage: input.hasPulumiProgram
            ? `Dry-run estimate only (+${plan.summary.create} ~${plan.summary.update}). Configure KABIRO_PULUMI_RUNNER_IMAGE on this cluster to run live deployments.`
            : `Dry-run estimate only (+${plan.summary.create} ~${plan.summary.update}). Commit ${input.target.workingDir}/Pulumi.yaml to the repository to enable live deployments.`,
        },
        createdBy: input.userID,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
  } catch (cause) {
    if (isActivePromotionUniqueViolation(cause)) {
      throw new CommandError(
        "conflict",
        "Another deployment promotion is already active for this target",
      );
    }
    throw cause;
  }
  if (!created) throw new CommandError("conflict", "Failed to save deployment plan.");
  return toPromotionView(created);
}

async function buildRunnerRequest(
  ctx: DeployTargetsContext,
  input: {
    mode: "plan" | "apply";
    promotionId: string;
    projectID: string;
    userID: string;
    projectSlug: string;
    repositoryUrl: string | null | undefined;
    target: DeployTargetView;
    secretRevisionId: string | null;
    commitSha: string;
    releaseVersion: string;
    rawArtifacts: unknown;
  },
): Promise<DeployRunnerRequest> {
  const releaseArtifacts = resolveReleaseArtifacts(ctx, input.rawArtifacts, input.projectID);
  const hasPrivateImage = releaseArtifacts.some((a) => a.kind === "image" && a.imageRef);
  const [credentials, otel, pullCred] = await Promise.all([
    loadTargetCredentials(ctx, input.projectID, input.secretRevisionId),
    resolveProjectOtelCredentials(ctx, input.projectID),
    hasPrivateImage && ctx.resolveRegistryPullCredential
      ? ctx.resolveRegistryPullCredential(input.projectID, input.userID).catch(() => null)
      : Promise.resolve(null),
  ]);

  const registryHost = resolveRegistryHost(ctx);
  const packageOwner = releasePackageOwner(input.projectID);
  return {
    mode: input.mode,
    promotionId: input.promotionId,
    projectId: input.projectID,
    projectSlug: input.projectSlug,
    target: input.target,
    commitSha: input.commitSha,
    releaseVersion: input.releaseVersion,
    releaseArtifacts,
    ...(registryHost ? { registryHost, packageOwner } : {}),
    ...(pullCred
      ? { registryPullUsername: pullCred.username, registryPullToken: pullCred.password }
      : {}),
    repositoryCloneUrl: resolveCloneURL(input.repositoryUrl, ctx.forgeTransportOrigin),
    credentials,
    otelEndpoint: otel.endpoint,
    otelToken: otel.token,
    oidcToken: await mintOidcTokenIfNeeded(ctx, input.projectID, input.projectSlug, input.target),
  };
}

async function settlePlanOutcome(
  ctx: DeployTargetsContext,
  promoId: string,
  target: DeployTargetView,
  basePayload: StoredPromotionPayload,
  runResult: DeployRunnerResult,
): Promise<DeployPromotionView> {
  const finishedAt = new Date();
  if (runResult.status !== "ok") {
    const [failedRow] = await ctx.database.db
      .update(deployPromotion)
      .set({
        state: "plan_failed",
        activeKey: null,
        error: runResult.error,
        payload: { ...basePayload, runnerHandle: null },
        result: { summaryMessage: runResult.error, logs: runResult.logs },
        completedAt: finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(deployPromotion.id, promoId))
      .returning();
    if (!failedRow) throw new CommandError("conflict", "Failed to record plan failure.");
    return toPromotionView(failedRow);
  }

  const planHash = computeDeployPlanHash({
    targetId: target.id,
    releaseVersion: basePayload.releaseVersion,
    commitSha: basePayload.commitSha,
    plan: runResult.plan,
  });

  const driftPrefix = runResult.plan.driftDetected ? "Drift detected · " : "";
  const [readyRow] = await ctx.database.db
    .update(deployPromotion)
    .set({
      state: "plan_ready",
      payload: {
        ...basePayload,
        executionMode: runResult.executionMode,
        planHash,
        plan: runResult.plan,
        runnerHandle: null,
      },
      result: {
        liveUrls: runResult.liveUrls,
        logs: runResult.logs,
        summaryMessage: `${driftPrefix}Pulumi plan ready (+${runResult.plan.summary.create} ~${runResult.plan.summary.update} -${runResult.plan.summary.delete}).`,
      },
      updatedAt: finishedAt,
    })
    .where(eq(deployPromotion.id, promoId))
    .returning();
  if (!readyRow) throw new CommandError("conflict", "Failed to save Pulumi plan.");
  return toPromotionView(readyRow);
}

async function settleApplyOutcome(
  ctx: DeployTargetsContext,
  promoId: string,
  targetRowId: string,
  target: DeployTargetView,
  approvedPayload: StoredPromotionPayload,
  applyResult: DeployRunnerResult,
): Promise<{ target: DeployTargetView; promotion: DeployPromotionView }> {
  const finishedAt = new Date();
  if (applyResult.status === "failed" || applyResult.status === "uncertain") {
    const nextState: DeployPromotionState =
      applyResult.status === "uncertain" ? "uncertain" : "failed";
    const [failedPromo] = await ctx.database.db
      .update(deployPromotion)
      .set({
        state: nextState,
        activeKey: null,
        error: applyResult.error,
        payload: { ...approvedPayload, runnerHandle: null },
        result: { summaryMessage: applyResult.error, logs: applyResult.logs },
        completedAt: finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(deployPromotion.id, promoId))
      .returning();
    if (!failedPromo) {
      throw new CommandError("conflict", "Failed to record promotion status.");
    }
    return { target, promotion: toPromotionView(failedPromo) };
  }

  const urls =
    applyResult.liveUrls.length > 0 ? applyResult.liveUrls : (approvedPayload.plan?.urls ?? []);
  const [updatedPromo] = await ctx.database.db
    .update(deployPromotion)
    .set({
      state: "succeeded",
      activeKey: null,
      payload: {
        ...approvedPayload,
        executionMode: applyResult.executionMode,
        plan: applyResult.plan,
        runnerHandle: null,
      },
      result: {
        liveUrls: urls,
        logs: applyResult.logs,
        summaryMessage: `Deployed v${approvedPayload.releaseVersion} to ${target.name} (${target.provider} · ${target.environment}).`,
      },
      completedAt: finishedAt,
      updatedAt: finishedAt,
    })
    .where(eq(deployPromotion.id, promoId))
    .returning();

  const [updatedTarget] = await ctx.database.db
    .update(deployTarget)
    .set({
      result: {
        lastReleaseVersion: approvedPayload.releaseVersion,
        lastCommitSha: approvedPayload.commitSha,
        lastDeployedAt: finishedAt.toISOString(),
        liveUrls: urls,
      },
      updatedAt: finishedAt,
    })
    .where(eq(deployTarget.id, targetRowId))
    .returning();

  if (!updatedPromo || !updatedTarget) {
    throw new CommandError("conflict", "Failed to record promotion outcome.");
  }
  return {
    target: toTargetView(updatedTarget),
    promotion: toPromotionView(updatedPromo),
  };
}

async function runOrStartRunner<T>(
  ctx: DeployTargetsContext,
  promoId: string,
  basePayload: StoredPromotionPayload,
  fallbackRow: typeof deployPromotion.$inferSelect,
  request: DeployRunnerRequest,
  onStarted: (promotion: DeployPromotionView) => T,
  onFinished: (result: DeployRunnerResult) => Promise<T>,
): Promise<T> {
  if (ctx.runner.start) {
    const started = await ctx.runner.start(request);
    if (started.status === "started") {
      const [runningRow] = await ctx.database.db
        .update(deployPromotion)
        .set({
          payload: {
            ...basePayload,
            executionMode: started.executionMode,
            runnerHandle: started.handle,
          },
          updatedAt: new Date(),
        })
        .where(eq(deployPromotion.id, promoId))
        .returning();
      return onStarted(toPromotionView(runningRow ?? fallbackRow));
    }
    return onFinished(started);
  }
  return onFinished(await ctx.runner.execute(request));
}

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

async function loadPromotionRow(
  ctx: DeployTargetsContext,
  projectID: string,
  promotionID: string,
  notFoundMessage: string,
) {
  const [promoRow] = await ctx.database.db
    .select()
    .from(deployPromotion)
    .where(and(eq(deployPromotion.id, promotionID), eq(deployPromotion.projectId, projectID)))
    .limit(1);
  if (!promoRow) throw new CommandError("not-found", notFoundMessage);
  return promoRow;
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

  const [proj, releaseRows, studioAgents] = await Promise.all([
    loadProjectMeta(ctx, projectID),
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

  let insertedRow: typeof deployPromotion.$inferSelect | undefined;
  try {
    [insertedRow] = await ctx.database.db
      .insert(deployPromotion)
      .values({
        id: promoId,
        projectId: projectID,
        targetId: target.id,
        activeKey: target.id,
        state: "planning",
        payload: initialPayload,
        result: { summaryMessage: "Running Pulumi preview in isolated runner…" },
        createdBy: userID,
        createdAt: startedAt,
        updatedAt: startedAt,
      })
      .returning();
  } catch (cause) {
    if (isActivePromotionUniqueViolation(cause)) {
      throw new CommandError(
        "conflict",
        "Another deployment promotion is already active for this target",
      );
    }
    throw cause;
  }

  let request: DeployRunnerRequest;
  try {
    request = await buildRunnerRequest(ctx, {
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
  } catch (cause) {
    const failedAt = new Date();
    const msg = cause instanceof Error ? cause.message : "Failed to prepare deployment plan.";
    await ctx.database.db
      .update(deployPromotion)
      .set({
        state: "plan_failed",
        activeKey: null,
        error: msg,
        result: { summaryMessage: msg },
        completedAt: failedAt,
        updatedAt: failedAt,
      })
      .where(eq(deployPromotion.id, promoId));
    throw cause;
  }

  return runOrStartRunner(
    ctx,
    promoId,
    initialPayload,
    insertedRow as typeof deployPromotion.$inferSelect,
    request,
    (promotion) => promotion,
    (result) => settlePlanOutcome(ctx, promoId, target, initialPayload, result),
  );
}

function assertApprovablePromotion(
  ctx: DeployTargetsContext,
  promoRow: typeof deployPromotion.$inferSelect,
  promoPayload: StoredPromotionPayload,
  expectedPlanHash: string,
) {
  if (promoRow.state !== "plan_ready") {
    throw new CommandError("conflict", "Promotion is no longer awaiting approval");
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

  const {
    promoRow,
    promoPayload,
    targetRow,
    target,
    rawTargetPayload,
    approvedPayload,
    applyingRow,
  } = await ctx.database.db.transaction(async (tx) => {
    const [lockedPromo] = await tx
      .select()
      .from(deployPromotion)
      .where(and(eq(deployPromotion.id, promotionID), eq(deployPromotion.projectId, projectID)))
      .limit(1)
      .for("update");
    if (!lockedPromo) throw new CommandError("not-found", "Deployment plan not found.");
    const parsedPayload = parsePromotionPayload(lockedPromo.payload);
    assertApprovablePromotion(ctx, lockedPromo, parsedPayload, expectedPlanHash);

    const [lockedTargetRow] = await tx
      .select()
      .from(deployTarget)
      .where(
        and(
          eq(deployTarget.id, parsedPayload.targetId),
          eq(deployTarget.projectId, projectID),
          eq(deployTarget.state, "active"),
        ),
      )
      .limit(1);
    if (!lockedTargetRow) throw new CommandError("not-found", "Deploy Target not found.");
    const targetView = toTargetView(lockedTargetRow);
    const rawTarget = parseTargetPayload(lockedTargetRow.payload);
    if (!canApproveDeployTarget(targetView.environment, access)) {
      throw new CommandError(
        "forbidden",
        "Project Manager approval is required to deploy to production.",
      );
    }

    const now = new Date();
    const nextPayload: StoredPromotionPayload = {
      ...parsedPayload,
      approvedBy: userID,
      approvedAt: now.toISOString(),
      runnerHandle: null,
    };
    const [updated] = await tx
      .update(deployPromotion)
      .set({
        state: "applying",
        payload: nextPayload,
        result: {
          summaryMessage: `Applying v${parsedPayload.releaseVersion} to ${targetView.name}…`,
        },
        updatedAt: now,
      })
      .where(and(eq(deployPromotion.id, lockedPromo.id), eq(deployPromotion.state, "plan_ready")))
      .returning();
    if (!updated) {
      throw new CommandError("conflict", "Promotion is no longer awaiting approval");
    }

    return {
      promoRow: lockedPromo,
      promoPayload: parsedPayload,
      targetRow: lockedTargetRow,
      target: targetView,
      rawTargetPayload: rawTarget,
      approvedPayload: nextPayload,
      applyingRow: updated,
    };
  });

  const [proj, relRows] = await Promise.all([
    loadProjectMeta(ctx, projectID),
    promoPayload.releaseId
      ? ctx.database.db
          .select({ artifacts: projectRelease.artifacts })
          .from(projectRelease)
          .where(eq(projectRelease.id, promoPayload.releaseId))
          .limit(1)
      : Promise.resolve([]),
  ]);

  let request: DeployRunnerRequest;
  try {
    request = await buildRunnerRequest(ctx, {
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
  } catch (cause) {
    const failedAt = new Date();
    const msg = cause instanceof Error ? cause.message : "Failed to prepare deployment apply.";
    await ctx.database.db
      .update(deployPromotion)
      .set({
        state: "failed",
        activeKey: null,
        error: msg,
        result: { summaryMessage: msg },
        completedAt: failedAt,
        updatedAt: failedAt,
      })
      .where(eq(deployPromotion.id, promoRow.id));
    throw cause;
  }

  return runOrStartRunner(
    ctx,
    promoRow.id,
    approvedPayload,
    applyingRow,
    request,
    (promotion) => ({ target, promotion }),
    (result) => settleApplyOutcome(ctx, promoRow.id, targetRow.id, target, approvedPayload, result),
  );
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
    .update(deployPromotion)
    .set({
      state: "cancelled",
      activeKey: null,
      result: { summaryMessage: "Deployment plan cancelled before apply." },
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(deployPromotion.id, promoRow.id),
        inArray(deployPromotion.state, ["planning", "plan_ready"]),
      ),
    )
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

async function markStaleOrphanPromotion(
  ctx: DeployTargetsContext,
  row: typeof deployPromotion.$inferSelect,
): Promise<void> {
  if (Date.now() - row.updatedAt.getTime() < 60_000) return;
  const nextState: DeployPromotionState = row.state === "applying" ? "uncertain" : "plan_failed";
  const finishedAt = new Date();
  const msg =
    row.state === "applying"
      ? "Deployment was interrupted before confirmation. Refresh state to verify live resources."
      : "Deployment preview was interrupted before completing.";
  await ctx.database.db
    .update(deployPromotion)
    .set({
      state: nextState,
      activeKey: null,
      error: msg,
      result: { summaryMessage: msg },
      completedAt: finishedAt,
      updatedAt: finishedAt,
    })
    .where(eq(deployPromotion.id, row.id));
}

export async function pollPromotionRow(
  ctx: DeployTargetsContext,
  row: typeof deployPromotion.$inferSelect,
): Promise<void> {
  if (!ctx.runner.configured || !ctx.runner.poll) return;
  const parsed = storedPromotionPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return;
  const promoPayload = parsed.data;
  const handle = promoPayload.runnerHandle;
  if (!handle) {
    await markStaleOrphanPromotion(ctx, row);
    return;
  }

  const [targetRow] = await ctx.database.db
    .select()
    .from(deployTarget)
    .where(eq(deployTarget.id, row.targetId))
    .limit(1);
  if (!targetRow) return;
  const target = toTargetView(targetRow);
  const rawTarget = parseTargetPayload(targetRow.payload);
  const creds = await loadTargetCredentials(ctx, row.projectId, rawTarget.secretRevisionId);
  const secretsToScrub = collectCredentialSecrets(creds);

  const poll = await ctx.runner.poll(handle, {
    target,
    projectId: row.projectId,
    releaseVersion: promoPayload.releaseVersion,
    secretsToScrub,
  });
  if (poll.status === "running") {
    const prevResult = storedPromotionResultSchema.catch({}).parse(row.result ?? {});
    const phaseLabel = poll.phase ? ` (${poll.phase})` : "";
    const nextSummary =
      row.state === "applying"
        ? `Deploying v${promoPayload.releaseVersion} to ${target.name}${phaseLabel}…`
        : `Planning v${promoPayload.releaseVersion} on ${target.name}${phaseLabel}…`;
    if (poll.logs !== prevResult.logs || nextSummary !== prevResult.summaryMessage) {
      await ctx.database.db
        .update(deployPromotion)
        .set({
          result: {
            ...prevResult,
            summaryMessage: nextSummary,
            ...(poll.logs ? { logs: poll.logs } : {}),
          },
          updatedAt: new Date(),
        })
        .where(eq(deployPromotion.id, row.id));
    }
    return;
  }

  if (row.state === "planning") {
    await settlePlanOutcome(ctx, row.id, target, promoPayload, poll);
  } else {
    await settleApplyOutcome(ctx, row.id, targetRow.id, target, promoPayload, poll);
  }
}

export async function recoverActivePromotions(ctx: DeployTargetsContext): Promise<void> {
  if (!ctx.runner.configured || !ctx.runner.poll) return;
  const activeRows = await ctx.database.db
    .select()
    .from(deployPromotion)
    .where(inArray(deployPromotion.state, ["planning", "applying"]))
    .limit(25);

  for (const row of activeRows) {
    await pollPromotionRow(ctx, row);
  }
}
