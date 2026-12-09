import { slugifyAgentName } from "./project-agents";
import { nonEmpty, nonNegInt, trimmed, trimmedOpt } from "./schema-primitives";
import { z } from "zod";

const deployTargetProvider = z.enum(["kubernetes", "aws", "azure", "cloudflare", "gcp", "hetzner"]);

export type DeployTargetProvider = z.infer<typeof deployTargetProvider>;

const PULUMI_PROVIDER_PACKAGES: Readonly<
  Record<DeployTargetProvider, { pkg: string; version: string; alias: string }>
> = {
  kubernetes: { pkg: "@pulumi/kubernetes", version: "^4.21.0", alias: "k8s" },
  aws: { pkg: "@pulumi/aws", version: "^6.70.0", alias: "aws" },
  azure: { pkg: "@pulumi/azure-native", version: "^2.89.0", alias: "azure" },
  cloudflare: { pkg: "@pulumi/cloudflare", version: "^5.49.0", alias: "cloudflare" },
  gcp: { pkg: "@pulumi/gcp", version: "^8.20.0", alias: "gcp" },
  hetzner: { pkg: "@pulumi/hcloud", version: "^1.23.0", alias: "hcloud" },
};

export type ProviderConfigFieldSpec = {
  key: string;
  label: string;
  placeholder: string;
  required?: boolean;
};

export const PROVIDER_CONFIG_FIELDS: Readonly<
  Record<DeployTargetProvider, readonly ProviderConfigFieldSpec[]>
> = {
  hetzner: [{ key: "region", label: "Location", placeholder: "fsn1" }],
  cloudflare: [],
  aws: [{ key: "region", label: "AWS Region", placeholder: "eu-central-1" }],
  gcp: [{ key: "region", label: "GCP Region", placeholder: "europe-west3" }],
  azure: [{ key: "region", label: "Azure Region", placeholder: "westeurope" }],
  kubernetes: [],
};

const deployTargetEnvironment = z.enum(["development", "staging", "production"]);

export type DeployTargetEnvironment = z.infer<typeof deployTargetEnvironment>;

const deployTargetAuthMode = z.enum(["oidc", "token"]);

export type DeployTargetAuthMode = z.infer<typeof deployTargetAuthMode>;

export function providerSupportsOidc(provider: DeployTargetProvider): boolean {
  return provider === "aws" || provider === "gcp" || provider === "azure";
}

export type ProviderSetupGuide = {
  title: string;
  steps: string[];
  consoleUrl?: string | undefined;
  consoleLabel?: string | undefined;
  language?: "json" | "bash" | undefined;
  fileName?: string | undefined;
  snippet?: string | undefined;
};

type GuideContext = { mode: DeployTargetAuthMode; issuer: string; host: string; subject: string };

