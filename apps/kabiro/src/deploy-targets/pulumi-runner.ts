import { createHmac } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReleaseArtifactEnv,
  type DeployPlanAction,
  type DeployPlanDiff,
  type DeployPlanResource,
  type DeployReleaseArtifactRef,
  type DeployTargetView,
  deployPlanDiffSchema,
  type StoredRunnerHandle,
  summarizeDeployPlan,
} from "#domain/project/deploy-targets";
import {
  inClusterKubernetesRequest,
  isInClusterKubernetes,
} from "#runtime-kubernetes/kubernetes-api";
import type { StoredDeployTargetSecret } from "./openbao";

const MAX_LOG_BYTES = 16_384;
const DEFAULT_DEADLINE_SECONDS = 600;
const JSON_BEGIN = "__KABIRO_PULUMI_JSON_BEGIN__";
const JSON_END = "__KABIRO_PULUMI_JSON_END__";
const OUTPUTS_BEGIN = "__KABIRO_PULUMI_OUTPUTS_BEGIN__";
const OUTPUTS_END = "__KABIRO_PULUMI_OUTPUTS_END__";
const REFRESH_BEGIN = "__KABIRO_PULUMI_REFRESH_BEGIN__";
const REFRESH_END = "__KABIRO_PULUMI_REFRESH_END__";
const GARAGE_AWS_PROFILE = "kabiro-state";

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

  // Prefer dedicated scoped Pulumi state bucket credentials if configured, falling back to Garage S3.
  const bucket =
    env["KABIRO_PULUMI_STATE_S3_BUCKET"]?.trim() || env["KABIRO_OBJECT_S3_BUCKET"]?.trim();
  const endpoint =
    env["KABIRO_PULUMI_STATE_S3_ENDPOINT"]?.trim() || env["KABIRO_OBJECT_S3_ENDPOINT"]?.trim();
  const region =
    env["KABIRO_PULUMI_STATE_S3_REGION"]?.trim() ||
    env["KABIRO_OBJECT_S3_REGION"]?.trim() ||
    "garage";
  const accessKey =
    env["KABIRO_PULUMI_STATE_S3_ACCESS_KEY_ID"]?.trim() ||
    env["KABIRO_OBJECT_S3_ACCESS_KEY_ID"]?.trim();
  const secretKey =
    env["KABIRO_PULUMI_STATE_S3_SECRET_ACCESS_KEY"]?.trim() ||
    env["KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"]?.trim();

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
  const endpointHost = parsed.host;
  const profileParam = accessKey && secretKey ? `&awssdk=v2&profile=${GARAGE_AWS_PROFILE}` : "";
  const backendUrl = `s3://${bucket}/pulumi-state/${input.projectId}/${input.target.id}?endpoint=${encodeURIComponent(endpointHost)}&region=${encodeURIComponent(region)}&s3ForcePathStyle=true&disableSSL=${disableSSL}${profileParam}`;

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
  const env: Record<string, string> = {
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
  const files: Record<string, string> = { ...(stateBackend.files ?? {}) };
  const secretsToScrub: string[] = [...stateBackend.secretsToScrub];
  if (request.otelToken) secretsToScrub.push(request.otelToken);
  if (otelHeaders) secretsToScrub.push(otelHeaders);
  if (request.registryPullToken) secretsToScrub.push(request.registryPullToken);

  let needsOidcProjection = false;
  let oidcAudience: string | undefined;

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

  if (request.target.provider === "kubernetes") {
    if (providerToken) {
      files["kubeconfig"] = providerToken;
      env["KUBECONFIG"] = `${secretMountDir}/kubeconfig`;
    }
  } else if (request.target.provider === "cloudflare") {
    if (providerToken) env["CLOUDFLARE_API_TOKEN"] = providerToken;
  } else if (request.target.provider === "hetzner") {
    if (providerToken) env["HCLOUD_TOKEN"] = providerToken;
  } else if (request.target.provider === "aws") {
    if (request.target.authMode === "oidc" && request.target.oidcRoleArn) {
      needsOidcProjection = !oidcJwt;
      oidcAudience = "sts.amazonaws.com";
      env["AWS_ROLE_ARN"] = request.target.oidcRoleArn;
      env["AWS_WEB_IDENTITY_TOKEN_FILE"] = oidcTokenPath;
    } else if (providerToken) {
      const parts = providerToken.split(":");
      if (parts.length >= 2 && parts[0] && parts[1]) {
        env["AWS_ACCESS_KEY_ID"] = parts[0].trim();
        env["AWS_SECRET_ACCESS_KEY"] = parts[1].trim();
        secretsToScrub.push(parts[0].trim(), parts[1].trim());
        if (parts[2]?.trim()) {
          env["AWS_SESSION_TOKEN"] = parts[2].trim();
          secretsToScrub.push(parts[2].trim());
        }
      }
    }
  } else if (request.target.provider === "gcp") {
    if (request.target.authMode === "oidc" && request.target.oidcRoleArn) {
      needsOidcProjection = !oidcJwt;
      oidcAudience = "https://iam.googleapis.com";
      const [partA, partB] = request.target.oidcRoleArn.split("|").map((s) => s.trim());
      const hasPoolProvider = Boolean(partA?.includes("workloadIdentityPools/"));
      const poolProvider = hasPoolProvider ? partA : undefined;
      const serviceAccountEmail = hasPoolProvider ? partB : partA;
      if (serviceAccountEmail) {
        env["GOOGLE_IMPERSONATE_SERVICE_ACCOUNT"] = serviceAccountEmail;
      }
      env["KABIRO_OIDC_TOKEN_FILE"] = oidcTokenPath;
      if (poolProvider) {
        const audience = poolProvider.startsWith("//iam.googleapis.com/")
          ? poolProvider
          : `//iam.googleapis.com/${poolProvider.replace(/^\/+/, "")}`;
        oidcAudience = audience;
        files["gcp-wif-credentials.json"] = JSON.stringify(
          {
            universe_domain: "googleapis.com",
            type: "external_account",
            audience,
            subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
            token_url: "https://sts.googleapis.com/v1/token",
            credential_source: {
              file: oidcTokenPath,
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
        env["GOOGLE_APPLICATION_CREDENTIALS"] = `${secretMountDir}/gcp-wif-credentials.json`;
      }
    } else if (providerToken) {
      files["gcp-credentials.json"] = providerToken;
      env["GOOGLE_APPLICATION_CREDENTIALS"] = `${secretMountDir}/gcp-credentials.json`;
    }
  } else if (request.target.provider === "azure") {
    if (request.target.authMode === "oidc" && request.target.oidcRoleArn) {
      needsOidcProjection = !oidcJwt;
      oidcAudience = "api://AzureADTokenExchange";
      const [clientId, tenantId, subscriptionId] = request.target.oidcRoleArn.split("/");
      env["ARM_USE_OIDC"] = "true";
      env["ARM_OIDC_TOKEN_FILE_PATH"] = oidcTokenPath;
      if (clientId?.trim()) env["ARM_CLIENT_ID"] = clientId.trim();
      if (tenantId?.trim()) env["ARM_TENANT_ID"] = tenantId.trim();
      if (subscriptionId?.trim()) env["ARM_SUBSCRIPTION_ID"] = subscriptionId.trim();
    } else if (providerToken) {
      const parts = providerToken.split(":");
      if (parts[0]?.trim()) env["ARM_CLIENT_ID"] = parts[0].trim();
      if (parts[1]?.trim()) {
        env["ARM_CLIENT_SECRET"] = parts[1].trim();
        secretsToScrub.push(parts[1].trim());
      }
      if (parts[2]?.trim()) env["ARM_TENANT_ID"] = parts[2].trim();
      if (parts[3]?.trim()) env["ARM_SUBSCRIPTION_ID"] = parts[3].trim();
    }
  }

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

  return {
    env,
    files,
    secretsToScrub,
    stackConfigEntries,
    secretConfigEntries,
    needsOidcProjection,
    ...(oidcAudience ? { oidcAudience } : {}),
  };
}

/**
 * Strips all known credentials, bearer tokens, and URL-embedded passwords from
 * runner logs and bounds output to MAX_LOG_BYTES (retaining the diagnostic tail).
 */
export function scrubRunnerLogs(raw: string, secrets: readonly string[]): string {
  let clean = raw
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[redacted]@")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");

  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 4) continue;
    clean = clean.split(trimmed).join("[redacted]");
  }

  if (clean.length > MAX_LOG_BYTES) {
    return `…[truncated]\n${clean.slice(clean.length - MAX_LOG_BYTES)}`;
  }
  return clean.trim();
}

