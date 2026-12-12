import { and, eq } from "drizzle-orm";
import { deployTarget } from "#db/schema";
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
} from "#domain/deploy-targets";
import { CommandError } from "../../shared/command-error";
import {
  approveAndApplyPromotion,
  cancelDeployPromotion,
  planDeployPromotion,
  pollPromotionRow,
  reconcileDeployPromotion,
  recoverActivePromotions,
} from "./controller-promotions";
import {
  type DeployTargetsContext,
  type DeployTargetsControllerDeps,
  deployTargetSecretKey,
  listRawPromotions,
  listRawTargets,
  loadActiveTargetRow,
  loadProjectMeta,
  loadTargetCredentials,
  mintOidcTokenIfNeeded,
  parseTargetPayload,
  repositoryNameFromURL,
  requireProjectManager,
  requireSystemAuthority,
  toPromotionView,
  toTargetView,
} from "./controller-views";
import {
  createKabiroDeployOidcIssuer,
  createOpenBaoDeployTargetSecrets,
  type KabiroDeployOidcIssuer,
  type StoredDeployTargetSecret,
} from "./oidc";
import { createPulumiDeployRunner } from "./pulumi-runner";

type ConnectionTestTarget = Pick<
  DeployTargetView,
  | "slug"
  | "provider"
  | "environment"
  | "authMode"
  | "oidcRoleArn"
  | "hasProviderSecret"
  | "stateBackendMode"
  | "stateBackendUrl"
>;

function testResult(
  checkedAt: string,
  ok: boolean,
  mode: "live" | "validated",
  summary: string,
  details: string[] = [],
  discoveredConfig?: Record<string, string>,
): DeployTargetConnectionTestResult {
  return {
    ok,
    mode,
    summary,
    checkedAt,
    details,
    ...(discoveredConfig && Object.keys(discoveredConfig).length > 0 ? { discoveredConfig } : {}),
  };
}

async function verifyOidcConnection(input: {
  projectSlug: string;
  target: ConnectionTestTarget;
  oidcIssuer: KabiroDeployOidcIssuer | undefined;
  mintOidcToken: () => Promise<string | null>;
  checkedAt: string;
}): Promise<DeployTargetConnectionTestResult> {
  const { projectSlug, target, oidcIssuer, checkedAt } = input;
  const details: string[] = [];
  if (!target.oidcRoleArn?.trim()) {
    return testResult(
      checkedAt,
      false,
      "validated",
      "OIDC Role ARN / Workload Identity identifier is missing.",
    );
  }
  if (
    target.provider === "aws" &&
    !/^arn:aws[a-z-]*:iam::\d{12}:role\/.+/i.test(target.oidcRoleArn)
  ) {
    return testResult(
      checkedAt,
      false,
      "validated",
      "AWS Role ARN format looks invalid (expected arn:aws:iam::<account-id>:role/<name>).",
    );
  }
  if (oidcIssuer) {
    const jwt = await input.mintOidcToken();
    details.push(
      `Issuer: ${oidcIssuer.issuerUrl}`,
      `Subject: ${oidcIssuer.subjectForTarget({
        projectSlug,
        targetSlug: target.slug,
        environment: target.environment,
      })}`,
    );
    if (jwt) details.push("Signed RS256 runner JWT minted successfully.");
    if (!oidcIssuer.publicHttpsReady) {
      details.push(
        "Note: this installation origin is not public HTTPS; remote cloud OIDC requires a public HTTPS Kabiro URL (switch to Scoped Credentials for local/private installs).",
      );
    }
  }
  return testResult(
    checkedAt,
    true,
    "validated",
    `OIDC identity verified for ${target.provider.toUpperCase()} (${target.environment}).`,
    details,
  );
}

