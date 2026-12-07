import { z } from "zod";
import { slugifyAgentName } from "./agents";
import {
  type DeployTargetAuthMode,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  deployTargetAuthMode,
  deployTargetEnvironment,
  deployTargetProvider,
  providerSupportsOidc,
} from "./deploy-targets-providers";

export {
  buildProviderSetupSnippet,
  generatePulumiStarterFiles,
  type ProviderSetupGuide,
} from "./deploy-targets-guides";
export {
  type DeployTargetAuthMode,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  PROVIDER_CONFIG_FIELDS,
  providerSupportsOidc,
} from "./deploy-targets-providers";

const deployPlanAction = z.enum(["create", "update", "replace", "delete", "same"]);
export type DeployPlanAction = z.infer<typeof deployPlanAction>;

export const deployPromotionState = z.enum([
  "planning",
  "plan_ready",
  "plan_failed",
  "applying",
  "succeeded",
  "failed",
  "uncertain",
  "cancelled",
]);
export type DeployPromotionState = z.infer<typeof deployPromotionState>;

const envKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Invalid environment variable name");

const stackConfigKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, "Invalid stack configuration key");

export const deployTargetSaveInput = z
  .object({
    id: z.uuid().optional(),
    name: z.string().trim().min(1).max(80),
    provider: deployTargetProvider,
    environment: deployTargetEnvironment,
    stackName: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/i, "Stack name may contain letters, numbers, ., _, -")
      .optional(),
    workingDir: z
      .string()
      .trim()
      .max(120)
      .regex(
        /^[a-zA-Z0-9._/-]+$/,
        "Relative folder path may only contain letters, numbers, ., _, -, and /",
      )
      .refine(
        (v) => !v.startsWith("/") && !v.split("/").includes(".."),
        "Relative folder path required",
      )
      .default("infra"),
    authMode: deployTargetAuthMode.default("token"),
    oidcRoleArn: z.string().trim().max(300).optional(),
    /** Write-only provider credential payload sealed in OpenBao (never returned). */
    providerToken: z.string().max(65_536).optional(),
    /** Write-only runtime secrets sealed in OpenBao (never returned). */
    runtimeSecrets: z
      .array(
        z.object({
          name: envKeySchema,
          value: z.string().max(65_536),
        }),
      )
      .max(64)
      .optional(),
    /** Runtime secret keys to delete from OpenBao on save. */
    removeSecretKeys: z.array(envKeySchema).max(64).optional(),
    /** Non-secret Pulumi stack configuration values (e.g. region, accountId, ecsClusterArn). */
    stackConfig: z
      .record(stackConfigKeySchema, z.string().max(4_096))
      .refine((obj) => Object.keys(obj).length <= 64, "At most 64 stack config keys are supported")
      .optional(),
    /** Advanced (optional): external state bucket URL; empty = automatic Kabiro Garage state. */
    stateBackendUrl: z
      .string()
      .trim()
      .max(500)
      .refine(
        (v) => v === "" || /^(?:s3|gs|azblob|https?):\/\/\S+$/i.test(v),
        "State backend must be an s3://, gs://, azblob://, or https:// URL",
      )
      .optional(),
    /** Advanced (optional): external secret store names referenced by enterprise IaC. */
    externalSecretRefs: z.array(z.string().trim().min(1).max(160)).max(64).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.authMode === "oidc" && !providerSupportsOidc(val.provider)) {
      ctx.addIssue({
        code: "custom",
        path: ["authMode"],
        message: `${val.provider} does not support OIDC authentication; use a scoped token or kubeconfig.`,
      });
    }
  });
export type DeployTargetSaveInput = z.input<typeof deployTargetSaveInput>;

export type DeployReleaseArtifactRef = {
  kind: "image" | "chart" | "file";
  name: string;
  digest: string;
  imageRef?: string | undefined;
  filename?: string | undefined;
};

/**
 * Exposes confirmed Release artifact digests & OCI image refs as deterministic
 * runner environment variables so IaC deploys the exact immutable Release build.
 */
