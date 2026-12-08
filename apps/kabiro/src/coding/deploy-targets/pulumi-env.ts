import { createHmac } from "node:crypto";
import {
  buildReleaseArtifactEnv,
  type DeployPlanDiff,
  type DeployReleaseArtifactRef,
  type DeployTargetView,
  type StoredRunnerHandle,
} from "#domain/project/deploy-targets";
import type { StoredDeployTargetSecret } from "./openbao";

export const DEFAULT_DEADLINE_SECONDS = 600;

export type DeployRunnerRequest = {
  mode: "plan" | "apply";
  promotionId: string;
  projectId: string;
  projectSlug: string;
  target: DeployTargetView;
  commitSha: string;
  releaseVersion: string;
  releaseArtifacts?: readonly DeployReleaseArtifactRef[] | undefined;
  registryHost?: string | undefined;
  packageOwner?: string | undefined;
  registryPullUsername?: string | undefined;
  registryPullToken?: string | undefined;
  repositoryCloneUrl: string;
  credentials: StoredDeployTargetSecret | undefined;
  otelEndpoint: string | null;
  otelToken: string | null;
  oidcToken?: string | null | undefined;
};

export type DeployRunnerResult =
  | {
      status: "ok";
      plan: DeployPlanDiff;
      liveUrls: string[];
      logs: string;
      executionMode: "kubernetes-pod" | "local-pulumi";
    }
  | {
      status: "failed";
      error: string;
      logs: string;
      executionMode: "kubernetes-pod" | "local-pulumi";
    }
  | {
      status: "uncertain";
      error: string;
      logs: string;
      executionMode: "kubernetes-pod" | "local-pulumi";
    };

export type DeployRunnerStartResult =
  | {
      status: "started";
      handle: StoredRunnerHandle;
      executionMode: "kubernetes-pod";
    }
  | DeployRunnerResult;

export type DeployRunnerPollResult =
  | { status: "running"; phase?: string; logs?: string }
  | DeployRunnerResult;

export type DeployExecutionRunner = {
  readonly configured: boolean;
  readonly mode: "kubernetes-pod" | "local-pulumi" | "disabled";
  execute(request: DeployRunnerRequest): Promise<DeployRunnerResult>;
  start?(request: DeployRunnerRequest): Promise<DeployRunnerStartResult>;
  poll?(
    handle: StoredRunnerHandle,
    context: {
      target: Pick<DeployTargetView, "id" | "environment" | "stateBackendMode" | "stateBackendUrl">;
      projectId: string;
      releaseVersion: string;
      secretsToScrub?: readonly string[];
    },
  ): Promise<DeployRunnerPollResult>;
};

export type PulumiStateBackendResolution = {
  backendUrl: string;
  env: Record<string, string>;
  files: Record<string, string>;
  secretsToScrub: string[];
};

const GARAGE_AWS_PROFILE = "kabiro-state";

const RESERVED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "PWD",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "PULUMI_CONFIG_PASSPHRASE",
  "KUBECONFIG",
  "AWS_SHARED_CREDENTIALS_FILE",
]);

function parseGcpOidcRoleArn(oidcRoleArn: string | null | undefined): {
  poolProvider: string | undefined;
  serviceAccountEmail: string | undefined;
  audience: string;
} {
  const [partA, partB] = (oidcRoleArn ?? "").split("|").map((s) => s.trim());
  const hasPoolProvider = Boolean(partA?.includes("workloadIdentityPools/"));
  const poolProvider = hasPoolProvider ? partA : undefined;
  const serviceAccountEmail = hasPoolProvider ? partB : partA || undefined;
  const audience = poolProvider
    ? poolProvider.startsWith("//iam.googleapis.com/")
      ? poolProvider
      : `//iam.googleapis.com/${poolProvider.replace(/^\/+/, "")}`
    : "https://iam.googleapis.com";
  return { poolProvider, serviceAccountEmail, audience };
}

