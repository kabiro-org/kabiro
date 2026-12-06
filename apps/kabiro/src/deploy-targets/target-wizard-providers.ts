import {
  type DeployTargetAuthMode,
  type DeployTargetConnectionTestResult,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  type DeployTargetSaveInput,
  type DeployTargetView,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";

export const ENVIRONMENTS: ReadonlyArray<{ value: DeployTargetEnvironment; label: string }> = [
  { value: "staging", label: "Staging" },
  { value: "production", label: "Production" },
  { value: "development", label: "Development" },
];

const PROVIDER_SHORT_LABEL: Record<DeployTargetProvider, string> = {
  hetzner: "Hetzner",
  cloudflare: "Cloudflare",
  kubernetes: "Kubernetes",
  aws: "AWS",
  gcp: "Google",
  azure: "Azure",
};

export function regionPresetsFor(
  provider: DeployTargetProvider,
): ReadonlyArray<{ value: string; label: string }> {
  if (provider === "hetzner") {
    return [
      { value: "fsn1", label: "fsn1 · EU" },
      { value: "nbg1", label: "nbg1 · DE" },
      { value: "hel1", label: "hel1 · FI" },
    ];
  }
  if (provider === "aws") {
    return [
      { value: "eu-central-1", label: "eu-central-1" },
      { value: "us-east-1", label: "us-east-1" },
      { value: "eu-west-1", label: "eu-west-1" },
    ];
  }
  if (provider === "gcp") {
    return [
      { value: "europe-west3", label: "europe-west3" },
      { value: "us-central1", label: "us-central1" },
    ];
  }
  if (provider === "azure") {
    return [
      { value: "westeurope", label: "westeurope" },
      { value: "eastus", label: "eastus" },
    ];
  }
  return [];
}

export function defaultAuthFor(
  provider: DeployTargetProvider,
  oidcPublicHttpsReady: boolean,
): DeployTargetAuthMode {
  return providerSupportsOidc(provider) && oidcPublicHttpsReady ? "oidc" : "token";
}

export function suggestedTargetName(
  provider: DeployTargetProvider,
  env: DeployTargetEnvironment,
): string {
  const envLabel = ENVIRONMENTS.find((e) => e.value === env)?.label ?? env;
  return `${envLabel} · ${PROVIDER_SHORT_LABEL[provider]}`;
}

export type CredentialFieldsState = {
  singleToken: string;
  awsAccessKey: string;
  awsSecretKey: string;
  awsRoleArn: string;
  gcpWifProvider: string;
  gcpServiceAccountEmail: string;
  azureClientId: string;
  azureTenantId: string;
  azureSubscriptionId: string;
  azureClientSecret: string;
};

export function initialCredentialState(initial?: DeployTargetView): CredentialFieldsState {
  const azureParts =
    initial?.provider === "azure" && initial.oidcRoleArn ? initial.oidcRoleArn.split("/") : [];
  const gcpRaw = initial?.provider === "gcp" ? (initial.oidcRoleArn ?? "") : "";
  const gcpHasPipe = gcpRaw.includes("|");
  return {
    singleToken: "",
    awsAccessKey: "",
    awsSecretKey: "",
    awsRoleArn: initial?.provider === "aws" ? (initial.oidcRoleArn ?? "") : "",
    gcpWifProvider: gcpHasPipe ? (gcpRaw.split("|")[0] ?? "") : "",
    gcpServiceAccountEmail: gcpRaw ? (gcpHasPipe ? (gcpRaw.split("|")[1] ?? "") : gcpRaw) : "",
    azureClientId: azureParts[0] ?? "",
    azureTenantId: azureParts[1] ?? "",
    azureSubscriptionId: azureParts[2] ?? "",
    azureClientSecret: "",
  };
}

export function composeOidcRoleArn(
  provider: DeployTargetProvider,
  authMode: DeployTargetAuthMode,
  creds: CredentialFieldsState,
): string | undefined {
  if (!providerSupportsOidc(provider) || authMode !== "oidc") return undefined;
  if (provider === "aws") return creds.awsRoleArn.trim() || undefined;
  if (provider === "gcp") {
    const pool = creds.gcpWifProvider.trim();
    const email = creds.gcpServiceAccountEmail.trim();
    if (pool && email) return `${pool}|${email}`;
    return email || pool || undefined;
  }
  if (provider === "azure") {
    const c = creds.azureClientId.trim();
    const tId = creds.azureTenantId.trim();
    const s = creds.azureSubscriptionId.trim();
    return c || tId || s ? `${c}/${tId}/${s}` : undefined;
  }
  return undefined;
}

export function composeProviderToken(
  provider: DeployTargetProvider,
  authMode: DeployTargetAuthMode,
  creds: CredentialFieldsState,
): string | undefined {
  if (providerSupportsOidc(provider) && authMode === "oidc") return undefined;
  if (provider === "aws") {
    const ak = creds.awsAccessKey.trim();
    const sk = creds.awsSecretKey.trim();
    return ak && sk ? `${ak}:${sk}` : undefined;
  }
  if (provider === "azure") {
    const c = creds.azureClientId.trim();
    const cs = creds.azureClientSecret.trim();
    const tId = creds.azureTenantId.trim();
    const s = creds.azureSubscriptionId.trim();
    return c && cs && tId && s ? `${c}:${cs}:${tId}:${s}` : undefined;
  }
  return creds.singleToken.trim() || undefined;
}

export function buildDeployTargetSavePayload(input: {
  initialId?: string | undefined;
  name: string;
  provider: DeployTargetProvider;
  environment: DeployTargetEnvironment;
  authMode: DeployTargetAuthMode;
  creds: CredentialFieldsState;
  region: string;
  verifyResult: DeployTargetConnectionTestResult | null;
  secretRows: ReadonlyArray<{ name: string; value: string }>;
  removedSecretKeys: readonly string[];
  stackConfigRows: ReadonlyArray<{ key: string; value: string }>;
  workingDir: string;
  stackName: string;
  stateBackendUrl: string;
  externalSecretRefs: string;
}): DeployTargetSaveInput {
  const cleanedSecrets = input.secretRows
    .map((row) => ({ name: row.name.trim(), value: row.value }))
    .filter((row) => row.name.length > 0 && row.value.length > 0);

  const cleanedStackConfig: Record<string, string> = {
    ...(input.verifyResult?.discoveredConfig ?? {}),
  };
  if (input.region.trim()) cleanedStackConfig["region"] = input.region.trim();
  for (const row of input.stackConfigRows) {
    const k = row.key.trim();
    if (k.length > 0) cleanedStackConfig[k] = row.value.trim();
  }

  const refs = input.externalSecretRefs
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const effectiveAuth: DeployTargetAuthMode = providerSupportsOidc(input.provider)
    ? input.authMode
    : "token";
  const oidcArn = composeOidcRoleArn(input.provider, input.authMode, input.creds);
  const tokenVal = composeProviderToken(input.provider, input.authMode, input.creds);

  return {
    ...(input.initialId ? { id: input.initialId } : {}),
    name: input.name.trim(),
    provider: input.provider,
    environment: input.environment,
    authMode: effectiveAuth,
    ...(oidcArn ? { oidcRoleArn: oidcArn } : {}),
    ...(tokenVal ? { providerToken: tokenVal } : {}),
    ...(cleanedSecrets.length > 0 ? { runtimeSecrets: cleanedSecrets } : {}),
    ...(input.removedSecretKeys.length > 0
      ? { removeSecretKeys: [...input.removedSecretKeys] }
      : {}),
    stackConfig: cleanedStackConfig,
    workingDir: input.workingDir.trim() || "infra",
    ...(input.stackName.trim() ? { stackName: input.stackName.trim() } : {}),
    stateBackendUrl: input.stateBackendUrl.trim(),
    externalSecretRefs: refs,
  };
}