const PROVIDER_GUIDES: Record<DeployTargetProvider, (ctx: GuideContext) => ProviderSetupGuide> = {
  aws: ({ mode, host, subject }) =>
    mode === "token"
      ? {
          title: "AWS Scoped IAM Access Key",
          consoleUrl: "https://console.aws.amazon.com/iam/home#/users",
          consoleLabel: "Open AWS IAM Console",
          steps: [
            "Create a dedicated IAM user scoped to the resources this project deploys (avoid AdministratorAccess).",
            "Generate an Access Key and paste the Access Key ID and Secret Access Key above.",
          ],
          language: "bash",
          fileName: "setup-aws.sh",
          snippet:
            "aws iam create-user --user-name kabiro-deployer\naws iam create-access-key --user-name kabiro-deployer",
        }
      : {
          title: "AWS IAM Role Trust Policy (OIDC)",
          consoleUrl: "https://console.aws.amazon.com/iam/home#/roles",
          consoleLabel: "Open AWS IAM Roles",
          steps: [
            "Register the Kabiro OIDC Issuer URL under IAM → Identity providers.",
            "Create an IAM Role using the Trust Policy JSON below, then paste the Role ARN above.",
          ],
          language: "json",
          fileName: "trust-policy.json",
          snippet: JSON.stringify(
            {
              Version: "2012-10-17",
              Statement: [
                {
                  Effect: "Allow",
                  Principal: { Federated: `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/${host}` },
                  Action: "sts:AssumeRoleWithWebIdentity",
                  Condition: {
                    StringEquals: {
                      [`${host}:aud`]: "sts.amazonaws.com",
                      [`${host}:sub`]: subject,
                    },
                  },
                },
              ],
            },
            null,
            2,
          ),
        },
  gcp: ({ mode, issuer, subject }) =>
    mode === "token"
      ? {
          title: "GCP Scoped Service Account Key",
          consoleUrl: "https://console.cloud.google.com/iam-admin/serviceaccounts",
          consoleLabel: "Open GCP Service Accounts",
          steps: [
            "Create a project-scoped service account and export its JSON key.",
            "Upload or paste the downloaded JSON key file above.",
          ],
          language: "bash",
          fileName: "setup-gcp.sh",
          snippet:
            'gcloud iam service-accounts create kabiro-deployer --display-name="Kabiro Deployer"\ngcloud iam service-accounts keys create kabiro-key.json --iam-account="kabiro-deployer@<PROJECT_ID>.iam.gserviceaccount.com"',
        }
      : {
          title: "GCP Workload Identity Pool Provider (OIDC)",
          consoleUrl: "https://console.cloud.google.com/iam-admin/workload-identity-pools",
          consoleLabel: "Open GCP Workload Identity",
          steps: [
            "Run the command below to create an OIDC provider restricted to this target's subject.",
            "Paste the Workload Identity Provider resource name and Service Account email above.",
          ],
          language: "bash",
          fileName: "setup-gcp-oidc.sh",
          snippet: `gcloud iam workload-identity-pools providers create-oidc kabiro \\
  --location=global \\
  --workload-identity-pool=kabiro-pool \\
  --issuer-uri="${issuer}" \\
  --allowed-audiences="https://iam.googleapis.com" \\
  --attribute-mapping="google.subject=assertion.sub" \\
  --attribute-condition="assertion.sub=='${subject}'"`,
        },
  azure: ({ mode, issuer, subject }) => {
    const base = {
      consoleUrl:
        "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
      consoleLabel: "Open Azure App Registrations",
    };
    return mode === "token"
      ? {
          ...base,
          title: "Azure Scoped Service Principal",
          steps: [
            "Create a resource-group-scoped service principal with the command below.",
            "Copy appId (Client ID), password (Client Secret), tenant (Tenant ID), and Subscription ID above.",
          ],
          language: "bash",
          fileName: "setup-azure.sh",
          snippet:
            'az ad sp create-for-rbac --name "kabiro-deployer" --role Contributor --scopes /subscriptions/<SUBSCRIPTION_ID>/resourceGroups/<RESOURCE_GROUP>',
        }
      : {
          ...base,
          title: "Azure Entra ID Federated Credential (OIDC)",
          steps: [
            "Open your App Registration → Certificates & secrets → Federated credentials.",
            "Add a federated credential with the Issuer, Subject, and Audience below, then paste the IDs above.",
          ],
          language: "json",
          fileName: "federated-credential.json",
          snippet: JSON.stringify(
            {
              name: "kabiro-deploy-target",
              issuer,
              subject,
              audiences: ["api://AzureADTokenExchange"],
            },
            null,
            2,
          ),
        };
  },
  kubernetes: () => ({
    title: "Scoped Kubernetes ServiceAccount",
    steps: [
      "Create a dedicated namespace and least-privilege ServiceAccount (avoid cluster-admin).",
      "Export a scoped kubeconfig for that ServiceAccount and upload or paste it above.",
    ],
    language: "bash",
    fileName: "setup-k8s.sh",
    snippet: `kubectl create namespace <app-namespace>
kubectl -n <app-namespace> create sa kabiro-deployer
kubectl -n <app-namespace> create rolebinding kabiro-deployer --clusterrole=edit --serviceaccount=<app-namespace>:kabiro-deployer`,
  }),
  cloudflare: () => ({
    title: "Cloudflare Scoped API Token",
    consoleUrl: "https://dash.cloudflare.com/profile/api-tokens",
    consoleLabel: "Open Cloudflare API Tokens",
    steps: [
      "Open Cloudflare Dashboard → Profile → API Tokens → Create Custom Token.",
      "Grant Account: Workers Scripts (Edit), D1/R2 as needed, and Zone: DNS (Edit).",
      "Paste the generated token above — Kabiro auto-detects your Account ID on verify.",
    ],
  }),
  hetzner: () => ({
    title: "Hetzner Cloud Project Token",
    consoleUrl: "https://console.hetzner.cloud/",
    consoleLabel: "Open Hetzner Cloud Console",
    steps: [
      "Open Hetzner Cloud Console and select the project for this environment.",
      "Go to Security → API Tokens → Generate API Token with Read & Write permissions.",
      "Paste the token above — it is sealed write-only inside OpenBao.",
    ],
  }),
};