export function oidcAudienceForTarget(
  target: Pick<DeployTargetView, "provider" | "oidcRoleArn">,
): string {
  if (target.provider === "gcp") return parseGcpOidcRoleArn(target.oidcRoleArn).audience;
  if (target.provider === "azure") return "api://AzureADTokenExchange";
  return "sts.amazonaws.com";
}

export function buildFallbackStackOutputs(
  target: Pick<DeployTargetView, "environment" | "stateBackendMode" | "stateBackendUrl">,
  releaseVersion: string,
): Record<string, string> {
  return {
    deployedVersion: releaseVersion,
    environment: target.environment,
    stateBackend:
      target.stateBackendMode === "external"
        ? (target.stateBackendUrl ?? "external")
        : "kabiro-garage-encrypted",
  };
}

export function collectCredentialSecrets(
  credentials: StoredDeployTargetSecret | undefined,
  extra: ReadonlyArray<string | null | undefined> = [],
): string[] {
  const secrets: string[] = [];
  if (credentials?.providerToken) secrets.push(credentials.providerToken);
  for (const s of credentials?.runtimeSecrets ?? []) {
    if (s.value) secrets.push(s.value);
  }
  for (const item of extra) {
    if (item) secrets.push(item);
  }
  return secrets;
}

/**
 * Resolves the Pulumi state backend URL: external URL under Advanced,
 * or automatic encrypted Kabiro Garage S3 bucket using an isolated AWS profile
 * file so Garage credentials NEVER collide with AWS OIDC/Token target env vars.
 */
export function resolvePulumiStateBackend(
  input: {
    projectId: string;
    target: Pick<DeployTargetView, "id" | "stateBackendMode" | "stateBackendUrl">;
    runtimeSecret: string;
    secretMountDir?: string;
  },
  env: Record<string, string | undefined> = process.env,
): PulumiStateBackendResolution {
  const passphrase = createHmac("sha256", input.runtimeSecret || "kabiro-deploy-state")
    .update(`kabiro-pulumi-passphrase:${input.projectId}:${input.target.id}`)
    .digest("hex");

  const baseEnv: Record<string, string> = {
    PULUMI_CONFIG_PASSPHRASE: passphrase,
    PULUMI_SKIP_UPDATE_CHECK: "true",
    PULUMI_AUTOMATION_API_SKIP_VERSION_CHECK: "true",
  };
  const files: Record<string, string> = {};
  const secretsToScrub: string[] = [passphrase];

  if (input.target.stateBackendMode === "external" && input.target.stateBackendUrl) {
    return {
      backendUrl: input.target.stateBackendUrl,
      env: baseEnv,
      files,
      secretsToScrub,
    };
  }

  const stateEnv = (suffix: string) =>
    env[`KABIRO_PULUMI_STATE_S3_${suffix}`]?.trim() || env[`KABIRO_OBJECT_S3_${suffix}`]?.trim();
  const bucket = stateEnv("BUCKET");
  const endpoint = stateEnv("ENDPOINT");
  const region = stateEnv("REGION") || "garage";
  const accessKey = stateEnv("ACCESS_KEY_ID");
  const secretKey = stateEnv("SECRET_ACCESS_KEY");

  if (!bucket || !endpoint) {
    return {
      backendUrl: `file:///tmp/kabiro-pulumi-state/${input.projectId}/${input.target.id}`,
      env: baseEnv,
      files,
      secretsToScrub,
    };
  }

  const parsed = new URL(endpoint);
  const disableSSL = parsed.protocol === "http:" ? "true" : "false";
  const profileParam = accessKey && secretKey ? `&awssdk=v2&profile=${GARAGE_AWS_PROFILE}` : "";
  const backendUrl = `s3://${bucket}/pulumi-state/${input.projectId}/${input.target.id}?endpoint=${encodeURIComponent(parsed.host)}&region=${encodeURIComponent(region)}&s3ForcePathStyle=true&disableSSL=${disableSSL}${profileParam}`;

  if (accessKey && secretKey) {
    const mountDir = input.secretMountDir ?? "/run/kabiro-deploy";
    files["state-aws-credentials"] = [
      `[${GARAGE_AWS_PROFILE}]`,
      `aws_access_key_id = ${accessKey}`,
      `aws_secret_access_key = ${secretKey}`,
      `region = ${region}`,
      "",
    ].join("\n");
    baseEnv["AWS_SHARED_CREDENTIALS_FILE"] = `${mountDir}/state-aws-credentials`;
    secretsToScrub.push(accessKey, secretKey);
  }

  return { backendUrl, env: baseEnv, files, secretsToScrub };
}

