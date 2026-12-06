import { and, eq } from "drizzle-orm";
import { operation, project } from "#db/schema";
import {
  type DeployPromotionView,
  type DeployTargetConnectionTestResult,
  type DeployTargetSaveInput,
  type DeployTargetVerifyDraftInput,
  type DeployTargetView,
  deployTargetSaveInput,
  deployTargetSlug,
  deployTargetVerifyDraftInput,
  generatePulumiStarterFiles,
  type StoredTargetPayload,
} from "#domain/project/deploy-targets";
import { CommandError } from "../command-error";
import { runDeployTargetConnectionTest } from "./connection-test";
import { pollPromotionRow } from "./controller-execution";
import {
  type DeployTargetsContext,
  listRawPromotions,
  listRawTargets,
  loadTargetCredentials,
  mintOidcTokenIfNeeded,
  parseTargetPayload,
  repositoryNameFromURL,
  requireProjectManager,
  requireSystemAuthority,
  TARGET_KIND,
  toPromotionView,
  toTargetView,
} from "./controller-views";
import type { StoredDeployTargetSecret } from "./openbao";

export async function listTargetsAndPromotions(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
): Promise<{
  targets: DeployTargetView[];
  promotions: DeployPromotionView[];
  canManage: boolean;
  secretStoreConfigured: boolean;
  runnerConfigured: boolean;
  runnerMode: "kubernetes-pod" | "local-pulumi" | "disabled";
  oidcIssuerUrl: string | null;
  oidcPublicHttpsReady: boolean;
}> {
  const access = await requireSystemAuthority(ctx, userID, projectID);
  let [targets, promotions] = await Promise.all([
    listRawTargets(ctx, projectID),
    listRawPromotions(ctx, projectID),
  ]);
  const activeForProject = promotions.filter(
    (p) => p.state === "planning" || p.state === "applying",
  );
  if (activeForProject.length > 0 && ctx.runner.configured && ctx.runner.poll) {
    const now = Date.now();
    const prev = ctx.lastProjectPollAt.get(projectID) ?? 0;
    if (now - prev >= 1_500) {
      ctx.lastProjectPollAt.set(projectID, now);
      await Promise.all(activeForProject.slice(0, 3).map((row) => pollPromotionRow(ctx, row)));
      [targets, promotions] = await Promise.all([
        listRawTargets(ctx, projectID),
        listRawPromotions(ctx, projectID),
      ]);
    }
  }
  return {
    targets: targets.map(toTargetView),
    promotions: promotions.map(toPromotionView),
    canManage: access.manage,
    secretStoreConfigured: ctx.secrets.configured,
    runnerConfigured: ctx.runner.configured,
    runnerMode: ctx.runner.mode,
    oidcIssuerUrl: ctx.oidcIssuer?.issuerUrl ?? null,
    oidcPublicHttpsReady: ctx.oidcIssuer?.publicHttpsReady ?? false,
  };
}

async function mergeOpenBaoSecrets(
  ctx: DeployTargetsContext,
  projectID: string,
  prevRevisionId: string | null | undefined,
  trimmedNewToken: string,
  newRuntimeSecrets: ReadonlyArray<{ name: string; value: string }>,
  removeKeys: ReadonlySet<string>,
): Promise<{ secretRevisionId: string; hasProviderSecret: boolean; mergedSecretKeys: string[] }> {
  const prevSecret: StoredDeployTargetSecret | undefined = prevRevisionId
    ? await ctx.secrets.read(`deploy-targets/${projectID}/${prevRevisionId}`)
    : undefined;
  const mergedProviderToken = trimmedNewToken || prevSecret?.providerToken?.trim() || "";
  const runtimeMap = new Map<string, string>();
  for (const item of prevSecret?.runtimeSecrets ?? []) {
    if (!removeKeys.has(item.name)) runtimeMap.set(item.name, item.value);
  }
  for (const item of newRuntimeSecrets) {
    if (!removeKeys.has(item.name)) runtimeMap.set(item.name, item.value);
  }
  const mergedRuntimeSecrets = [...runtimeMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));

  const revId = crypto.randomUUID();
  await ctx.secrets.create(`deploy-targets/${projectID}/${revId}`, {
    ...(mergedProviderToken ? { providerToken: mergedProviderToken } : {}),
    runtimeSecrets: mergedRuntimeSecrets,
  });
  return {
    secretRevisionId: revId,
    hasProviderSecret: Boolean(mergedProviderToken),
    mergedSecretKeys: mergedRuntimeSecrets.map((s) => s.name),
  };
}