export function buildProviderSetupSnippet(input: {
  provider: DeployTargetProvider;
  authMode?: DeployTargetAuthMode | undefined;
  issuerUrl: string;
  subject: string;
}): ProviderSetupGuide {
  const issuer = input.issuerUrl.replace(/\/+$/, "");
  return PROVIDER_GUIDES[input.provider]({
    mode: input.authMode ?? (providerSupportsOidc(input.provider) ? "oidc" : "token"),
    issuer,
    host: issuer.replace(/^https?:\/\//i, ""),
    subject: input.subject,
  });
}

export function generatePulumiStarterFiles(input: {
  projectSlug: string;
  provider: DeployTargetProvider;
  workingDir?: string | undefined;
}): Array<{ path: string; content: string }> {
  const dir = (input.workingDir?.trim() || "infra").replace(/^\/+|\/+$/g, "");
  const providerInfo = PULUMI_PROVIDER_PACKAGES[input.provider];
  const pkgJson = JSON.stringify(
    {
      name: `${input.projectSlug}-infra`,
      private: true,
      main: "index.ts",
      dependencies: { "@pulumi/pulumi": "^3.160.0", [providerInfo.pkg]: providerInfo.version },
    },
    null,
    2,
  );
  return [
    {
      path: `${dir}/Pulumi.yaml`,
      content: `name: ${input.projectSlug}
runtime:
  name: nodejs
  options:
    typescript: true
description: Managed by Kabiro Deploy Targets
`,
    },
    { path: `${dir}/package.json`, content: `${pkgJson}\n` },
    {
      path: `${dir}/index.ts`,
      content: `import * as pulumi from "@pulumi/pulumi";
// Target provider package: ${providerInfo.pkg}

const config = new pulumi.Config();
const environment = process.env.KABIRO_ENVIRONMENT || pulumi.getStack();
const releaseVersion = process.env.KABIRO_RELEASE_VERSION || "0.0.0-dev";
const releaseImage = process.env.KABIRO_RELEASE_IMAGE || config.get("image") || "";
const otelEndpoint = process.env.KABIRO_OTEL_ENDPOINT || "";
const otelHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS || "";

export const runtimeEnv = {
  NODE_ENV: environment === "production" ? "production" : "staging",
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: otelEndpoint,
  OTEL_EXPORTER_OTLP_HEADERS: otelHeaders,
  KABIRO_OTEL_ENDPOINT: otelEndpoint,
  OTEL_RESOURCE_ATTRIBUTES: "service.version=" + releaseVersion + ",deployment.environment.name=" + environment,
};

export const deployedVersion = releaseVersion;
export const deployedImage = releaseImage;
export const targetEnvironment = environment;
export const configuredUrl = config.get("publicUrl") || "";
`,
    },
  ];
}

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

const authTargetFields = {
  provider: deployTargetProvider,
  environment: deployTargetEnvironment,
  authMode: deployTargetAuthMode.default("token"),
  oidcRoleArn: trimmedOpt(300).optional(),
  providerToken: z.string().max(65_536).optional(),
};

export const deployTargetSaveInput = z
  .strictObject({
    id: z.uuid().optional(),
    name: trimmed(80),
    ...authTargetFields,
    stackName: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/i, "Stack name may contain letters, numbers, ., _, -")
      .optional(),
    workingDir: trimmedOpt(120)
      .regex(
        /^[a-zA-Z0-9._/-]+$/,
        "Relative folder path may only contain letters, numbers, ., _, -, and /",
      )
      .refine(
        (v) => !v.startsWith("/") && !v.split("/").includes(".."),
        "Relative folder path required",
      )
      .default("infra"),
    runtimeSecrets: z
      .array(z.object({ name: envKeySchema, value: z.string().max(65_536) }))
      .max(64)
      .optional(),
    removeSecretKeys: z.array(envKeySchema).max(64).optional(),
    stackConfig: z
      .record(stackConfigKeySchema, z.string().max(4_096))
      .refine((obj) => Object.keys(obj).length <= 64, "At most 64 stack config keys are supported")
      .optional(),
    stateBackendUrl: trimmedOpt(500)
      .refine(
        (v) => v === "" || /^(?:s3|gs|azblob|https?):\/\/\S+$/i.test(v),
        "State backend must be an s3://, gs://, azblob://, or https:// URL",
      )
      .optional(),
    externalSecretRefs: z.array(trimmed(160)).max(64).optional(),
  })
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
  const env: Record<string, string> = { KABIRO_RELEASE_ARTIFACTS_JSON: JSON.stringify(artifacts) };
  const images = artifacts.filter((a) => a.kind === "image" && a.imageRef);
  if (images[0]?.imageRef) env["KABIRO_RELEASE_IMAGE"] = images[0].imageRef;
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
  urn: nonEmpty(300),
  type: nonEmpty(160),
  name: nonEmpty(120),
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
    create: nonNegInt,
    update: nonNegInt,
    replace: nonNegInt,
    delete: nonNegInt,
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

