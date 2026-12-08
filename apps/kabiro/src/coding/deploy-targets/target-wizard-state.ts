import { createMemo, createSignal } from "solid-js";
import {
  buildProviderSetupSnippet,
  type DeployTargetAuthMode,
  type DeployTargetConnectionTestResult,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  type DeployTargetSaveInput,
  type DeployTargetView,
  deployTargetSlug,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";
import { plainErrorMessage } from "../../shared/command-error";
import {
  saveProjectDeployTarget,
  verifyDeployTargetDraft,
} from "../../platform/server-functions/deploy-targets";
import { serverCall } from "../../platform/server-functions/result";

export type ProviderOption = {
  value: DeployTargetProvider;
  label: string;
  tagline: string;
};

export const QUICK_PROVIDERS: ReadonlyArray<ProviderOption> = [
  { value: "hetzner", label: "Hetzner Cloud", tagline: "1 API token · EU" },
  { value: "cloudflare", label: "Cloudflare", tagline: "1 token · Auto account" },
  { value: "kubernetes", label: "Kubernetes", tagline: "Kubeconfig file" },
];

export const HYPERSCALER_PROVIDERS: ReadonlyArray<ProviderOption> = [
  { value: "aws", label: "AWS", tagline: "OIDC or Access Key" },
  { value: "gcp", label: "Google Cloud", tagline: "OIDC or Service Acct" },
  { value: "azure", label: "Azure", tagline: "OIDC or Principal" },
];

const ALL_PROVIDERS: ReadonlyArray<ProviderOption> = [...QUICK_PROVIDERS, ...HYPERSCALER_PROVIDERS];

export function deployProviderLabel(provider: DeployTargetProvider): string {
  return ALL_PROVIDERS.find((p) => p.value === provider)?.label ?? provider;
}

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

const REGION_PRESETS: Partial<
  Record<DeployTargetProvider, ReadonlyArray<{ value: string; label: string }>>
> = {
  hetzner: [
    { value: "fsn1", label: "fsn1 · EU" },
    { value: "nbg1", label: "nbg1 · DE" },
    { value: "hel1", label: "hel1 · FI" },
  ],
  aws: [
    { value: "eu-central-1", label: "eu-central-1" },
    { value: "us-east-1", label: "us-east-1" },
    { value: "eu-west-1", label: "eu-west-1" },
  ],
  gcp: [
    { value: "europe-west3", label: "europe-west3" },
    { value: "us-central1", label: "us-central1" },
  ],
  azure: [
    { value: "westeurope", label: "westeurope" },
    { value: "eastus", label: "eastus" },
  ],
};

export function regionPresetsFor(
  provider: DeployTargetProvider,
): ReadonlyArray<{ value: string; label: string }> {
  return REGION_PRESETS[provider] ?? [];
}

function defaultAuthFor(
  provider: DeployTargetProvider,
  oidcPublicHttpsReady: boolean,
): DeployTargetAuthMode {
  return providerSupportsOidc(provider) && oidcPublicHttpsReady ? "oidc" : "token";
}

function suggestedTargetName(provider: DeployTargetProvider, env: DeployTargetEnvironment): string {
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

function initialCredentialState(initial?: DeployTargetView): CredentialFieldsState {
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

function composeOidcRoleArn(
  provider: DeployTargetProvider,
  creds: CredentialFieldsState,
): string | undefined {
  if (provider === "aws") return creds.awsRoleArn.trim() || undefined;
  if (provider === "gcp") {
    const pool = creds.gcpWifProvider.trim();
    const email = creds.gcpServiceAccountEmail.trim();
    return pool && email ? `${pool}|${email}` : email || pool || undefined;
  }
  if (provider === "azure") {
    const c = creds.azureClientId.trim();
    const tId = creds.azureTenantId.trim();
    const s = creds.azureSubscriptionId.trim();
    return c || tId || s ? `${c}/${tId}/${s}` : undefined;
  }
  return undefined;
}

function composeProviderToken(
  provider: DeployTargetProvider,
  creds: CredentialFieldsState,
): string | undefined {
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

function composeCredentialPayload(
  provider: DeployTargetProvider,
  authMode: DeployTargetAuthMode,
  creds: CredentialFieldsState,
): { authMode: DeployTargetAuthMode; oidcRoleArn?: string; providerToken?: string } {
  const effectiveAuth: DeployTargetAuthMode = providerSupportsOidc(provider) ? authMode : "token";
  if (effectiveAuth === "oidc") {
    const oidcRoleArn = composeOidcRoleArn(provider, creds);
    return { authMode: effectiveAuth, ...(oidcRoleArn ? { oidcRoleArn } : {}) };
  }
  const providerToken = composeProviderToken(provider, creds);
  return { authMode: effectiveAuth, ...(providerToken ? { providerToken } : {}) };
}

function buildDeployTargetSavePayload(input: {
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
  const authFields = composeCredentialPayload(input.provider, input.authMode, input.creds);

  return {
    ...(input.initialId ? { id: input.initialId } : {}),
    name: input.name.trim(),
    provider: input.provider,
    environment: input.environment,
    ...authFields,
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

type WizardInitProps = {
  projectID: string;
  projectSlug?: string | undefined;
  editingTarget?: DeployTargetView | undefined;
  oidcIssuerUrl: string | null;
  oidcPublicHttpsReady: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
};

function createAdvancedFieldsState(initial: DeployTargetView | undefined) {
  const [existingSecretKeys] = createSignal<string[]>(initial?.secretKeys ?? []);
  const [removedSecretKeys, setRemovedSecretKeys] = createSignal<string[]>([]);
  const [secretRows, setSecretRows] = createSignal<Array<{ name: string; value: string }>>([]);
  const [stackConfigRows, setStackConfigRows] = createSignal<Array<{ key: string; value: string }>>(
    Object.entries(initial?.stackConfig ?? {})
      .filter(([k]) => k !== "region")
      .map(([key, value]) => ({ key, value })),
  );
  const [workingDir, setWorkingDir] = createSignal(initial?.workingDir ?? "infra");
  const [stackName, setStackName] = createSignal(initial?.stackName ?? "");
  const [stateBackendUrl, setStateBackendUrl] = createSignal(initial?.stateBackendUrl ?? "");
  const [externalSecretRefs, setExternalSecretRefs] = createSignal(
    (initial?.externalSecretRefs ?? []).join(", "),
  );
  const visibleSavedSecrets = createMemo(() =>
    existingSecretKeys().filter((k) => !removedSecretKeys().includes(k)),
  );
  return {
    removedSecretKeys,
    setRemovedSecretKeys,
    secretRows,
    setSecretRows,
    stackConfigRows,
    setStackConfigRows,
    workingDir,
    setWorkingDir,
    stackName,
    setStackName,
    stateBackendUrl,
    setStateBackendUrl,
    externalSecretRefs,
    setExternalSecretRefs,
    visibleSavedSecrets,
  };
}

export function createTargetWizardState(props: WizardInitProps) {
  const initial = props.editingTarget;
  const initProvider: DeployTargetProvider = initial?.provider ?? "hetzner";
  const initEnv: DeployTargetEnvironment = initial?.environment ?? "staging";
  const initAuth: DeployTargetAuthMode = initial
    ? providerSupportsOidc(initial.provider)
      ? initial.authMode
      : "token"
    : defaultAuthFor("hetzner", props.oidcPublicHttpsReady);

  const [step, setStep] = createSignal<1 | 2 | 3>(1);
  const [editTab, setEditTab] = createSignal<"connection" | "setup" | "advanced">("connection");
  const [setupOpen, setSetupOpen] = createSignal(false);
  const [provider, setProvider] = createSignal<DeployTargetProvider>(initProvider);
  const [environment, setEnvironment] = createSignal<DeployTargetEnvironment>(initEnv);
  const [name, setName] = createSignal(initial?.name ?? suggestedTargetName(initProvider, initEnv));
  const [nameTouched, setNameTouched] = createSignal(Boolean(initial));
  const [region, setRegion] = createSignal(
    initial?.stackConfig?.["region"] ?? regionPresetsFor(initProvider)[0]?.value ?? "",
  );
  const [authMode, setAuthMode] = createSignal<DeployTargetAuthMode>(initAuth);
  const [creds, setCreds] = createSignal<CredentialFieldsState>(initialCredentialState(initial));
  const [verifying, setVerifying] = createSignal(false);
  const [verifyResult, setVerifyResult] = createSignal<DeployTargetConnectionTestResult | null>(
    null,
  );
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const advanced = createAdvancedFieldsState(initial);

  const resolvedOidcIssuerUrl = () =>
    props.oidcIssuerUrl || `${window.location.origin}/api/deploy-oidc`;
  const expectedOidcSubject = createMemo(
    () =>
      `project:${props.projectSlug || "project"}:target:${deployTargetSlug(name().trim() || "target")}:env:${environment()}`,
  );
  const setupGuide = createMemo(() =>
    buildProviderSetupSnippet({
      provider: provider(),
      authMode: providerSupportsOidc(provider()) ? authMode() : "token",
      issuerUrl: resolvedOidcIssuerUrl(),
      subject: expectedOidcSubject(),
    }),
  );
  const hasEnteredCredentials = createMemo(() => {
    const authFields = composeCredentialPayload(provider(), authMode(), creds());
    return Boolean(authFields.providerToken || authFields.oidcRoleArn);
  });
  const providerLabel = () => deployProviderLabel(provider());

  const runVerification = async () => {
    setVerifying(true);
    setError("");
    try {
      const authFields = composeCredentialPayload(provider(), authMode(), creds());
      const res = await serverCall(
        verifyDeployTargetDraft({
          data: [
            props.projectID,
            {
              name: name().trim() || "Target",
              provider: provider(),
              environment: environment(),
              ...authFields,
            },
          ],
        }),
      );
      setVerifyResult(res);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setVerifying(false);
    }
  };

  const submitSave = async (event?: Event) => {
    event?.preventDefault();
    if (!name().trim() || saving()) return;
    setSaving(true);
    setError("");
    try {
      const payload = buildDeployTargetSavePayload({
        initialId: initial?.id,
        name: name(),
        provider: provider(),
        environment: environment(),
        authMode: authMode(),
        creds: creds(),
        region: region(),
        verifyResult: verifyResult(),
        secretRows: advanced.secretRows(),
        removedSecretKeys: advanced.removedSecretKeys(),
        stackConfigRows: advanced.stackConfigRows(),
        workingDir: advanced.workingDir(),
        stackName: advanced.stackName(),
        stateBackendUrl: advanced.stateBackendUrl(),
        externalSecretRefs: advanced.externalSecretRefs(),
      });
      await serverCall(saveProjectDeployTarget({ data: [props.projectID, payload] }));
      setSaving(false);
      await props.onSaved();
      props.onClose();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSaving(false);
    }
  };

  return {
    step,
    setStep,
    editTab,
    setEditTab,
    setupOpen,
    setSetupOpen,
    provider,
    environment,
    setEnvironment,
    name,
    setName,
    setNameTouched,
    region,
    setRegion,
    authMode,
    setAuthMode,
    creds,
    verifying,
    verifyResult,
    saving,
    error,
    resolvedOidcIssuerUrl,
    expectedOidcSubject,
    setupGuide,
    hasEnteredCredentials,
    providerLabel,
    isEditing: () => Boolean(props.editingTarget),
    updateCred: <K extends keyof CredentialFieldsState>(key: K, value: string) =>
      setCreds((prev) => ({ ...prev, [key]: value })),
    advanced,
    selectProvider(next: DeployTargetProvider) {
      setProvider(next);
      setAuthMode(defaultAuthFor(next, props.oidcPublicHttpsReady));
      setRegion(regionPresetsFor(next)[0]?.value ?? "");
      if (!nameTouched()) setName(suggestedTargetName(next, environment()));
      setVerifyResult(null);
      setError("");
    },
    selectEnvironment(next: DeployTargetEnvironment) {
      setEnvironment(next);
      if (!nameTouched()) setName(suggestedTargetName(provider(), next));
    },
    goToStep(next: 1 | 2 | 3) {
      setStep(next);
      if (next === 3 && hasEnteredCredentials()) void runVerification();
    },
    runVerification,
    submitSave,
  };
}
