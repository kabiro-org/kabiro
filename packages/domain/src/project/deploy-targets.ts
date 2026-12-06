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
]);
export type DeployPromotionState = z.infer<typeof deployPromotionState>;

const envKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Invalid environment variable name");

export const deployTargetSaveInput = z.object({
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
});
export type DeployTargetSaveInput = z.input<typeof deployTargetSaveInput>;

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
  refreshed: z.boolean().default(true),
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

export type DeployExecutionMode = "kubernetes-pod" | "local-pulumi" | "preview";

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

export type DeployTargetConnectionTestResult = {
  ok: boolean;
  mode: "live" | "validated";
  summary: string;
  checkedAt: string;
  details: string[];
};

export function providerSupportsOidc(provider: DeployTargetProvider): boolean {
  return provider === "aws" || provider === "gcp" || provider === "azure";
}

export function buildProviderSetupSnippet(input: {
  provider: DeployTargetProvider;
  issuerUrl: string;
  subject: string;
}): { title: string; language: "json" | "bash"; snippet: string } {
  const issuer = input.issuerUrl.replace(/\/+$/, "");
  const host = issuer.replace(/^https?:\/\//i, "");

  if (input.provider === "aws") {
    return {
      title: "AWS IAM Role Trust Policy (OIDC)",
      language: "json",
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
    return {
      title: "GCP Workload Identity Pool Provider (OIDC)",
      language: "bash",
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
    return {
      title: "Azure Entra ID Federated Credential (OIDC)",
      language: "json",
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
      language: "bash",
      snippet: [
        "# 1. Create an isolated target namespace & deployer account",
        "kubectl create namespace <app-namespace>",
        "kubectl -n <app-namespace> create sa kabiro-deployer",
        "",
        "# 2. Bind a namespace-scoped Role (avoid cluster-admin)",
        "# 3. Paste the generated kubeconfig in the Connection tab",
      ].join("\n"),
    };
  }

  if (input.provider === "cloudflare") {
    return {
      title: "Cloudflare Scoped API Token",
      language: "bash",
      snippet: [
        "# 1. Open Cloudflare Dashboard -> Profile -> API Tokens",
        "# 2. Create a Custom Token scoped to this account & zone:",
        "#    - Account: Workers Scripts (Edit), Pages (Edit)",
        "#    - Zone:    DNS (Edit)",
        "# 3. Paste the token in the Connection tab (OpenBao write-only)",
      ].join("\n"),
    };
  }

  return {
    title: "Hetzner Cloud Project Token",
    language: "bash",
    snippet: [
      "# 1. Open Hetzner Cloud Console -> Select Project",
      "# 2. Go to Security -> API Tokens -> Generate API Token",
      "# 3. Choose Read & Write scope for this project only",
      "# 4. Paste the token in the Connection tab (OpenBao write-only)",
    ].join("\n"),
  };
}

export function generatePulumiStarterFiles(input: {
  projectSlug: string;
  provider: DeployTargetProvider;
  workingDir?: string | undefined;
}): Array<{ path: string; content: string }> {
  const dir = (input.workingDir?.trim() || "infra").replace(/^\/+|\/+$/g, "");
  const providerPkg =
    input.provider === "kubernetes"
      ? "@pulumi/kubernetes"
      : input.provider === "cloudflare"
        ? "@pulumi/cloudflare"
        : input.provider === "gcp"
          ? "@pulumi/gcp"
          : input.provider === "azure"
            ? "@pulumi/azure-native"
            : input.provider === "hetzner"
              ? "@pulumi/hcloud"
              : "@pulumi/aws";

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
      path: `${dir}/index.ts`,
      content: [
        'import * as pulumi from "@pulumi/pulumi";',
        `// Target provider package: ${providerPkg}`,
        "",
        "const config = new pulumi.Config();",
        "const environment = process.env.KABIRO_DEPLOY_ENV || pulumi.getStack();",
        'const releaseVersion = process.env.KABIRO_RELEASE_VERSION || "0.0.0-dev";',
        'const otelEndpoint = process.env.KABIRO_OTEL_ENDPOINT || "";',
        "",
        "export const runtimeEnv = {",
        '  NODE_ENV: environment === "production" ? "production" : "staging",',
        "  OTEL_EXPORTER_OTLP_ENDPOINT: otelEndpoint,",
        "  KABIRO_OTEL_ENDPOINT: otelEndpoint,",
        '  OTEL_RESOURCE_ATTRIBUTES: "service.version=" + releaseVersion + ",deployment.environment.name=" + environment,',
        "};",
        "",
        "export const deployedVersion = releaseVersion;",
        "export const targetEnvironment = environment;",
        'export const configuredUrl = config.get("publicUrl") || "";',
        "",
      ].join("\n"),
    },
  ];
}