async function mergeTargetSecrets(
  ctx: DeployTargetsContext,
  projectID: string,
  prevPayload: StoredTargetPayload | undefined,
  parsed: ReturnType<typeof deployTargetSaveInput.parse>,
): Promise<{
  secretRevisionId: string | null;
  hasProviderSecret: boolean;
  mergedSecretKeys: string[];
}> {
  const newRuntimeSecrets = parsed.runtimeSecrets ?? [];
  const removeKeys = new Set(parsed.removeSecretKeys ?? []);
  const trimmedNewToken = parsed.providerToken?.trim() ?? "";
  const secretMutationRequested =
    Boolean(trimmedNewToken) || newRuntimeSecrets.length > 0 || removeKeys.size > 0;

  const secretRevisionId = prevPayload?.secretRevisionId ?? null;
  const hasProviderSecret = Boolean(prevPayload?.hasProviderSecret);
  const mergedSecretKeys = (prevPayload?.secretKeys ?? []).filter((k) => !removeKeys.has(k));

  if (!secretMutationRequested) {
    return { secretRevisionId, hasProviderSecret, mergedSecretKeys };
  }
  if (ctx.secrets.configured) {
    return mergeOpenBaoSecrets(
      ctx,
      projectID,
      prevPayload?.secretRevisionId,
      trimmedNewToken,
      newRuntimeSecrets,
      removeKeys,
    );
  }
  return {
    secretRevisionId,
    hasProviderSecret: Boolean(trimmedNewToken) || hasProviderSecret,
    mergedSecretKeys: [
      ...new Set([...mergedSecretKeys, ...newRuntimeSecrets.map((s) => s.name)]),
    ].sort(),
  };
}