export function buildReleaseArtifactEnv(
  artifacts: readonly DeployReleaseArtifactRef[],
): Record<string, string> {
  if (artifacts.length === 0) return {};
  const env: Record<string, string> = {
    KABIRO_RELEASE_ARTIFACTS_JSON: JSON.stringify(artifacts),
  };
  const images = artifacts.filter((a) => a.kind === "image" && a.imageRef);
  if (images[0]?.imageRef) {
    env["KABIRO_RELEASE_IMAGE"] = images[0].imageRef;
  }
  for (const img of images) {
    if (!img.imageRef) continue;
    const key = img.name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (key) env[`KABIRO_RELEASE_IMAGE_${key}`] = img.imageRef;
  }
  return env;
}

const deployPlanResourceSchema = z.object({
  urn: z.string().min(1).max(300),
  type: z.string().min(1).max(160),
  name: z.string().min(1).max(120),
  action: deployPlanAction,
  detail: z.string().max(400).optional(),
});
export type DeployPlanResource = z.infer<typeof deployPlanResourceSchema>;

export const deployPlanDiffSchema = z.object({
  engine: z.enum(["pulumi", "synthesized"]).default("pulumi"),
  refreshed: z.boolean().default(false),
  driftDetected: z.boolean().default(false),
  resources: z.array(deployPlanResourceSchema).max(200),
  summary: z.object({
    create: z.number().int().nonnegative(),
    update: z.number().int().nonnegative(),
    replace: z.number().int().nonnegative(),
    delete: z.number().int().nonnegative(),
  }),
  outputs: z.record(z.string(), z.string()).default({}),
  urls: z.array(z.string()).default([]),
});
export type DeployPlanDiff = z.infer<typeof deployPlanDiffSchema>;

const deployExecutionModeSchema = z.enum(["kubernetes-pod", "local-pulumi", "preview"]);
export type DeployExecutionMode = z.infer<typeof deployExecutionModeSchema>;

export const storedTargetPayloadSchema = z.object({
  name: z.string(),
  slug: z.string(),
  provider: deployTargetProvider,
  environment: deployTargetEnvironment,
  stackName: z.string(),
  workingDir: z.string().default("infra"),
  authMode: deployTargetAuthMode,
  oidcRoleArn: z.string().nullable().default(null),
  hasProviderSecret: z.boolean().default(false),
  secretKeys: z.array(z.string()).default([]),
  secretRevisionId: z.string().nullable().default(null),
  stackConfig: z.record(z.string(), z.string()).default({}),
  stateBackendUrl: z.string().nullable().default(null),
  externalSecretRefs: z.array(z.string()).default([]),
});
export type StoredTargetPayload = z.infer<typeof storedTargetPayloadSchema>;

export const storedTargetResultSchema = z
  .object({
    lastReleaseVersion: z.string().nullable().optional(),
    lastCommitSha: z.string().nullable().optional(),
    lastDeployedAt: z.string().nullable().optional(),
    liveUrls: z.array(z.string()).optional(),
  })
  .loose();

const storedRunnerHandleSchema = z.object({
  namespace: z.string().min(1),
  podName: z.string().min(1),
  mode: z.enum(["plan", "apply"]),
  startedAt: z.string(),
  deadlineAt: z.string(),
});
export type StoredRunnerHandle = z.infer<typeof storedRunnerHandleSchema>;

export const storedPromotionPayloadSchema = z.object({
  targetId: z.string(),
  releaseId: z.string().nullable().default(null),
  releaseVersion: z.string(),
  commitSha: z.string(),
  executionMode: deployExecutionModeSchema.optional(),
  planHash: z.string().nullable().default(null),
  plan: deployPlanDiffSchema.nullable().default(null),
  plannedBy: z.string().nullable().default(null),
  approvedBy: z.string().nullable().default(null),
  approvedAt: z.string().nullable().default(null),
  runnerHandle: storedRunnerHandleSchema.nullable().optional(),
});
export type StoredPromotionPayload = z.infer<typeof storedPromotionPayloadSchema>;