type ProviderAuthContext = {
  target: DeployTargetView;
  providerToken: string | undefined;
  oidcJwt: string | undefined;
  oidcTokenPath: string;
  secretMountDir: string;
  env: Record<string, string>;
  files: Record<string, string>;
  secretsToScrub: string[];
};

type OidcProjectionResult = {
  needsOidcProjection: boolean;
  oidcAudience?: string;
};

function applyAwsCredentials(ctx: ProviderAuthContext): OidcProjectionResult {
  if (ctx.target.authMode === "oidc" && ctx.target.oidcRoleArn) {
    ctx.env["AWS_ROLE_ARN"] = ctx.target.oidcRoleArn;
    ctx.env["AWS_WEB_IDENTITY_TOKEN_FILE"] = ctx.oidcTokenPath;
    return { needsOidcProjection: !ctx.oidcJwt, oidcAudience: "sts.amazonaws.com" };
  }
  if (ctx.providerToken) {
    const parts = ctx.providerToken.split(":");
    if (parts.length >= 2 && parts[0] && parts[1]) {
      ctx.env["AWS_ACCESS_KEY_ID"] = parts[0].trim();
      ctx.env["AWS_SECRET_ACCESS_KEY"] = parts[1].trim();
      ctx.secretsToScrub.push(parts[0].trim(), parts[1].trim());
      if (parts[2]?.trim()) {
        ctx.env["AWS_SESSION_TOKEN"] = parts[2].trim();
        ctx.secretsToScrub.push(parts[2].trim());
      }
    }
  }
  return { needsOidcProjection: false };
}

