import {
  type DeployTargetAuthMode,
  type DeployTargetProvider,
  PULUMI_PROVIDER_PACKAGES,
  providerSupportsOidc,
} from "./deploy-targets-providers";

export type ProviderSetupGuide = {
  title: string;
  steps: string[];
  consoleUrl?: string | undefined;
  consoleLabel?: string | undefined;
  language?: "json" | "bash" | undefined;
  fileName?: string | undefined;
  snippet?: string | undefined;
};

function buildAwsGuide(
  mode: DeployTargetAuthMode,
  host: string,
  subject: string,
): ProviderSetupGuide {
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
                [`${host}:sub`]: subject,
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

function buildGcpGuide(
  mode: DeployTargetAuthMode,
  issuer: string,
  subject: string,
): ProviderSetupGuide {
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
      `  --attribute-condition="assertion.sub=='${subject}'"`,
    ].join("\n"),
  };
}

function buildAzureGuide(
  mode: DeployTargetAuthMode,
  issuer: string,
  subject: string,
): ProviderSetupGuide {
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
    consoleUrl: "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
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
        subject,
        audiences: ["api://AzureADTokenExchange"],
      },
      null,
      2,
    ),
  };
}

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

  if (input.provider === "aws") return buildAwsGuide(mode, host, input.subject);
  if (input.provider === "gcp") return buildGcpGuide(mode, issuer, input.subject);
  if (input.provider === "azure") return buildAzureGuide(mode, issuer, input.subject);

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