async function verifyCloudflareToken(
  token: string,
  doFetch: typeof fetch,
  checkedAt: string,
): Promise<DeployTargetConnectionTestResult> {
  const res = await doFetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: { status?: string };
  };
  if (!res.ok || !body.success) {
    return testResult(
      checkedAt,
      false,
      "live",
      `Cloudflare rejected the token (HTTP ${res.status}).`,
      ["Check token permissions and expiration in Cloudflare Dashboard."],
    );
  }
  const details = ["Live check against Cloudflare /user/tokens/verify succeeded."];
  const discoveredConfig: Record<string, string> = {};
  try {
    const acctRes = await doFetch("https://api.cloudflare.com/client/v4/accounts?per_page=1", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(6_000),
    });
    if (acctRes.ok) {
      const acctBody = (await acctRes.json().catch(() => ({}))) as {
        result?: Array<{ id?: string; name?: string }>;
      };
      const first = acctBody.result?.[0];
      if (first?.id) {
        discoveredConfig["accountId"] = first.id;
        details.push(
          `Auto-detected Account ID: ${first.id}${first.name ? ` (${first.name})` : ""}`,
        );
      }
    }
  } catch {
    /* Account ID discovery is best-effort when token has narrow scopes */
  }
  return testResult(
    checkedAt,
    true,
    "live",
    `Cloudflare API token verified (${body.result?.status ?? "active"}).`,
    details,
    discoveredConfig,
  );
}