function normalizePulumiOp(op: unknown): DeployPlanAction {
  const raw = typeof op === "string" ? op.toLowerCase() : "";
  if (raw === "create" || raw === "create-replacement") return "create";
  if (raw === "update" || raw === "refresh") return "update";
  if (raw === "replace") return "replace";
  if (raw === "delete" || raw === "delete-replaced") return "delete";
  return "same";
}

function resourceNameFromUrn(urn: string): string {
  const parts = urn.split("::");
  return parts[parts.length - 1] || urn;
}

function resourceTypeFromUrn(urn: string): string | null {
  const parts = urn.split("::");
  return parts[2] || null;
}

function extractUrlsFromOutputs(outputs: Record<string, string>): string[] {
  const urls = new Set<string>();
  for (const [key, val] of Object.entries(outputs)) {
    const trimmed = val.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      urls.add(trimmed);
      continue;
    }
    if (/url|endpoint|host/i.test(key) && trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && /^https?:\/\/\S+$/i.test(item.trim())) {
              urls.add(item.trim());
            }
          }
        }
      } catch {
        /* ignore non-JSON output values */
      }
    }
  }
  return [...urls];
}

function extractMarkedSection(text: string, beginMarker: string, endMarker: string): string | null {
  const start = text.indexOf(beginMarker);
  if (start === -1) return null;
  const contentStart = start + beginMarker.length;
  const end = text.indexOf(endMarker, contentStart);
  if (end === -1) return null;
  return text.slice(contentStart, end).trim();
}