export const storedTargetResultSchema = z.looseObject({
  lastReleaseVersion: z.string().nullable().optional(),
  lastCommitSha: z.string().nullable().optional(),
  lastDeployedAt: z.string().nullable().optional(),
  liveUrls: z.array(z.string()).optional(),
});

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

export const storedPromotionResultSchema = z.looseObject({
  liveUrls: z.array(z.string()).optional(),
  summaryMessage: z.string().optional(),
  logs: z.string().optional(),
});

export type DeployTargetView = Omit<StoredTargetPayload, "secretRevisionId"> & {
  id: string;
  projectId: string;
  stateBackendMode: "garage" | "external";
  lastReleaseVersion: string | null;
  lastCommitSha: string | null;
  lastDeployedAt: string | null;
  liveUrls: string[];
  createdAt: string;
  updatedAt: string;
};

export type DeployPromotionView = Omit<StoredPromotionPayload, "executionMode" | "runnerHandle"> & {
  id: string;
  projectId: string;
  state: DeployPromotionState;
  executionMode: DeployExecutionMode;
  liveUrls: string[];
  summaryMessage: string;
  logs: string;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const isDryRunPromotion = (
  promo:
    | { executionMode: DeployExecutionMode; plan: { engine: "pulumi" | "synthesized" } | null }
    | null
    | undefined,
): boolean => !promo || promo.executionMode === "preview" || promo.plan?.engine !== "pulumi";

export const canApplyPromotion = (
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
): boolean =>
  Boolean(
    promo &&
      runnerConfigured &&
      promo.state === "plan_ready" &&
      promo.planHash &&
      !isDryRunPromotion(promo),
  );

export const deployTargetSlug = (name: string): string => slugifyAgentName(name);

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
    resources: input.plan.resources.map(({ urn, type, name, action }) => ({
      urn,
      type,
      name,
      action,
    })),
  });
}

export const canApproveDeployTarget = (
  environment: DeployTargetEnvironment,
  authority: { develop: boolean; manage: boolean },
): boolean =>
  environment === "production" ? authority.manage : authority.develop || authority.manage;

export function summarizeDeployPlan(
  resources: readonly DeployPlanResource[],
): DeployPlanDiff["summary"] {
  const summary = { create: 0, update: 0, replace: 0, delete: 0 };
  for (const r of resources) {
    if (r.action !== "same") summary[r.action] += 1;
  }
  return summary;
}

export const deployTargetVerifyDraftInput = z.strictObject({
  name: trimmed(80).default("Target"),
  ...authTargetFields,
});

export type DeployTargetVerifyDraftInput = z.input<typeof deployTargetVerifyDraftInput>;

export type DeployTargetConnectionTestResult = {
  ok: boolean;
  mode: "live" | "validated";
  summary: string;
  checkedAt: string;
  details: string[];
  discoveredConfig?: Record<string, string> | undefined;
};