async function verifyHetznerToken(
  token: string,
  doFetch: typeof fetch,
  checkedAt: string,
): Promise<DeployTargetConnectionTestResult> {
  const res = await doFetch("https://api.hetzner.cloud/v1/locations?per_page=1", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  return res.ok
    ? testResult(checkedAt, true, "live", "Hetzner Cloud API token verified.", [
        "Live read check against api.hetzner.cloud succeeded.",
      ])
    : testResult(
        checkedAt,
        false,
        "live",
        `Hetzner Cloud rejected the token (HTTP ${res.status}).`,
        ["Verify the project API token in Hetzner Cloud Console."],
      );
}

function verifyStaticProviderToken(
  provider: DeployTargetView["provider"],
  token: string,
  checkedAt: string,
): DeployTargetConnectionTestResult {
  if (provider === "kubernetes") {
    const serverMatch = /^\s*server:\s*(https?:\/\/\S+)/m.exec(token);
    if (!serverMatch?.[1]) {
      return testResult(
        checkedAt,
        false,
        "validated",
        "Kubeconfig is missing a valid cluster server URL.",
        ["Paste or drop a valid kubeconfig YAML containing clusters[].cluster.server."],
      );
    }
    const ctxMatch = /^\s*current-context:\s*(\S+)/m.exec(token);
    return testResult(checkedAt, true, "validated", `Kubeconfig validated (${serverMatch[1]}).`, [
      `Cluster API: ${serverMatch[1]}`,
      ...(ctxMatch?.[1] ? [`Context: ${ctxMatch[1]}`] : []),
    ]);
  }
  if (provider === "gcp") {
    const parsed = JSON.parse(token) as { client_email?: string; project_id?: string };
    if (!parsed.client_email || !parsed.project_id) {
      return testResult(
        checkedAt,
        false,
        "validated",
        "GCP service account JSON is missing client_email or project_id.",
      );
    }
    return testResult(
      checkedAt,
      true,
      "validated",
      `GCP service account validated (${parsed.project_id}).`,
      [`Service account: ${parsed.client_email}`],
      { project: parsed.project_id },
    );
  }
  if (provider === "aws") {
    const [accessKey, secretKey] = token.split(":");
    if (!accessKey?.trim() || !secretKey?.trim()) {
      return testResult(
        checkedAt,
        false,
        "validated",
        "Both AWS Access Key ID and Secret Access Key are required.",
      );
    }
    return testResult(
      checkedAt,
      true,
      "validated",
      `AWS credentials validated (${accessKey.trim().slice(0, 8)}…).`,
      ["Scoped AWS access key pair formatted and ready for OpenBao."],
    );
  }
  if (provider === "azure") {
    const [clientId, clientSecret, tenantId, subscriptionId] = token.split(":");
    if (
      !clientId?.trim() ||
      !clientSecret?.trim() ||
      !tenantId?.trim() ||
      !subscriptionId?.trim()
    ) {
      return testResult(
        checkedAt,
        false,
        "validated",
        "Azure requires Client ID, Client Secret, Tenant ID, and Subscription ID.",
      );
    }
    return testResult(
      checkedAt,
      true,
      "validated",
      `Azure service principal validated (subscription ${subscriptionId.trim().slice(0, 8)}…).`,
      ["Credentials formatted cleanly for OpenBao."],
    );
  }
  return testResult(checkedAt, true, "validated", "Credentials validated and ready for OpenBao.");
}

async function runDeployTargetConnectionTest(input: {
  projectSlug: string;
  target: ConnectionTestTarget;
  secretStoreConfigured: boolean;
  isDraft?: boolean | undefined;
  credentials: StoredDeployTargetSecret | undefined;
  oidcIssuer: KabiroDeployOidcIssuer | undefined;
  mintOidcToken: () => Promise<string | null>;
  doFetch: typeof fetch;
}): Promise<DeployTargetConnectionTestResult> {
  const { projectSlug, target, secretStoreConfigured, isDraft, credentials, oidcIssuer, doFetch } =
    input;
  const checkedAt = new Date().toISOString();
  const token = credentials?.providerToken?.trim() ?? "";

  if (target.authMode === "oidc") {
    return verifyOidcConnection({
      projectSlug,
      target,
      oidcIssuer,
      mintOidcToken: input.mintOidcToken,
      checkedAt,
    });
  }
  if (!isDraft && !secretStoreConfigured) {
    return testResult(
      checkedAt,
      false,
      "validated",
      "OpenBao secret store is not configured on this installation.",
      [
        "Token credentials cannot be stored or verified without OpenBao. Configure OpenBao or use OIDC on AWS/GCP/Azure.",
      ],
    );
  }
  if ((!isDraft && !target.hasProviderSecret) || !token) {
    return testResult(
      checkedAt,
      false,
      "validated",
      isDraft
        ? "Enter your provider credentials to verify this connection."
        : "No provider token or kubeconfig has been saved in OpenBao yet.",
      isDraft ? [] : ["Edit this target and save a scoped token or kubeconfig first."],
    );
  }

  try {
    if (target.provider === "cloudflare") {
      return await verifyCloudflareToken(token, doFetch, checkedAt);
    }
    if (target.provider === "hetzner") {
      return await verifyHetznerToken(token, doFetch, checkedAt);
    }
    return verifyStaticProviderToken(target.provider, token, checkedAt);
  } catch (err) {
    return testResult(
      checkedAt,
      false,
      "live",
      `Connection test failed: ${err instanceof Error ? err.message : "network error"}`,
    );
  }
}

async function listTargetsAndPromotions(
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
  if (!ctx.secrets.configured) {
    if (trimmedNewToken || newRuntimeSecrets.length > 0) {
      throw new CommandError(
        "unavailable",
        "Secret storage is not configured; cannot save deploy target credentials",
      );
    }
    return {
      secretRevisionId,
      hasProviderSecret,
      mergedSecretKeys,
    };
  }

  const prevSecret = prevPayload?.secretRevisionId
    ? await ctx.secrets.read(deployTargetSecretKey(projectID, prevPayload.secretRevisionId))
    : undefined;
  const mergedProviderToken = trimmedNewToken || prevSecret?.providerToken?.trim() || "";
  const runtimeMap = new Map<string, string>();
  for (const item of [...(prevSecret?.runtimeSecrets ?? []), ...newRuntimeSecrets]) {
    if (!removeKeys.has(item.name)) runtimeMap.set(item.name, item.value);
  }
  const mergedRuntimeSecrets = [...runtimeMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));

  const revId = crypto.randomUUID();
  await ctx.secrets.create(deployTargetSecretKey(projectID, revId), {
    ...(mergedProviderToken ? { providerToken: mergedProviderToken } : {}),
    runtimeSecrets: mergedRuntimeSecrets,
  });
  return {
    secretRevisionId: revId,
    hasProviderSecret: Boolean(mergedProviderToken),
    mergedSecretKeys: mergedRuntimeSecrets.map((s) => s.name),
  };
}