/**
 * Parses Pulumi CLI JSON output (`pulumi preview --refresh --json` / `pulumi up --refresh --json` +
 * optional refresh section + `pulumi stack output --json`) into Kabiro's DeployPlanDiff contract.
 */
export function parsePulumiExecutionOutput(input: {
  rawLogs: string;
  fallbackOutputs?: Record<string, string>;
}): { plan: DeployPlanDiff; liveUrls: string[] } {
  const refreshRaw = extractMarkedSection(input.rawLogs, REFRESH_BEGIN, REFRESH_END);
  const planRaw = extractMarkedSection(input.rawLogs, JSON_BEGIN, JSON_END) ?? input.rawLogs.trim();
  const outputsRaw = extractMarkedSection(input.rawLogs, OUTPUTS_BEGIN, OUTPUTS_END);

  let refreshed = false;
  let driftDetected = false;
  if (refreshRaw) {
    try {
      const parsedRefresh = JSON.parse(refreshRaw) as {
        changeSummary?: Record<string, number>;
        steps?: Array<{ op?: string }>;
      };
      refreshed = true;
      const cs = parsedRefresh.changeSummary ?? {};
      if ((cs["update"] ?? 0) > 0 || (cs["delete"] ?? 0) > 0 || (cs["replace"] ?? 0) > 0) {
        driftDetected = true;
      } else if (Array.isArray(parsedRefresh.steps)) {
        driftDetected = parsedRefresh.steps.some((s) => normalizePulumiOp(s.op) !== "same");
      }
    } catch {
      refreshed = false;
    }
  }

  let parsedPlan: {
    steps?: Array<{
      op?: string;
      urn?: string;
      type?: string;
      newState?: { type?: string };
      oldState?: { type?: string };
      diffReasons?: string[];
    }>;
  } = {};

  if (planRaw) {
    const jsonStart = planRaw.indexOf("{");
    const jsonEnd = planRaw.lastIndexOf("}");
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try {
        parsedPlan = JSON.parse(planRaw.slice(jsonStart, jsonEnd + 1));
        if (!refreshRaw) refreshed = true;
      } catch {
        parsedPlan = {};
      }
    }
  }

  const resources: DeployPlanResource[] = [];
  for (const step of parsedPlan.steps ?? []) {
    const urn = typeof step.urn === "string" ? step.urn : "";
    const type =
      step.type ??
      step.newState?.type ??
      step.oldState?.type ??
      resourceTypeFromUrn(urn) ??
      "pulumi:Resource";
    if (!urn || type === "pulumi:pulumi:Stack") continue;
    const action = normalizePulumiOp(step.op);
    if (step.op === "refresh" && action !== "same") {
      driftDetected = true;
    }
    resources.push({
      urn: urn.slice(0, 300),
      type: type.slice(0, 160),
      name: resourceNameFromUrn(urn).slice(0, 120),
      action,
      ...(Array.isArray(step.diffReasons) && step.diffReasons.length > 0
        ? { detail: `Changed: ${step.diffReasons.slice(0, 6).join(", ")}` }
        : {}),
    });
  }

  const outputs: Record<string, string> = { ...(input.fallbackOutputs ?? {}) };
  if (outputsRaw) {
    try {
      const parsedOutputs = JSON.parse(outputsRaw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsedOutputs)) {
        if (typeof v === "string") outputs[k] = v;
        else if (typeof v === "number" || typeof v === "boolean") outputs[k] = String(v);
        else if (v !== null && v !== undefined) outputs[k] = JSON.stringify(v);
      }
    } catch {
      /* ignore unparseable stack outputs */
    }
  }

  const liveUrls = extractUrlsFromOutputs(outputs);
  const plan = deployPlanDiffSchema.parse({
    engine: "pulumi",
    refreshed,
    driftDetected,
    resources: resources.slice(0, 200),
    summary: summarizeDeployPlan(resources),
    outputs,
    urls: liveUrls,
  });

  return { plan, liveUrls };
}

