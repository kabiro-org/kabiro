import { createHmac } from "node:crypto";
import {
  buildReleaseArtifactEnv,
  type DeployPlanAction,
  type DeployPlanDiff,
  deployPlanDiffSchema,
  type DeployPlanResource,
  type DeployReleaseArtifactRef,
  type DeployTargetView,
  type StoredRunnerHandle,
  summarizeDeployPlan,
} from "#domain/deploy-targets";
import type { StoredDeployTargetSecret } from "./oidc";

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

const MAX_LOG_BYTES = 16_384;
const JSON_BEGIN = "__KABIRO_PULUMI_JSON_BEGIN__";
const JSON_END = "__KABIRO_PULUMI_JSON_END__";
const OUTPUTS_BEGIN = "__KABIRO_PULUMI_OUTPUTS_BEGIN__";
const OUTPUTS_END = "__KABIRO_PULUMI_OUTPUTS_END__";
const REFRESH_BEGIN = "__KABIRO_PULUMI_REFRESH_BEGIN__";
const REFRESH_END = "__KABIRO_PULUMI_REFRESH_END__";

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

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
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
      for (const item of parseJsonStringArray(trimmed)) {
        if (/^https?:\/\/\S+$/i.test(item.trim())) urls.add(item.trim());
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

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function findBalancedJsonEnd(raw: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Extracts all balanced top-level JSON objects from mixed CLI stdout
 * (e.g. `pulumi up --yes --json`, which emits a pretty-printed preview JSON
 * block followed by NDJSON engine events).
 */
function extractTopLevelJsonObjects(raw: string): Array<Record<string, unknown>> {
  const objects: Array<Record<string, unknown>> = [];
  let cursor = raw.indexOf("{");
  while (cursor !== -1) {
    const end = findBalancedJsonEnd(raw, cursor);
    if (end === -1) break;
    const parsed = tryParseJsonObject(raw.slice(cursor, end + 1));
    if (parsed) objects.push(parsed);
    cursor = raw.indexOf("{", end + 1);
  }
  return objects;
}

function parseRefreshSummary(refreshRaw: string | null): {
  refreshed: boolean;
  driftDetected: boolean;
} {
  if (!refreshRaw) return { refreshed: false, driftDetected: false };
  const parsedRefresh = extractTopLevelJsonObjects(refreshRaw)[0] as
    | { changeSummary?: Record<string, number>; steps?: Array<{ op?: string }> }
    | undefined;
  if (!parsedRefresh) return { refreshed: false, driftDetected: false };
  const cs = parsedRefresh.changeSummary ?? {};
  const driftFromSummary =
    (cs["update"] ?? 0) > 0 || (cs["delete"] ?? 0) > 0 || (cs["replace"] ?? 0) > 0;
  const driftFromSteps =
    !driftFromSummary &&
    Array.isArray(parsedRefresh.steps) &&
    parsedRefresh.steps.some((s) => normalizePulumiOp(s.op) !== "same");
  return { refreshed: true, driftDetected: driftFromSummary || driftFromSteps };
}

type RawPlanStep = {
  op?: string;
  urn?: string;
  type?: string;
  newState?: { type?: string };
  oldState?: { type?: string };
  diffReasons?: string[];
};

function stepFromEngineEvent(obj: Record<string, unknown>): RawPlanStep | null {
  const event = (obj["resOutputsEvent"] ?? obj["resourcePreEvent"]) as
    | {
        metadata?: {
          op?: string;
          urn?: string;
          type?: string;
          detailedDiff?: Record<string, unknown>;
        };
      }
    | undefined;
  const meta = event?.metadata;
  if (!meta?.urn) return null;
  const diffKeys =
    meta.detailedDiff && typeof meta.detailedDiff === "object"
      ? Object.keys(meta.detailedDiff)
      : [];
  return {
    ...(meta.op ? { op: meta.op } : {}),
    urn: meta.urn,
    ...(meta.type ? { type: meta.type } : {}),
    ...(diffKeys.length > 0 ? { diffReasons: diffKeys } : {}),
  };
}

function parsePlanJson(planRaw: string): { steps: RawPlanStep[]; parsed: boolean } {
  if (!planRaw) return { steps: [], parsed: false };
  const objects = extractTopLevelJsonObjects(planRaw);
  if (objects.length === 0) return { steps: [], parsed: false };

  for (const obj of objects) {
    if (Array.isArray(obj["steps"])) {
      return { steps: obj["steps"] as RawPlanStep[], parsed: true };
    }
  }

  const eventSteps = new Map<string, RawPlanStep>();
  for (const obj of objects) {
    const step = stepFromEngineEvent(obj);
    if (step?.urn) eventSteps.set(step.urn, step);
  }
  return { steps: [...eventSteps.values()], parsed: true };
}

function parseStackOutputs(
  outputsRaw: string | null,
  fallbackOutputs?: Record<string, string>,
): Record<string, string> {
  const outputs: Record<string, string> = { ...(fallbackOutputs ?? {}) };
  if (!outputsRaw) return outputs;
  try {
    const parsedOutputs = JSON.parse(outputsRaw) as Record<string, unknown>;
    for (const [k, v] of Object.entries(parsedOutputs)) {
      if (typeof v === "string") outputs[k] = v;
      else if (typeof v === "number" || typeof v === "boolean") outputs[k] = String(v);
      else if (v !== null && v !== undefined) outputs[k] = JSON.stringify(v);
    }
  } catch {
    return outputs;
  }
  return outputs;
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

  let { refreshed, driftDetected } = parseRefreshSummary(refreshRaw);
  const planResult = parsePlanJson(planRaw);
  if (planResult.parsed && !refreshRaw) refreshed = true;

  const resources: DeployPlanResource[] = [];
  for (const step of planResult.steps) {
    const urn = typeof step.urn === "string" ? step.urn : "";
    const type =
      step.type ??
      step.newState?.type ??
      step.oldState?.type ??
      resourceTypeFromUrn(urn) ??
      "pulumi:Resource";
    if (!urn || type === "pulumi:pulumi:Stack") continue;
    const action = normalizePulumiOp(step.op);
    if (step.op === "refresh" && action !== "same") driftDetected = true;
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

  const outputs = parseStackOutputs(outputsRaw, input.fallbackOutputs);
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

/**
 * Escapes a string as a single POSIX shell argument using single quotes,
 * preventing variable expansion, command substitution, and word splitting.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildRunnerShellScript(input: {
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
        `pulumi config set ${shellQuote(entry.key)} "$${entry.envVar}" --non-interactive >/dev/null`,
    ),
    ...(input.secretConfigEntries ?? []).map(
      (entry) =>
        `printf '%s' "$${entry.envVar}" | pulumi config set --secret ${shellQuote(entry.key)} --non-interactive >/dev/null`,
    ),
  ];

  return [
    "set -euo pipefail",
    `WORKDIR="\${KABIRO_PULUMI_WORKDIR:-/tmp/kabiro-repo}"`,
    'rm -rf "$WORKDIR" && mkdir -p "$WORKDIR"',
    'git init -q "$WORKDIR"',
    'git -C "$WORKDIR" remote add origin "$KABIRO_REPO_CLONE_URL"',
    `git -C "$WORKDIR" fetch --depth 1 -q origin ${shellQuote(input.commitSha)}`,
    'git -C "$WORKDIR" checkout -q --detach FETCH_HEAD',
    `cd "$WORKDIR"/${shellQuote(input.workingDir)}`,
    'if [ -f "package.json" ]; then',
    "  if command -v bun >/dev/null 2>&1; then bun install --no-progress >/dev/null; else npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null; fi",
    "fi",
    'case "$PULUMI_BACKEND_URL" in file://*) mkdir -p "' +
      "$" +
      '{PULUMI_BACKEND_URL#file://}" ;; esac',
    'pulumi login "$PULUMI_BACKEND_URL" >/dev/null',
    `pulumi stack select ${shellQuote(input.stackName)} --create --non-interactive >/dev/null`,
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
