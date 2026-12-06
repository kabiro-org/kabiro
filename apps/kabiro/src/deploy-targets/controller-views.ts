import { and, desc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { monitoringHook, operation } from "#db/schema";
import {
  type DeployPromotionState,
  type DeployPromotionView,
  type DeployReleaseArtifactRef,
  type DeployTargetView,
  type StoredPromotionPayload,
  type StoredTargetPayload,
  storedPromotionPayloadSchema,
  storedPromotionResultSchema,
  storedTargetPayloadSchema,
  storedTargetResultSchema,
} from "#domain/project/deploy-targets";
import { releaseArtifact, releasePackageOwner } from "#domain/project/release";
import type { createForgejoClient } from "#forge/forge";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import { deriveDeployOtelToken } from "../monitoring/api";
import type { KabiroDeployOidcIssuer } from "./oidc";
import type { DeployTargetSecretsStore } from "./openbao";
import type { DeployExecutionRunner } from "./pulumi-runner";

export const TARGET_KIND = "deploy.target";
export const PROMOTION_KIND = "deploy.promotion";

export type DeployTargetsControllerDeps = {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  forgeTransportOrigin?: string | undefined;
  forgePublicOrigin?: string | undefined;
  kabiroOrigin?: string | undefined;
  runtimeSecret?: string | undefined;
  secrets?: DeployTargetSecretsStore | undefined;
  runner?: DeployExecutionRunner | undefined;
  oidcIssuer?: KabiroDeployOidcIssuer | undefined;
  fetchImpl?: typeof fetch | undefined;
  ensureDefaultOtelHook?:
    | ((projectID: string, userID: string) => Promise<{ id: string; version: number } | null>)
    | undefined;
  resolveRegistryPullCredential?:
    | ((
        projectID: string,
        userID: string,
      ) => Promise<{ username: string; password: string } | null>)
    | undefined;
};

export type DeployTargetsContext = {
  database: ReturnType<typeof createDatabase>;
  forge: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner: string | undefined;
  forgeTransportOrigin: string | undefined;
  forgePublicOrigin: string | undefined;
  kabiroOrigin: string | undefined;
  runtimeSecret: string | undefined;
  secrets: DeployTargetSecretsStore;
  runner: DeployExecutionRunner;
  oidcIssuer: KabiroDeployOidcIssuer | undefined;
  doFetch: typeof fetch;
  ensureDefaultOtelHook: DeployTargetsControllerDeps["ensureDefaultOtelHook"];
  resolveRegistryPullCredential: DeployTargetsControllerDeps["resolveRegistryPullCredential"];
  lastProjectPollAt: Map<string, number>;
};

export function repositoryNameFromURL(rawUrl: string): string | null {
  const match = /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim());
  return match?.[1] ?? null;
}

export function resolveCloneURL(
  rawUrl: string | null | undefined,
  transportOrigin?: string,
): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return "";
  if (!transportOrigin) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const transport = new URL(transportOrigin);
    parsed.protocol = transport.protocol;
    parsed.host = transport.host;
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function parseTargetPayload(raw: unknown): StoredTargetPayload {
  return storedTargetPayloadSchema.parse(raw);
}

export function parsePromotionPayload(raw: unknown): StoredPromotionPayload {
  return storedPromotionPayloadSchema.parse(raw);
}