function buildRunnerShellScript(input: {
  mode: "plan" | "apply";
  commitSha: string;
  workingDir: string;
  stackName: string;
  stackConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  secretConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
}): string {
  // Never run mutating `pulumi refresh --yes` during read-only preview (`plan`)!
  const actionCmd =
    input.mode === "plan"
      ? "pulumi preview --refresh --json --non-interactive --suppress-outputs"
      : "pulumi up --yes --refresh --json --non-interactive --suppress-outputs";

  const configLines: string[] = [
    ...(input.stackConfigEntries ?? []).map(
      (entry) =>
        `pulumi config set ${JSON.stringify(entry.key)} "$${entry.envVar}" --non-interactive >/dev/null`,
    ),
    ...(input.secretConfigEntries ?? []).map(
      (entry) =>
        `printf '%s' "$${entry.envVar}" | pulumi config set --secret ${JSON.stringify(entry.key)} --non-interactive >/dev/null`,
    ),
  ];

  return [
    "set -euo pipefail",
    'WORKDIR="/tmp/kabiro-repo"',
    'rm -rf "$WORKDIR" && mkdir -p "$WORKDIR"',
    'git init -q "$WORKDIR"',
    'git -C "$WORKDIR" remote add origin "$KABIRO_REPO_CLONE_URL"',
    `git -C "$WORKDIR" fetch --depth 1 -q origin ${JSON.stringify(input.commitSha)}`,
    'git -C "$WORKDIR" checkout -q --detach FETCH_HEAD',
    `cd "$WORKDIR"/${JSON.stringify(input.workingDir)}`,
    'if [ -f "package.json" ]; then',
    "  if command -v bun >/dev/null 2>&1; then bun install --no-progress >/dev/null; else npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null; fi",
    "fi",
    'case "$PULUMI_BACKEND_URL" in file://*) mkdir -p "' +
      "$" +
      '{PULUMI_BACKEND_URL#file://}" ;; esac',
    'pulumi login "$PULUMI_BACKEND_URL" >/dev/null',
    `pulumi stack select ${JSON.stringify(input.stackName)} --create --non-interactive >/dev/null`,
    ...configLines,
    ...(input.mode === "plan"
      ? [
          `echo "${REFRESH_BEGIN}"`,
          "pulumi refresh --preview-only --json --non-interactive 2>/dev/null || true",
          `echo "${REFRESH_END}"`,
        ]
      : []),
    `echo "${JSON_BEGIN}"`,
    actionCmd,
    `echo "${JSON_END}"`,
    `echo "${OUTPUTS_BEGIN}"`,
    "pulumi stack output --json --non-interactive 2>/dev/null || echo '{}'",
    `echo "${OUTPUTS_END}"`,
  ].join("\n");
}

/**
 * Renders hardened, zero-privilege ephemeral Namespace + Secret + Pod manifests
 * for an isolated Pulumi TypeScript execution run.
 */