export const storedPromotionResultSchema = z
  .object({
    liveUrls: z.array(z.string()).optional(),
    summaryMessage: z.string().optional(),
    logs: z.string().optional(),
  })
  .loose();

export type DeployTargetView = {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  provider: DeployTargetProvider;
  environment: DeployTargetEnvironment;
  stackName: string;
  workingDir: string;
  authMode: DeployTargetAuthMode;
  oidcRoleArn: string | null;
  hasProviderSecret: boolean;
  secretKeys: string[];
  stackConfig: Record<string, string>;
  stateBackendMode: "garage" | "external";
  stateBackendUrl: string | null;
  externalSecretRefs: string[];
  lastReleaseVersion: string | null;
  lastCommitSha: string | null;
  lastDeployedAt: string | null;
  liveUrls: string[];
  createdAt: string;
  updatedAt: string;
};

export type DeployPromotionView = {
  id: string;
  projectId: string;
  targetId: string;
  releaseId: string | null;
  releaseVersion: string;
  commitSha: string;
  state: DeployPromotionState;
  executionMode: DeployExecutionMode;
  planHash: string | null;
  plan: DeployPlanDiff | null;
  liveUrls: string[];
  summaryMessage: string;
  logs: string;
  plannedBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export function isDryRunPromotion(
  promo:
    | {
        executionMode: DeployExecutionMode;
        plan: { engine: "pulumi" | "synthesized" } | null;
      }
    | null
    | undefined,
): boolean {
  if (!promo) return true;
  return promo.executionMode === "preview" || promo.plan?.engine !== "pulumi";
}

export function canApplyPromotion(
  promo:
    | {
        state: DeployPromotionState;
        executionMode: DeployExecutionMode;
        plan: { engine: "pulumi" | "synthesized" } | null;
        planHash: string | null;
      }
    | null
    | undefined,
  runnerConfigured: boolean,
): boolean {
  if (!promo || !runnerConfigured) return false;
  return promo.state === "plan_ready" && Boolean(promo.planHash) && !isDryRunPromotion(promo);
}

export function deployTargetSlug(name: string): string {
  return slugifyAgentName(name);
}

export function canonicalDeployPlanPayload(input: {
  targetId: string;
  releaseVersion: string;
  commitSha: string;
  plan: DeployPlanDiff;
}): string {
  return JSON.stringify({
    targetId: input.targetId,
    releaseVersion: input.releaseVersion,
    commitSha: input.commitSha,
    summary: input.plan.summary,
    resources: input.plan.resources.map((r) => ({
      urn: r.urn,
      type: r.type,
      name: r.name,
      action: r.action,
    })),
  });
}

export function canApproveDeployTarget(
  environment: DeployTargetEnvironment,
  authority: { develop: boolean; manage: boolean },
): boolean {
  if (environment === "production") return authority.manage;
  return authority.develop || authority.manage;
}

export function summarizeDeployPlan(
  resources: readonly DeployPlanResource[],
): DeployPlanDiff["summary"] {
  const summary = { create: 0, update: 0, replace: 0, delete: 0 };
  for (const r of resources) {
    if (r.action === "create") summary.create += 1;
    else if (r.action === "update") summary.update += 1;
    else if (r.action === "replace") summary.replace += 1;
    else if (r.action === "delete") summary.delete += 1;
  }
  return summary;
}

export const deployTargetVerifyDraftInput = z
  .object({
    name: z.string().trim().min(1).max(80).default("Target"),
    provider: deployTargetProvider,
    environment: deployTargetEnvironment,
    authMode: deployTargetAuthMode.default("token"),
    oidcRoleArn: z.string().trim().max(300).optional(),
    providerToken: z.string().max(65_536).optional(),
  })
  .strict();
export type DeployTargetVerifyDraftInput = z.input<typeof deployTargetVerifyDraftInput>;

export type DeployTargetConnectionTestResult = {
  ok: boolean;
  mode: "live" | "validated";
  summary: string;
  checkedAt: string;
  details: string[];
  discoveredConfig?: Record<string, string> | undefined;
};
