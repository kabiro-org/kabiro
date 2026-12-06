import { z } from "zod";
import { slugifyAgentName } from "./agents";

export const deployTargetProvider = z.enum([
  "kubernetes",
  "aws",
  "azure",
  "cloudflare",
  "gcp",
  "hetzner",
]);
export type DeployTargetProvider = z.infer<typeof deployTargetProvider>;

export const PULUMI_PROVIDER_PACKAGES: Readonly<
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

export const deployTargetEnvironment = z.enum(["development", "staging", "production"]);
export type DeployTargetEnvironment = z.infer<typeof deployTargetEnvironment>;

export const deployTargetAuthMode = z.enum(["oidc", "token"]);
export type DeployTargetAuthMode = z.infer<typeof deployTargetAuthMode>;

export const deployPlanAction = z.enum(["create", "update", "replace", "delete", "same"]);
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

export function providerSupportsOidc(provider: DeployTargetProvider): boolean {
  return provider === "aws" || provider === "gcp" || provider === "azure";
}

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
      .refine((v) => !v.includes("..") && !v.startsWith("/"), "Relative folder path required")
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

export const deployPlanResourceSchema = z.object({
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

export const deployExecutionModeSchema = z.enum(["kubernetes-pod", "local-pulumi", "preview"]);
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

export const storedRunnerHandleSchema = z.object({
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

export const deployTargetVerifyDraftInput = z.object({
  name: z.string().trim().min(1).max(80).default("Target"),
  provider: deployTargetProvider,
  environment: deployTargetEnvironment,
  authMode: deployTargetAuthMode.default("token"),
  oidcRoleArn: z.string().trim().max(300).optional(),
  providerToken: z.string().max(65_536).optional(),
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

export type ProviderSetupGuide = {
  title: string;
  steps: string[];
  consoleUrl?: string | undefined;
  consoleLabel?: string | undefined;
  language?: "json" | "bash" | undefined;
  fileName?: string | undefined;
  snippet?: string | undefined;
};

export function buildProviderSetupSnippet(input: {
  provider: DeployTargetProvider;
  authMode?: DeployTargetAuthMode | undefined;
  issuerUrl: string;
  subject: string;
}): ProviderSetupGuide {
  const issuer = input.issuerUrl.replace(/\/+$/, "");
  const host = issuer.replace(/^https?:\/\//i, "");
  const mode: DeployTargetAuthMode =
    input.authMode ?? (providerSupportsOidc(input.provider) ? "oidc" : "token");

  if (input.provider === "aws") {
    if (mode === "token") {
      return {
        title: "AWS Scoped IAM Access Key",
        consoleUrl: "https://console.aws.amazon.com/iam/home#/users",
        consoleLabel: "Open AWS IAM Console",
        steps: [
          "Create a dedicated IAM user scoped to the resources this project deploys (avoid AdministratorAccess).",
          "Generate an Access Key and paste the Access Key ID and Secret Access Key above.",
        ],
        language: "bash",
        fileName: "setup-aws.sh",
        snippet: [
          "aws iam create-user --user-name kabiro-deployer",
          "aws iam create-access-key --user-name kabiro-deployer",
        ].join("\n"),
      };
    }
    return {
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
              Principal: {
                Federated: `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/${host}`,
              },
              Action: "sts:AssumeRoleWithWebIdentity",
              Condition: {
                StringEquals: {
                  [`${host}:aud`]: "sts.amazonaws.com",
                  [`${host}:sub`]: input.subject,
                },
              },
            },
          ],
        },
        null,
        2,
      ),
    };
  }

  if (input.provider === "gcp") {
    if (mode === "token") {
      return {
        title: "GCP Scoped Service Account Key",
        consoleUrl: "https://console.cloud.google.com/iam-admin/serviceaccounts",
        consoleLabel: "Open GCP Service Accounts",
        steps: [
          "Create a project-scoped service account and export its JSON key.",
          "Upload or paste the downloaded JSON key file above.",
        ],
        language: "bash",
        fileName: "setup-gcp.sh",
        snippet: [
          'gcloud iam service-accounts create kabiro-deployer --display-name="Kabiro Deployer"',
          'gcloud iam service-accounts keys create kabiro-key.json --iam-account="kabiro-deployer@<PROJECT_ID>.iam.gserviceaccount.com"',
        ].join("\n"),
      };
    }
    return {
      title: "GCP Workload Identity Pool Provider (OIDC)",
      consoleUrl: "https://console.cloud.google.com/iam-admin/workload-identity-pools",
      consoleLabel: "Open GCP Workload Identity",
      steps: [
        "Run the command below to create an OIDC provider restricted to this target's subject.",
        "Paste the Workload Identity Provider resource name and Service Account email above.",
      ],
      language: "bash",
      fileName: "setup-gcp-oidc.sh",
      snippet: [
        "gcloud iam workload-identity-pools providers create-oidc kabiro \\",
        "  --location=global \\",
        "  --workload-identity-pool=kabiro-pool \\",
        `  --issuer-uri="${issuer}" \\`,
        '  --allowed-audiences="https://iam.googleapis.com" \\',
        `  --attribute-mapping="google.subject=assertion.sub" \\`,
        `  --attribute-condition="assertion.sub=='${input.subject}'"`,
      ].join("\n"),
    };
  }

  if (input.provider === "azure") {
    if (mode === "token") {
      return {
        title: "Azure Scoped Service Principal",
        consoleUrl:
          "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
        consoleLabel: "Open Azure App Registrations",
        steps: [
          "Create a resource-group-scoped service principal with the command below.",
          "Copy appId (Client ID), password (Client Secret), tenant (Tenant ID), and Subscription ID above.",
        ],
        language: "bash",
        fileName: "setup-azure.sh",
        snippet:
          'az ad sp create-for-rbac --name "kabiro-deployer" --role Contributor --scopes /subscriptions/<SUBSCRIPTION_ID>/resourceGroups/<RESOURCE_GROUP>',
      };
    }
    return {
      title: "Azure Entra ID Federated Credential (OIDC)",
      consoleUrl:
        "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
      consoleLabel: "Open Azure App Registrations",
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
          subject: input.subject,
          audiences: ["api://AzureADTokenExchange"],
        },
        null,
        2,
      ),
    };
  }

  if (input.provider === "kubernetes") {
    return {
      title: "Scoped Kubernetes ServiceAccount",
      steps: [
        "Create a dedicated namespace and least-privilege ServiceAccount (avoid cluster-admin).",
        "Export a scoped kubeconfig for that ServiceAccount and upload or paste it above.",
      ],
      language: "bash",
      fileName: "setup-k8s.sh",
      snippet: [
        "kubectl create namespace <app-namespace>",
        "kubectl -n <app-namespace> create sa kabiro-deployer",
        "kubectl -n <app-namespace> create rolebinding kabiro-deployer --clusterrole=edit --serviceaccount=<app-namespace>:kabiro-deployer",
      ].join("\n"),
    };
  }

  if (input.provider === "cloudflare") {
    return {
      title: "Cloudflare Scoped API Token",
      consoleUrl: "https://dash.cloudflare.com/profile/api-tokens",
      consoleLabel: "Open Cloudflare API Tokens",
      steps: [
        "Open Cloudflare Dashboard → Profile → API Tokens → Create Custom Token.",
        "Grant Account: Workers Scripts (Edit), D1/R2 as needed, and Zone: DNS (Edit).",
        "Paste the generated token above — Kabiro auto-detects your Account ID on verify.",
      ],
    };
  }

  return {
    title: "Hetzner Cloud Project Token",
    consoleUrl: "https://console.hetzner.cloud/",
    consoleLabel: "Open Hetzner Cloud Console",
    steps: [
      "Open Hetzner Cloud Console and select the project for this environment.",
      "Go to Security → API Tokens → Generate API Token with Read & Write permissions.",
      "Paste the token above — it is sealed write-only inside OpenBao.",
    ],
  };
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
      dependencies: {
        "@pulumi/pulumi": "^3.160.0",
        [providerInfo.pkg]: providerInfo.version,
      },
    },
    null,
    2,
  );

  return [
    {
      path: `${dir}/Pulumi.yaml`,
      content: [
        `name: ${input.projectSlug}`,
        "runtime:",
        "  name: nodejs",
        "  options:",
        "    typescript: true",
        "description: Managed by Kabiro Deploy Targets",
        "",
      ].join("\n"),
    },
    {
      path: `${dir}/package.json`,
      content: `${pkgJson}\n`,
    },
    {
      path: `${dir}/index.ts`,
      content: [
        'import * as pulumi from "@pulumi/pulumi";',
        `// Target provider package: ${providerInfo.pkg}`,
        "",
        "const config = new pulumi.Config();",
        "const environment = process.env.KABIRO_ENVIRONMENT || pulumi.getStack();",
        'const releaseVersion = process.env.KABIRO_RELEASE_VERSION || "0.0.0-dev";',
        'const releaseImage = process.env.KABIRO_RELEASE_IMAGE || config.get("image") || "";',
        'const otelEndpoint = process.env.KABIRO_OTEL_ENDPOINT || "";',
        'const otelHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS || "";',
        "",
        "export const runtimeEnv = {",
        '  NODE_ENV: environment === "production" ? "production" : "staging",',
        "  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: otelEndpoint,",
        "  OTEL_EXPORTER_OTLP_HEADERS: otelHeaders,",
        "  KABIRO_OTEL_ENDPOINT: otelEndpoint,",
        '  OTEL_RESOURCE_ATTRIBUTES: "service.version=" + releaseVersion + ",deployment.environment.name=" + environment,',
        "};",
        "",
        "export const deployedVersion = releaseVersion;",
        "export const deployedImage = releaseImage;",
        "export const targetEnvironment = environment;",
        'export const configuredUrl = config.get("publicUrl") || "";',
        "",
      ].join("\n"),
    },
  ];
}