export function renderDeployRunnerPodResources(input: {
  promotionId: string;
  projectId: string;
  targetId: string;
  image: string;
  mode: "plan" | "apply";
  commitSha: string;
  workingDir: string;
  stackName: string;
  repositoryCloneUrl: string;
  env: Record<string, string>;
  files: Record<string, string>;
  stackConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  secretConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  needsOidcProjection: boolean;
  oidcAudience?: string;
}) {
  const shortId = input.promotionId
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .slice(0, 12);
  const namespace = `kabiro-deploy-${input.mode}-${shortId}`;
  const secretName = `deploy-creds-${shortId}`;
  const podName = `pulumi-${input.mode}-${shortId}`;

  const labels = {
    "app.kubernetes.io/managed-by": "kabiro",
    "kabiro.dev/component": "deploy-runner",
    "kabiro.dev/project-id": input.projectId,
    "kabiro.dev/target-id": input.targetId,
    "kabiro.dev/promotion-id": input.promotionId,
  };

  const script = buildRunnerShellScript({
    mode: input.mode,
    commitSha: input.commitSha,
    workingDir: input.workingDir,
    stackName: input.stackName,
    ...(input.stackConfigEntries ? { stackConfigEntries: input.stackConfigEntries } : {}),
    ...(input.secretConfigEntries ? { secretConfigEntries: input.secretConfigEntries } : {}),
  });

  const secretStringData: Record<string, string> = {
    ...input.env,
    KABIRO_REPO_CLONE_URL: input.repositoryCloneUrl,
  };
  const fileSecretData: Record<string, string> = { ...input.files };

  const volumeMounts: Array<Record<string, unknown>> = [
    { name: "tmp", mountPath: "/tmp" },
    { name: "home", mountPath: "/home/pulumi" },
  ];
  const volumes: Array<Record<string, unknown>> = [
    { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
    { name: "home", emptyDir: { sizeLimit: "512Mi" } },
  ];

  if (Object.keys(fileSecretData).length > 0) {
    volumeMounts.push({ name: "deploy-files", mountPath: "/run/kabiro-deploy", readOnly: true });
    volumes.push({
      name: "deploy-files",
      secret: { secretName: `${secretName}-files`, defaultMode: 0o400 },
    });
  }

  if (input.needsOidcProjection) {
    volumeMounts.push({
      name: "oidc-token",
      mountPath: "/var/run/secrets/kabiro-oidc",
      readOnly: true,
    });
    volumes.push({
      name: "oidc-token",
      projected: {
        sources: [
          {
            serviceAccountToken: {
              audience: input.oidcAudience ?? "sts.amazonaws.com",
              expirationSeconds: 900,
              path: "token",
            },
          },
        ],
      },
    });
  }

  const manifests: Array<Record<string, unknown>> = [
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: namespace, labels },
    },
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: secretName, namespace, labels },
      type: "Opaque",
      stringData: secretStringData,
    },
  ];

  if (Object.keys(fileSecretData).length > 0) {
    manifests.push({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: `${secretName}-files`, namespace, labels },
      type: "Opaque",
      stringData: fileSecretData,
    });
  }

  manifests.push({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: podName, namespace, labels },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: DEFAULT_DEADLINE_SECONDS,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "pulumi-runner",
          image: input.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/bin/sh", "-c", script],
          env: [
            { name: "HOME", value: "/home/pulumi" },
            { name: "PULUMI_HOME", value: "/home/pulumi/.pulumi" },
            { name: "NPM_CONFIG_CACHE", value: "/tmp/.npm" },
            { name: "XDG_CONFIG_HOME", value: "/home/pulumi/.config" },
            { name: "XDG_CACHE_HOME", value: "/tmp/.cache" },
          ],
          envFrom: [{ secretRef: { name: secretName } }],
          securityContext: {
            readOnlyRootFilesystem: true,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "250m", memory: "512Mi" },
            limits: { cpu: "2", memory: "2Gi" },
          },
          volumeMounts,
        },
      ],
      volumes,
    },
  });

  return { namespace, podName, secretName, manifests };
}

async function deleteRunnerNamespace(
  k8s: typeof inClusterKubernetesRequest,
  namespace: string,
): Promise<void> {
  try {
    await k8s("DELETE", `/api/v1/namespaces/${namespace}`, undefined, { timeoutMS: 15_000 });
  } catch {
    /* Namespace garbage collection will finish asynchronously */
  }
}