function applyGcpCredentials(ctx: ProviderAuthContext): OidcProjectionResult {
  if (ctx.target.authMode === "oidc" && ctx.target.oidcRoleArn) {
    const { poolProvider, serviceAccountEmail, audience } = parseGcpOidcRoleArn(
      ctx.target.oidcRoleArn,
    );
    if (serviceAccountEmail) {
      ctx.env["GOOGLE_IMPERSONATE_SERVICE_ACCOUNT"] = serviceAccountEmail;
    }
    ctx.env["KABIRO_OIDC_TOKEN_FILE"] = ctx.oidcTokenPath;
    if (poolProvider) {
      ctx.files["gcp-wif-credentials.json"] = JSON.stringify(
        {
          universe_domain: "googleapis.com",
          type: "external_account",
          audience,
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          token_url: "https://sts.googleapis.com/v1/token",
          credential_source: {
            file: ctx.oidcTokenPath,
            format: { type: "text" },
          },
          ...(serviceAccountEmail
            ? {
                service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccountEmail)}:generateAccessToken`,
              }
            : {}),
        },
        null,
        2,
      );
      ctx.env["GOOGLE_APPLICATION_CREDENTIALS"] = `${ctx.secretMountDir}/gcp-wif-credentials.json`;
    }
    return { needsOidcProjection: !ctx.oidcJwt, oidcAudience: audience };
  }
  if (ctx.providerToken) {
    ctx.files["gcp-credentials.json"] = ctx.providerToken;
    ctx.env["GOOGLE_APPLICATION_CREDENTIALS"] = `${ctx.secretMountDir}/gcp-credentials.json`;
  }
  return { needsOidcProjection: false };
}

function applyAzureCredentials(ctx: ProviderAuthContext): OidcProjectionResult {
  if (ctx.target.authMode === "oidc" && ctx.target.oidcRoleArn) {
    const [clientId, tenantId, subscriptionId] = ctx.target.oidcRoleArn.split("/");
    ctx.env["ARM_USE_OIDC"] = "true";
    ctx.env["ARM_OIDC_TOKEN_FILE_PATH"] = ctx.oidcTokenPath;
    if (clientId?.trim()) ctx.env["ARM_CLIENT_ID"] = clientId.trim();
    if (tenantId?.trim()) ctx.env["ARM_TENANT_ID"] = tenantId.trim();
    if (subscriptionId?.trim()) ctx.env["ARM_SUBSCRIPTION_ID"] = subscriptionId.trim();
    return { needsOidcProjection: !ctx.oidcJwt, oidcAudience: "api://AzureADTokenExchange" };
  }
  if (ctx.providerToken) {
    const parts = ctx.providerToken.split(":");
    if (parts[0]?.trim()) ctx.env["ARM_CLIENT_ID"] = parts[0].trim();
    if (parts[1]?.trim()) {
      ctx.env["ARM_CLIENT_SECRET"] = parts[1].trim();
      ctx.secretsToScrub.push(parts[1].trim());
    }
    if (parts[2]?.trim()) ctx.env["ARM_TENANT_ID"] = parts[2].trim();
    if (parts[3]?.trim()) ctx.env["ARM_SUBSCRIPTION_ID"] = parts[3].trim();
  }
  return { needsOidcProjection: false };
}

function applyProviderCredentials(ctx: ProviderAuthContext): OidcProjectionResult {
  switch (ctx.target.provider) {
    case "kubernetes":
      if (ctx.providerToken) {
        ctx.files["kubeconfig"] = ctx.providerToken;
        ctx.env["KUBECONFIG"] = `${ctx.secretMountDir}/kubeconfig`;
      }
      return { needsOidcProjection: false };
    case "cloudflare":
      if (ctx.providerToken) ctx.env["CLOUDFLARE_API_TOKEN"] = ctx.providerToken;
      return { needsOidcProjection: false };
    case "hetzner":
      if (ctx.providerToken) ctx.env["HCLOUD_TOKEN"] = ctx.providerToken;
      return { needsOidcProjection: false };
    case "aws":
      return applyAwsCredentials(ctx);
    case "gcp":
      return applyGcpCredentials(ctx);
    case "azure":
      return applyAzureCredentials(ctx);
  }
}

function buildBaseRunnerEnv(
  request: DeployRunnerRequest,
  stateBackend: PulumiStateBackendResolution,
  otelHeaders: string | undefined,
): Record<string, string> {
  return {
    ...stateBackend.env,
    ...buildReleaseArtifactEnv(request.releaseArtifacts ?? []),
    PULUMI_BACKEND_URL: stateBackend.backendUrl,
    KABIRO_PROJECT_SLUG: request.projectSlug,
    KABIRO_ENVIRONMENT: request.target.environment,
    KABIRO_RELEASE_VERSION: request.releaseVersion,
    KABIRO_COMMIT_SHA: request.commitSha,
    KABIRO_STACK_NAME: request.target.stackName,
    KABIRO_WORKING_DIR: request.target.workingDir || "infra",
    ...(request.registryHost ? { KABIRO_REGISTRY_HOST: request.registryHost } : {}),
    ...(request.packageOwner ? { KABIRO_PACKAGE_OWNER: request.packageOwner } : {}),
    ...(request.registryPullUsername
      ? { REGISTRY_PULL_USERNAME: request.registryPullUsername }
      : {}),
    ...(request.registryPullToken ? { REGISTRY_PULL_TOKEN: request.registryPullToken } : {}),
    ...(request.otelEndpoint
      ? {
          KABIRO_OTEL_ENDPOINT: request.otelEndpoint,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: request.otelEndpoint,
          OTEL_EXPORTER_OTLP_ENDPOINT: request.otelEndpoint.replace(/\/v1\/traces\/?$/, ""),
        }
      : {}),
    ...(request.otelToken ? { KABIRO_OTEL_TOKEN: request.otelToken } : {}),
    ...(otelHeaders ? { OTEL_EXPORTER_OTLP_HEADERS: otelHeaders } : {}),
  };
}

function appendStackAndSecretEntries(
  request: DeployRunnerRequest,
  env: Record<string, string>,
  secretsToScrub: string[],
) {
  const stackConfigEntries: Array<{ key: string; envVar: string }> = [];
  let cfgIdx = 0;
  for (const [cfgKey, cfgVal] of Object.entries(request.target.stackConfig ?? {})) {
    const cleanKey = cfgKey.trim();
    if (!cleanKey || cfgVal === undefined) continue;
    const envVar = `KABIRO_STACK_CFG_${cfgIdx++}`;
    env[envVar] = cfgVal;
    stackConfigEntries.push({ key: cleanKey, envVar });
  }

  const secretConfigEntries: Array<{ key: string; envVar: string }> = [];
  for (const secret of request.credentials?.runtimeSecrets ?? []) {
    if (!secret.name || !secret.value) continue;
    secretsToScrub.push(secret.value);
    const envVar = `KABIRO_TARGET_SECRET_${secret.name}`;
    env[envVar] = secret.value;
    secretConfigEntries.push({ key: secret.name.toLowerCase(), envVar });
    if (!RESERVED_ENV_KEYS.has(secret.name) && !(secret.name in env)) {
      env[secret.name] = secret.value;
    }
  }
  return { stackConfigEntries, secretConfigEntries };
}

/**
 * Materializes isolated runner environment variables & secret files from OpenBao
 * credentials + auto-wired OTLP telemetry. Never logs or returns secrets to callers.
 */
export function buildRunnerEnvironment(input: {
  request: DeployRunnerRequest;
  stateBackend: PulumiStateBackendResolution;
  secretMountDir: string;
}): {
  env: Record<string, string>;
  files: Record<string, string>;
  secretsToScrub: string[];
  stackConfigEntries: Array<{ key: string; envVar: string }>;
  secretConfigEntries: Array<{ key: string; envVar: string }>;
  needsOidcProjection: boolean;
  oidcAudience?: string;
} {
  const { request, stateBackend, secretMountDir } = input;
  const otelHeaders = request.otelToken ? `Authorization=Bearer ${request.otelToken}` : undefined;
  const env = buildBaseRunnerEnv(request, stateBackend, otelHeaders);
  const files: Record<string, string> = { ...(stateBackend.files ?? {}) };
  const secretsToScrub: string[] = [...stateBackend.secretsToScrub];
  for (const val of [request.otelToken, otelHeaders, request.registryPullToken]) {
    if (val) secretsToScrub.push(val);
  }

  const providerToken = request.credentials?.providerToken?.trim();
  if (providerToken) secretsToScrub.push(providerToken);

  const oidcJwt = request.oidcToken?.trim();
  if (oidcJwt) {
    secretsToScrub.push(oidcJwt);
    files["oidc-token"] = oidcJwt;
  }
  const oidcTokenPath = oidcJwt
    ? `${secretMountDir}/oidc-token`
    : "/var/run/secrets/kabiro-oidc/token";

  const oidc = applyProviderCredentials({
    target: request.target,
    providerToken,
    oidcJwt,
    oidcTokenPath,
    secretMountDir,
    env,
    files,
    secretsToScrub,
  });

  const { stackConfigEntries, secretConfigEntries } = appendStackAndSecretEntries(
    request,
    env,
    secretsToScrub,
  );

  return {
    env,
    files,
    secretsToScrub,
    stackConfigEntries,
    secretConfigEntries,
    needsOidcProjection: oidc.needsOidcProjection,
    ...(oidc.oidcAudience ? { oidcAudience: oidc.oidcAudience } : {}),
  };
}

export function resolveDeployRunnerEnv(
  request: DeployRunnerRequest,
  runtimeSecret: string,
  secretMountDir: string,
) {
  const stateBackend = resolvePulumiStateBackend({
    projectId: request.projectId,
    target: request.target,
    runtimeSecret,
    secretMountDir,
  });
  return buildRunnerEnvironment({ request, stateBackend, secretMountDir });
}