export function toTargetView(row: typeof operation.$inferSelect): DeployTargetView {
  const payload = parseTargetPayload(row.payload);
  const result = storedTargetResultSchema.catch({}).parse(row.result ?? {});
  return {
    id: row.id,
    projectId: row.scopeId,
    name: payload.name,
    slug: payload.slug,
    provider: payload.provider,
    environment: payload.environment,
    stackName: payload.stackName,
    workingDir: payload.workingDir || "infra",
    authMode: payload.authMode,
    oidcRoleArn: payload.oidcRoleArn ?? null,
    hasProviderSecret: Boolean(payload.hasProviderSecret),
    secretKeys: payload.secretKeys,
    stackConfig: payload.stackConfig,
    stateBackendMode: payload.stateBackendUrl ? "external" : "garage",
    stateBackendUrl: payload.stateBackendUrl ?? null,
    externalSecretRefs: payload.externalSecretRefs,
    lastReleaseVersion: result.lastReleaseVersion ?? null,
    lastCommitSha: result.lastCommitSha ?? null,
    lastDeployedAt: result.lastDeployedAt ?? null,
    liveUrls: result.liveUrls ?? [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toPromotionView(row: typeof operation.$inferSelect): DeployPromotionView {
  const payload = parsePromotionPayload(row.payload);
  const result = storedPromotionResultSchema.catch({}).parse(row.result ?? {});
  return {
    id: row.id,
    projectId: row.scopeId,
    targetId: payload.targetId,
    releaseId: payload.releaseId ?? null,
    releaseVersion: payload.releaseVersion,
    commitSha: payload.commitSha,
    state: row.state as DeployPromotionState,
    executionMode: payload.executionMode ?? "preview",
    planHash: payload.planHash ?? null,
    plan: payload.plan ?? null,
    liveUrls: result.liveUrls ?? [],
    summaryMessage: result.summaryMessage ?? row.error ?? "",
    logs: result.logs ?? "",
    plannedBy: payload.plannedBy ?? row.createdBy ?? null,
    approvedBy: payload.approvedBy ?? null,
    approvedAt: payload.approvedAt ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function oidcAudienceForTarget(
  target: Pick<DeployTargetView, "provider" | "oidcRoleArn">,
): string {
  if (target.provider === "gcp") {
    const partA = target.oidcRoleArn?.split("|")[0]?.trim();
    if (partA?.includes("workloadIdentityPools/")) {
      return partA.startsWith("//iam.googleapis.com/")
        ? partA
        : `//iam.googleapis.com/${partA.replace(/^\/+/, "")}`;
    }
    return "https://iam.googleapis.com";
  }
  if (target.provider === "azure") return "api://AzureADTokenExchange";
  return "sts.amazonaws.com";
}

export async function mintOidcTokenIfNeeded(
  ctx: DeployTargetsContext,
  projectID: string,
  projectSlug: string,
  target: Pick<
    DeployTargetView,
    "id" | "slug" | "provider" | "environment" | "authMode" | "oidcRoleArn"
  >,
): Promise<string | null> {
  if (target.authMode !== "oidc" || !ctx.oidcIssuer) return null;
  await ctx.oidcIssuer.ensureInitialized();
  const subject = ctx.oidcIssuer.subjectForTarget({
    projectSlug,
    targetSlug: target.slug,
    environment: target.environment,
  });
  return ctx.oidcIssuer.mintRunnerToken({
    subject,
    audience: oidcAudienceForTarget(target),
    projectId: projectID,
    targetId: target.id,
    environment: target.environment,
  });
}

export async function requireSystemAuthority(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
) {
  const access = await ctx.database.client.begin(async (sql) =>
    projectAccessIn(sql, userID, projectID),
  );
  if (!access.develop && !access.manage) {
    throw new CommandError(
      "forbidden",
      "Developer or Project Manager permission is required to access Deploy Targets.",
    );
  }
  return access;
}

export async function requireProjectManager(
  ctx: DeployTargetsContext,
  userID: string,
  projectID: string,
) {
  const access = await ctx.database.client.begin(async (sql) =>
    projectAccessIn(sql, userID, projectID),
  );
  if (!access.manage) {
    throw new CommandError(
      "forbidden",
      "Project Manager permission is required to manage Deploy Targets.",
    );
  }
  return access;
}

export async function listRawTargets(ctx: DeployTargetsContext, projectID: string) {
  return ctx.database.db
    .select()
    .from(operation)
    .where(
      and(
        eq(operation.kind, TARGET_KIND),
        eq(operation.scopeType, "project"),
        eq(operation.scopeId, projectID),
        eq(operation.state, "active"),
      ),
    )
    .orderBy(desc(operation.updatedAt));
}

export async function listRawPromotions(ctx: DeployTargetsContext, projectID: string) {
  return ctx.database.db
    .select()
    .from(operation)
    .where(
      and(
        eq(operation.kind, PROMOTION_KIND),
        eq(operation.scopeType, "project"),
        eq(operation.scopeId, projectID),
      ),
    )
    .orderBy(desc(operation.createdAt))
    .limit(30);
}

export function resolveRegistryHost(ctx: DeployTargetsContext): string {
  const registrySource = ctx.forgePublicOrigin || ctx.forgeTransportOrigin || "";
  if (!registrySource) return "";
  try {
    return new URL(registrySource).host;
  } catch {
    return "";
  }
}

export async function resolveProjectOtelCredentials(
  ctx: DeployTargetsContext,
  projectID: string,
): Promise<{ endpoint: string | null; token: string | null }> {
  if (!ctx.kabiroOrigin) return { endpoint: null, token: null };
  const [hook] = await ctx.database.db
    .select({ id: monitoringHook.id, version: monitoringHook.version })
    .from(monitoringHook)
    .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
    .limit(1);
  if (!hook) return { endpoint: null, token: null };
  const endpoint = `${ctx.kabiroOrigin.replace(/\/+$/, "")}/hooks/monitoring/${hook.id}/v1/traces`;
  const token = ctx.runtimeSecret
    ? deriveDeployOtelToken({
        signingKey: ctx.runtimeSecret,
        projectId: projectID,
        hookId: hook.id,
        hookVersion: hook.version,
      })
    : null;
  return { endpoint, token };
}

export function resolveReleaseArtifacts(
  ctx: DeployTargetsContext,
  rawArtifacts: unknown,
  projectID: string,
): DeployReleaseArtifactRef[] {
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
  const registryHost = resolveRegistryHost(ctx);
  const pkgOwner = releasePackageOwner(projectID);
  const out: DeployReleaseArtifactRef[] = [];
  for (const item of rawArtifacts) {
    const parsed = releaseArtifact.safeParse(item);
    if (!parsed.success) continue;
    const a = parsed.data;
    const imageRef =
      a.kind === "image" && registryHost
        ? `${registryHost}/${pkgOwner}/${a.name}@${a.digest}`
        : undefined;
    out.push({
      kind: a.kind,
      name: a.name,
      digest: a.digest,
      ...(imageRef ? { imageRef } : {}),
      ...(a.filename ? { filename: a.filename } : {}),
    });
  }
  return out;
}

export async function loadTargetCredentials(
  ctx: DeployTargetsContext,
  projectID: string,
  secretRevisionId: string | null,
) {
  if (!secretRevisionId || !ctx.secrets.configured) return undefined;
  return ctx.secrets.read(`deploy-targets/${projectID}/${secretRevisionId}`);
}