async function saveDeployTarget(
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
          .from(deployTarget)
          .where(and(eq(deployTarget.id, parsed.id), eq(deployTarget.projectId, projectID)))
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
      .update(deployTarget)
      .set({ payload, state: "active", updatedAt: now })
      .where(eq(deployTarget.id, existingRow.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to update Deploy Target.");
    return toTargetView(updated);
  }

  const [created] = await ctx.database.db
    .insert(deployTarget)
    .values({
      id: targetID,
      projectId: projectID,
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

async function removeDeployTarget(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
): Promise<{ deleted: true }> {
  await requireProjectManager(ctx, userID, projectID);
  const [updated] = await ctx.database.db
    .update(deployTarget)
    .set({ state: "archived", updatedAt: new Date() })
    .where(and(eq(deployTarget.id, targetID), eq(deployTarget.projectId, projectID)))
    .returning({ id: deployTarget.id });
  if (!updated) throw new CommandError("not-found", "Deploy Target not found.");
  return { deleted: true };
}

async function scaffoldTargetInfra(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
): Promise<{ branch: string; commitSha: string; files: string[] }> {
  await requireSystemAuthority(ctx, userID, projectID);
  if (!ctx.forge || !ctx.forgeOwner) {
    throw new CommandError("unavailable", "Project Git repository is not configured.");
  }

  const [{ target }, proj] = await Promise.all([
    loadActiveTargetRow(ctx, projectID, targetID),
    loadProjectMeta(ctx, projectID),
  ]);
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

async function testTargetConnection(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  targetID: string,
): Promise<DeployTargetConnectionTestResult> {
  await requireSystemAuthority(ctx, userID, projectID);
  const [{ target, rawTargetPayload }, proj] = await Promise.all([
    loadActiveTargetRow(ctx, projectID, targetID),
    loadProjectMeta(ctx, projectID),
  ]);
  const credentials = await loadTargetCredentials(
    ctx,
    projectID,
    rawTargetPayload.secretRevisionId,
  );
  const projectSlug = proj?.slug ?? "app";
  return runDeployTargetConnectionTest({
    projectSlug,
    target,
    secretStoreConfigured: ctx.secrets.configured,
    credentials,
    oidcIssuer: ctx.oidcIssuer,
    mintOidcToken: () => mintOidcTokenIfNeeded(ctx, projectID, projectSlug, target),
    doFetch: ctx.doFetch,
  });
}

async function verifyDraftTargetConnection(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
  rawInput: DeployTargetVerifyDraftInput,
): Promise<DeployTargetConnectionTestResult> {
  await requireProjectManager(ctx, userID, projectID);
  const parsed = deployTargetVerifyDraftInput.parse(rawInput);
  const proj = await loadProjectMeta(ctx, projectID);
  const projectSlug = proj?.slug ?? "app";
  const token = parsed.providerToken?.trim();
  const draftTarget = {
    id: crypto.randomUUID(),
    slug: deployTargetSlug(parsed.name),
    provider: parsed.provider,
    environment: parsed.environment,
    authMode: parsed.authMode,
    oidcRoleArn: parsed.oidcRoleArn?.trim() || null,
    hasProviderSecret: Boolean(token),
    stateBackendMode: "garage" as const,
    stateBackendUrl: null,
  };
  return runDeployTargetConnectionTest({
    projectSlug,
    target: draftTarget,
    secretStoreConfigured: ctx.secrets.configured,
    isDraft: true,
    credentials: token ? { providerToken: token, runtimeSecrets: [] } : undefined,
    oidcIssuer: ctx.oidcIssuer,
    mintOidcToken: () => mintOidcTokenIfNeeded(ctx, projectID, projectSlug, draftTarget),
    doFetch: ctx.doFetch,
  });
}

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