export async function saveDeployTarget(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  rawInput: DeployTargetSaveInput,
): Promise<DeployTargetView> {
  await requireProjectManager(ctx, userID, projectID);
  const parsed = deployTargetSaveInput.parse(rawInput);

  const existingRow = parsed.id
    ? (
        await ctx.database.db
          .select()
          .from(operation)
          .where(
            and(
              eq(operation.id, parsed.id),
              eq(operation.kind, TARGET_KIND),
              eq(operation.scopeId, projectID),
            ),
          )
          .limit(1)
      )[0]
    : undefined;

  const prevPayload = existingRow ? parseTargetPayload(existingRow.payload) : undefined;
  const targetID = existingRow?.id ?? crypto.randomUUID();
  const slug = deployTargetSlug(parsed.name);
  const stackName = parsed.stackName?.trim() || `${slug}-${parsed.environment}`;
  const { secretRevisionId, hasProviderSecret, mergedSecretKeys } = await mergeTargetSecrets(
    ctx,
    projectID,
    prevPayload,
    parsed,
  );

  const payload: StoredTargetPayload = {
    name: parsed.name,
    slug,
    provider: parsed.provider,
    environment: parsed.environment,
    stackName,
    workingDir: parsed.workingDir || "infra",
    authMode: parsed.authMode,
    oidcRoleArn: parsed.oidcRoleArn?.trim() || null,
    hasProviderSecret,
    secretKeys: mergedSecretKeys,
    secretRevisionId,
    stackConfig: parsed.stackConfig ?? prevPayload?.stackConfig ?? {},
    stateBackendUrl: parsed.stateBackendUrl?.trim() || null,
    externalSecretRefs: parsed.externalSecretRefs ?? prevPayload?.externalSecretRefs ?? [],
  };

  const now = new Date();
  if (existingRow) {
    const [updated] = await ctx.database.db
      .update(operation)
      .set({ payload, state: "active", updatedAt: now })
      .where(eq(operation.id, existingRow.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to update Deploy Target.");
    return toTargetView(updated);
  }

  const [created] = await ctx.database.db
    .insert(operation)
    .values({
      id: targetID,
      kind: TARGET_KIND,
      scopeType: "project",
      scopeId: projectID,
      idempotencyKey: `${TARGET_KIND}:${projectID}:${targetID}`,
      state: "active",
      payload,
      result: {},
      createdBy: userID,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!created) throw new CommandError("conflict", "Failed to create Deploy Target.");
  if (ctx.ensureDefaultOtelHook) {
    await ctx.ensureDefaultOtelHook(projectID, userID).catch(() => null);
  }
  return toTargetView(created);
}

export async function removeDeployTarget(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
): Promise<{ deleted: true }> {
  await requireProjectManager(ctx, userID, projectID);
  const [updated] = await ctx.database.db
    .update(operation)
    .set({ state: "archived", updatedAt: new Date() })
    .where(
      and(
        eq(operation.id, targetID),
        eq(operation.kind, TARGET_KIND),
        eq(operation.scopeId, projectID),
      ),
    )
    .returning({ id: operation.id });
  if (!updated) throw new CommandError("not-found", "Deploy Target not found.");
  return { deleted: true };
}

export async function scaffoldTargetInfra(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
): Promise<{ branch: string; commitSha: string; files: string[] }> {
  await requireSystemAuthority(ctx, userID, projectID);
  if (!ctx.forge || !ctx.forgeOwner) {
    throw new CommandError("unavailable", "Project Git repository is not configured.");
  }

  const [[targetRow], [proj]] = await Promise.all([
    ctx.database.db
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
      .limit(1),
    ctx.database.db
      .select({ slug: project.slug, repositoryUrl: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1),
  ]);
  if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
  const target = toTargetView(targetRow);
  const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
  if (!repoName) {
    throw new CommandError("conflict", "Project repository has not been initialized yet.");
  }

  const repository = { owner: ctx.forgeOwner, name: repoName };
  const defaultBranch = await ctx.forge.getDefaultBranch(repository);
  const existingYaml = await ctx.forge.getOptionalFile(
    repository,
    `${target.workingDir}/Pulumi.yaml`,
    defaultBranch.headSha,
  );
  if (existingYaml) {
    throw new CommandError(
      "conflict",
      `${target.workingDir}/Pulumi.yaml already exists in the repository.`,
    );
  }

  const starterFiles = generatePulumiStarterFiles({
    projectSlug: proj?.slug ?? "app",
    provider: target.provider,
    workingDir: target.workingDir,
  });

  const reviewBranch = `kabiro/scaffold-infra-${target.slug}-${crypto.randomUUID().slice(0, 6)}`;
  await ctx.forge.ensureBranch(repository, reviewBranch, defaultBranch.headSha);

  const result = await ctx.forge.upsertFiles({
    repository,
    branch: reviewBranch,
    message: `Scaffold Pulumi TypeScript starter in ${target.workingDir}/ for ${target.name}`,
    files: starterFiles,
  });
  return {
    branch: reviewBranch,
    commitSha: result.commitSha,
    files: starterFiles.map((f) => f.path),
  };
}

export async function testTargetConnection(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
): Promise<DeployTargetConnectionTestResult> {
  await requireSystemAuthority(ctx, userID, projectID);

  const [[targetRow], [proj]] = await Promise.all([
    ctx.database.db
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
      .limit(1),
    ctx.database.db
      .select({ slug: project.slug })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1),
  ]);
  if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
  const target = toTargetView(targetRow);
  const rawTargetPayload = parseTargetPayload(targetRow.payload);
  const credentials = await loadTargetCredentials(
    ctx,
    projectID,
    rawTargetPayload.secretRevisionId,
  );

  return runDeployTargetConnectionTest({
    projectID,
    projectSlug: proj?.slug ?? "app",
    target,
    secretStoreConfigured: ctx.secrets.configured,
    credentials,
    oidcIssuer: ctx.oidcIssuer,
    mintOidcToken: () => mintOidcTokenIfNeeded(ctx, projectID, proj?.slug ?? "app", target),
    doFetch: ctx.doFetch,
  });
}

export async function verifyDraftTargetConnection(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  rawInput: DeployTargetVerifyDraftInput,
): Promise<DeployTargetConnectionTestResult> {
  await requireProjectManager(ctx, userID, projectID);
  const parsed = deployTargetVerifyDraftInput.parse(rawInput);
  const [proj] = await ctx.database.db
    .select({ slug: project.slug })
    .from(project)
    .where(eq(project.id, projectID))
    .limit(1);
  const slug = deployTargetSlug(parsed.name);
  const draftTarget = {
    id: crypto.randomUUID(),
    slug,
    provider: parsed.provider,
    environment: parsed.environment,
    authMode: parsed.authMode,
    oidcRoleArn: parsed.oidcRoleArn?.trim() || null,
    hasProviderSecret: Boolean(parsed.providerToken?.trim()),
    stateBackendMode: "garage" as const,
    stateBackendUrl: null,
  };
  return runDeployTargetConnectionTest({
    projectID,
    projectSlug: proj?.slug ?? "app",
    target: draftTarget,
    secretStoreConfigured: ctx.secrets.configured,
    isDraft: true,
    credentials: parsed.providerToken?.trim()
      ? { providerToken: parsed.providerToken.trim(), runtimeSecrets: [] }
      : undefined,
    oidcIssuer: ctx.oidcIssuer,
    mintOidcToken: () => mintOidcTokenIfNeeded(ctx, projectID, proj?.slug ?? "app", draftTarget),
    doFetch: ctx.doFetch,
  });
}