async function startIsolatedKubernetesPod(
  request: DeployRunnerRequest,
  options: {
    image: string;
    runtimeSecret: string;
    k8sRequest?: typeof inClusterKubernetesRequest;
  },
): Promise<DeployRunnerStartResult> {
  const k8s = options.k8sRequest ?? inClusterKubernetesRequest;
  const stateBackend = resolvePulumiStateBackend({
    projectId: request.projectId,
    target: request.target,
    runtimeSecret: options.runtimeSecret,
    secretMountDir: "/run/kabiro-deploy",
  });
  const built = buildRunnerEnvironment({
    request,
    stateBackend,
    secretMountDir: "/run/kabiro-deploy",
  });
  const rendered = renderDeployRunnerPodResources({
    promotionId: request.promotionId,
    projectId: request.projectId,
    targetId: request.target.id,
    image: options.image,
    mode: request.mode,
    commitSha: request.commitSha,
    workingDir: request.target.workingDir || "infra",
    stackName: request.target.stackName,
    repositoryCloneUrl: request.repositoryCloneUrl,
    env: built.env,
    files: built.files,
    stackConfigEntries: built.stackConfigEntries,
    secretConfigEntries: built.secretConfigEntries,
    needsOidcProjection: built.needsOidcProjection,
    ...(built.oidcAudience ? { oidcAudience: built.oidcAudience } : {}),
  });

  let createdNamespace = false;
  try {
    for (const resource of rendered.manifests) {
      const kind = resource["kind"];
      const path =
        kind === "Namespace"
          ? "/api/v1/namespaces"
          : kind === "Secret"
            ? `/api/v1/namespaces/${rendered.namespace}/secrets`
            : `/api/v1/namespaces/${rendered.namespace}/pods`;
      const res = await k8s("POST", path, resource, { timeoutMS: 15_000 });
      if (res.status < 200 || res.status >= 300) {
        if (createdNamespace) await deleteRunnerNamespace(k8s, rendered.namespace);
        return {
          status: request.mode === "apply" ? "uncertain" : "failed",
          error: `Runner setup failed (${kind}: HTTP ${res.status}).`,
          logs: scrubRunnerLogs(res.body, built.secretsToScrub),
          executionMode: "kubernetes-pod",
        };
      }
      if (kind === "Namespace") createdNamespace = true;
    }

    const now = Date.now();
    return {
      status: "started",
      executionMode: "kubernetes-pod",
      handle: {
        namespace: rendered.namespace,
        podName: rendered.podName,
        mode: request.mode,
        startedAt: new Date(now).toISOString(),
        deadlineAt: new Date(now + DEFAULT_DEADLINE_SECONDS * 1000).toISOString(),
      },
    };
  } catch (err) {
    if (createdNamespace) await deleteRunnerNamespace(k8s, rendered.namespace);
    const message = err instanceof Error ? err.message : "Runner communication error";
    return {
      status: request.mode === "apply" ? "uncertain" : "failed",
      error:
        request.mode === "apply"
          ? `Lost contact while starting deployment runner (${message}). Refresh state before retrying.`
          : `Deployment preview runner failed to start (${message}).`,
      logs: "",
      executionMode: "kubernetes-pod",
    };
  }
}

