import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { operation } from "#db/schema";
import {
  canonicalDeployPlanPayload,
  type DeployPromotionState,
  type DeployPromotionView,
  type DeployTargetView,
  type StoredPromotionPayload,
  storedPromotionPayloadSchema,
  storedPromotionResultSchema,
} from "#domain/project/deploy-targets";
import { releasePackageOwner } from "#domain/project/release";
import { CommandError } from "../command-error";
import {
  type DeployTargetsContext,
  loadTargetCredentials,
  mintOidcTokenIfNeeded,
  PROMOTION_KIND,
  parseTargetPayload,
  resolveCloneURL,
  resolveProjectOtelCredentials,
  resolveRegistryHost,
  resolveReleaseArtifacts,
  TARGET_KIND,
  toPromotionView,
  toTargetView,
} from "./controller-views";
import type { DeployRunnerRequest, DeployRunnerResult } from "./pulumi-runner";

export async function buildRunnerRequest(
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

export async function settlePlanOutcome(
  ctx: DeployTargetsContext,
  promoId: string,
  target: DeployTargetView,
  basePayload: StoredPromotionPayload,
  runResult: DeployRunnerResult,
): Promise<DeployPromotionView> {
  const finishedAt = new Date();
  if (runResult.status !== "ok") {
    const [failedRow] = await ctx.database.db
      .update(operation)
      .set({
        state: "plan_failed",
        error: runResult.error,
        payload: { ...basePayload, runnerHandle: null },
        result: {
          summaryMessage: runResult.error,
          logs: runResult.logs,
        },
        completedAt: finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(operation.id, promoId))
      .returning();
    if (!failedRow) throw new CommandError("conflict", "Failed to record plan failure.");
    return toPromotionView(failedRow);
  }

  const planHash = createHash("sha256")
    .update(
      canonicalDeployPlanPayload({
        targetId: target.id,
        releaseVersion: basePayload.releaseVersion,
        commitSha: basePayload.commitSha,
        plan: runResult.plan,
      }),
    )
    .digest("hex");

  const driftPrefix = runResult.plan.driftDetected ? "Drift detected · " : "";
  const [readyRow] = await ctx.database.db
    .update(operation)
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
    .where(eq(operation.id, promoId))
    .returning();
  if (!readyRow) throw new CommandError("conflict", "Failed to save Pulumi plan.");
  return toPromotionView(readyRow);
}

export async function settleApplyOutcome(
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
      .update(operation)
      .set({
        state: nextState,
        error: applyResult.error,
        payload: { ...approvedPayload, runnerHandle: null },
        result: {
          summaryMessage: applyResult.error,
          logs: applyResult.logs,
        },
        completedAt: finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(operation.id, promoId))
      .returning();
    if (!failedPromo) {
      throw new CommandError("conflict", "Failed to record promotion status.");
    }
    return { target, promotion: toPromotionView(failedPromo) };
  }

  const urls =
    applyResult.liveUrls.length > 0 ? applyResult.liveUrls : (approvedPayload.plan?.urls ?? []);
  const [updatedPromo] = await ctx.database.db
    .update(operation)
    .set({
      state: "succeeded",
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
    .where(eq(operation.id, promoId))
    .returning();

  const [updatedTarget] = await ctx.database.db
    .update(operation)
    .set({
      result: {
        lastReleaseVersion: approvedPayload.releaseVersion,
        lastCommitSha: approvedPayload.commitSha,
        lastDeployedAt: finishedAt.toISOString(),
        liveUrls: urls,
      },
      updatedAt: finishedAt,
    })
    .where(eq(operation.id, targetRowId))
    .returning();

  if (!updatedPromo || !updatedTarget) {
    throw new CommandError("conflict", "Failed to record promotion outcome.");
  }
  return {
    target: toTargetView(updatedTarget),
    promotion: toPromotionView(updatedPromo),
  };
}

async function markStaleOrphanPromotion(
  ctx: DeployTargetsContext,
  row: typeof operation.$inferSelect,
): Promise<void> {
  const ageMs = Date.now() - row.updatedAt.getTime();
  if (ageMs < 60_000) return;
  const nextState: DeployPromotionState = row.state === "applying" ? "uncertain" : "plan_failed";
  const finishedAt = new Date();
  const msg =
    row.state === "applying"
      ? "Deployment was interrupted before confirmation. Refresh state to verify live resources."
      : "Deployment preview was interrupted before completing.";
  await ctx.database.db
    .update(operation)
    .set({
      state: nextState,
      error: msg,
      result: { summaryMessage: msg },
      completedAt: finishedAt,
      updatedAt: finishedAt,
    })
    .where(eq(operation.id, row.id));
}

export async function pollPromotionRow(
  ctx: DeployTargetsContext,
  row: typeof operation.$inferSelect,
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
    .from(operation)
    .where(and(eq(operation.id, promoPayload.targetId), eq(operation.kind, TARGET_KIND)))
    .limit(1);
  if (!targetRow) return;
  const target = toTargetView(targetRow);
  const rawTarget = parseTargetPayload(targetRow.payload);
  const creds = await loadTargetCredentials(ctx, row.scopeId, rawTarget.secretRevisionId);
  const secretsToScrub: string[] = [];
  if (creds?.providerToken) secretsToScrub.push(creds.providerToken);
  for (const s of creds?.runtimeSecrets ?? []) {
    if (s.value) secretsToScrub.push(s.value);
  }

  const poll = await ctx.runner.poll(handle, {
    target,
    projectId: row.scopeId,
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
        .update(operation)
        .set({
          result: {
            ...prevResult,
            summaryMessage: nextSummary,
            ...(poll.logs ? { logs: poll.logs } : {}),
          },
          updatedAt: new Date(),
        })
        .where(eq(operation.id, row.id));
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
    .from(operation)
    .where(
      and(eq(operation.kind, PROMOTION_KIND), inArray(operation.state, ["planning", "applying"])),
    )
    .limit(25);

  for (const row of activeRows) {
    await pollPromotionRow(ctx, row);
  }
}