async function pollIsolatedKubernetesPod(
  handle: StoredRunnerHandle,
  context: {
    target: Pick<DeployTargetView, "id" | "environment" | "stateBackendMode" | "stateBackendUrl">;
    projectId: string;
    releaseVersion: string;
    secretsToScrub?: readonly string[];
  },
  options: {
    runtimeSecret: string;
    k8sRequest?: typeof inClusterKubernetesRequest;
  },
): Promise<DeployRunnerPollResult> {
  const k8s = options.k8sRequest ?? inClusterKubernetesRequest;
  const stateBackend = resolvePulumiStateBackend({
    projectId: context.projectId,
    target: context.target,
    runtimeSecret: options.runtimeSecret,
    secretMountDir: "/run/kabiro-deploy",
  });
  const secretsToScrub = [...stateBackend.secretsToScrub, ...(context.secretsToScrub ?? [])];

  try {
    const podRes = await k8s(
      "GET",
      `/api/v1/namespaces/${handle.namespace}/pods/${handle.podName}`,
      undefined,
      { timeoutMS: 10_000 },
    );

    if (podRes.status === 404) {
      return {
        status: handle.mode === "apply" ? "uncertain" : "failed",
        error:
          handle.mode === "apply"
            ? "Deployment runner pod is no longer present. Refresh state to verify live resources."
            : "Deployment preview pod disappeared before completing.",
        logs: "",
        executionMode: "kubernetes-pod",
      };
    }

    if (podRes.status < 200 || podRes.status >= 300) {
      return { status: "running" };
    }

    const parsed = JSON.parse(podRes.body) as { status?: { phase?: string } };
    const phase = parsed.status?.phase ?? "Pending";

    const timedOut = Date.now() >= new Date(handle.deadlineAt).getTime();
    if (phase !== "Succeeded" && phase !== "Failed" && !timedOut) {
      let liveLogs = "";
      try {
        const liveLogRes = await k8s(
          "GET",
          `/api/v1/namespaces/${handle.namespace}/pods/${handle.podName}/log?tailLines=200`,
          undefined,
          { timeoutMS: 5_000 },
        );
        if (liveLogRes.status >= 200 && liveLogRes.status < 300 && liveLogRes.body) {
          liveLogs = scrubRunnerLogs(liveLogRes.body, secretsToScrub);
        }
      } catch {
        /* Container may still be starting / pulling image */
      }
      return {
        status: "running",
        phase,
        ...(liveLogs ? { logs: liveLogs } : {}),
      };
    }

    const logRes = await k8s(
      "GET",
      `/api/v1/namespaces/${handle.namespace}/pods/${handle.podName}/log`,
      undefined,
      { timeoutMS: 15_000 },
    );
    const rawLogs = logRes.status >= 200 && logRes.status < 300 ? logRes.body : "";
    const scrubbedLogs = scrubRunnerLogs(rawLogs, secretsToScrub);
    await deleteRunnerNamespace(k8s, handle.namespace);

    if (phase === "Succeeded") {
      const output = parsePulumiExecutionOutput({
        rawLogs,
        fallbackOutputs: {
          deployedVersion: context.releaseVersion,
          environment: context.target.environment,
          stateBackend:
            context.target.stateBackendMode === "external"
              ? (context.target.stateBackendUrl ?? "external")
              : "kabiro-garage-encrypted",
        },
      });
      return {
        status: "ok",
        plan: output.plan,
        liveUrls: output.liveUrls,
        logs: scrubbedLogs,
        executionMode: "kubernetes-pod",
      };
    }

    if (phase !== "Failed") {
      return {
        status: handle.mode === "apply" ? "uncertain" : "failed",
        error:
          handle.mode === "apply"
            ? "Deployment runner timed out before confirming completion. Refresh state to verify live resources."
            : "Deployment preview runner timed out.",
        logs: scrubbedLogs,
        executionMode: "kubernetes-pod",
      };
    }

    return {
      status: "failed",
      error: `Pulumi ${handle.mode} exited with an error in the isolated runner.`,
      logs: scrubbedLogs,
      executionMode: "kubernetes-pod",
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Runner communication error";
    return {
      status: handle.mode === "apply" ? "uncertain" : "failed",
      error:
        handle.mode === "apply"
          ? `Lost contact with deployment runner (${message}). Refresh state before retrying.`
          : `Deployment preview failed (${message}).`,
      logs: "",
      executionMode: "kubernetes-pod",
    };
  }
}

async function executeInIsolatedKubernetesPod(
  request: DeployRunnerRequest,
  options: {
    image: string;
    runtimeSecret: string;
    k8sRequest?: typeof inClusterKubernetesRequest;
    pollIntervalMs?: number;
    maxWaitMs?: number;
  },
): Promise<DeployRunnerResult> {
  const started = await startIsolatedKubernetesPod(request, options);
  if (started.status !== "started") return started;

  const deadline = options.maxWaitMs
    ? Date.now() + options.maxWaitMs
    : new Date(started.handle.deadlineAt).getTime();
  const pollMs = options.pollIntervalMs ?? 1_500;
  const secretsToScrub: string[] = [];
  if (request.credentials?.providerToken) secretsToScrub.push(request.credentials.providerToken);
  if (request.otelToken) secretsToScrub.push(request.otelToken);
  if (request.oidcToken) secretsToScrub.push(request.oidcToken);
  for (const s of request.credentials?.runtimeSecrets ?? []) {
    if (s.value) secretsToScrub.push(s.value);
  }

  const handle: StoredRunnerHandle = {
    ...started.handle,
    deadlineAt: new Date(deadline).toISOString(),
  };

  for (;;) {
    const poll = await pollIsolatedKubernetesPod(
      handle,
      {
        target: request.target,
        projectId: request.projectId,
        releaseVersion: request.releaseVersion,
        secretsToScrub,
      },
      options,
    );
    if (poll.status !== "running") return poll;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function executeLocalPulumiCli(
  request: DeployRunnerRequest,
  options: { runtimeSecret: string; timeoutMs?: number },
): Promise<DeployRunnerResult> {
  const scratchDir = await mkdtemp(join(tmpdir(), "kabiro-pulumi-"));
  const secretsDir = join(scratchDir, "secrets");
  const stateBackend = resolvePulumiStateBackend({
    projectId: request.projectId,
    target: request.target,
    runtimeSecret: options.runtimeSecret,
    secretMountDir: secretsDir,
  });
  const built = buildRunnerEnvironment({
    request,
    stateBackend,
    secretMountDir: secretsDir,
  });

  try {
    await Bun.$`mkdir -p ${secretsDir}`.quiet();
    for (const [name, content] of Object.entries(built.files)) {
      const targetPath = join(secretsDir, name);
      await writeFile(targetPath, content, { mode: 0o600 });
      await chmod(targetPath, 0o600);
    }

    const script = buildRunnerShellScript({
      mode: request.mode,
      commitSha: request.commitSha,
      workingDir: request.target.workingDir || "infra",
      stackName: request.target.stackName,
      stackConfigEntries: built.stackConfigEntries,
      secretConfigEntries: built.secretConfigEntries,
    });

    const proc = Bun.spawn(["/bin/sh", "-c", script], {
      cwd: scratchDir,
      env: {
        ...process.env,
        ...built.env,
        KABIRO_REPO_CLONE_URL: request.repositoryCloneUrl,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeoutMs = options.timeoutMs ?? DEFAULT_DEADLINE_SECONDS * 1000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    const combined = `${stdout}\n${stderr}`;
    const scrubbedLogs = scrubRunnerLogs(combined, built.secretsToScrub);

    if (timedOut) {
      return {
        status: request.mode === "apply" ? "uncertain" : "failed",
        error:
          request.mode === "apply"
            ? "Local Pulumi runner timed out during apply. Refresh state to verify live resources."
            : "Local Pulumi preview timed out.",
        logs: scrubbedLogs,
        executionMode: "local-pulumi",
      };
    }

    if (exitCode !== 0) {
      return {
        status: "failed",
        error: `Pulumi ${request.mode} exited with code ${exitCode}.`,
        logs: scrubbedLogs,
        executionMode: "local-pulumi",
      };
    }

    const parsed = parsePulumiExecutionOutput({
      rawLogs: combined,
      fallbackOutputs: {
        deployedVersion: request.releaseVersion,
        environment: request.target.environment,
        stateBackend:
          request.target.stateBackendMode === "external"
            ? (request.target.stateBackendUrl ?? "external")
            : "kabiro-garage-encrypted",
      },
    });
    return {
      status: "ok",
      plan: parsed.plan,
      liveUrls: parsed.liveUrls,
      logs: scrubbedLogs,
      executionMode: "local-pulumi",
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export function createPulumiDeployRunner(options: {
  runtimeSecret: string;
  env?: Record<string, string | undefined>;
  k8sRequest?: typeof inClusterKubernetesRequest;
}): DeployExecutionRunner {
  const env = options.env ?? process.env;
  const runnerImage = env["KABIRO_PULUMI_RUNNER_IMAGE"]?.trim();
  const modeEnv = env["KABIRO_PULUMI_RUNNER_MODE"]?.trim().toLowerCase();

  if (modeEnv === "local") {
    return {
      configured: true,
      mode: "local-pulumi",
      execute: (request) =>
        executeLocalPulumiCli(request, { runtimeSecret: options.runtimeSecret }),
    };
  }

  if (runnerImage && (isInClusterKubernetes(env) || options.k8sRequest)) {
    const podOpts = {
      image: runnerImage,
      runtimeSecret: options.runtimeSecret,
      ...(options.k8sRequest ? { k8sRequest: options.k8sRequest } : {}),
    };
    return {
      configured: true,
      mode: "kubernetes-pod",
      execute: (request) => executeInIsolatedKubernetesPod(request, podOpts),
      start: (request) => startIsolatedKubernetesPod(request, podOpts),
      poll: (handle, ctx) => pollIsolatedKubernetesPod(handle, ctx, podOpts),
    };
  }

  return {
    configured: false,
    mode: "disabled",
    async execute() {
      return {
        status: "failed",
        error: "Pulumi execution runner is not configured on this installation.",
        logs: "",
        executionMode: "kubernetes-pod",
      };
    },
  };
}
