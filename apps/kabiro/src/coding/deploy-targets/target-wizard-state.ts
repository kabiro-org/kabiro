import { createMemo, createSignal, createStore, snapshot } from "solid-js";
import {
  buildProviderSetupSnippet,
  type DeployTargetAuthMode,
  type DeployTargetConnectionTestResult,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  type DeployTargetSaveInput,
  deployTargetSlug,
  type DeployTargetView,
  providerSupportsOidc,
} from "#domain/deploy-targets";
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

export type WizardActionState =
  | { readonly kind: "idle" }
  | { readonly kind: "verifying"; readonly lastResult: DeployTargetConnectionTestResult | null }
  | { readonly kind: "verified"; readonly result: DeployTargetConnectionTestResult }
  | { readonly kind: "saving"; readonly lastResult: DeployTargetConnectionTestResult | null }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly lastResult: DeployTargetConnectionTestResult | null;
    };

type WizardFormState = {
  step: 1 | 2 | 3;
  editTab: "connection" | "setup" | "advanced";
  setupOpen: boolean;
  provider: DeployTargetProvider;
  environment: DeployTargetEnvironment;
  name: string;
  nameTouched: boolean;
  region: string;
  authMode: DeployTargetAuthMode;
  creds: CredentialFieldsState;
  removedSecretKeys: string[];
  secretRows: Array<{ name: string; value: string }>;
  stackConfigRows: Array<{ key: string; value: string }>;
  workingDir: string;
  stackName: string;
  stateBackendUrl: string;
  externalSecretRefs: string;
};

type Updater<T> = T | ((prev: T) => T);

function applyUpdater<T>(current: T, next: Updater<T>): T {
  return typeof next === "function" ? (next as (prev: T) => T)(current) : next;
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

function initialWizardFormState(
  initial: DeployTargetView | undefined,
  oidcPublicHttpsReady: boolean,
): WizardFormState {
  const initProvider: DeployTargetProvider = initial?.provider ?? "hetzner";
  const initEnv: DeployTargetEnvironment = initial?.environment ?? "staging";
  const initAuth: DeployTargetAuthMode = initial
    ? providerSupportsOidc(initial.provider)
      ? initial.authMode
      : "token"
    : defaultAuthFor("hetzner", oidcPublicHttpsReady);

  return {
    step: 1,
    editTab: "connection",
    setupOpen: false,
    provider: initProvider,
    environment: initEnv,
    name: initial?.name ?? suggestedTargetName(initProvider, initEnv),
    nameTouched: Boolean(initial),
    region: initial?.stackConfig?.["region"] ?? regionPresetsFor(initProvider)[0]?.value ?? "",
    authMode: initAuth,
    creds: initialCredentialState(initial),
    removedSecretKeys: [],
    secretRows: [],
    stackConfigRows: Object.entries(initial?.stackConfig ?? {})
      .filter(([k]) => k !== "region")
      .map(([key, value]) => ({ key, value })),
    workingDir: initial?.workingDir ?? "infra",
    stackName: initial?.stackName ?? "",
    stateBackendUrl: initial?.stateBackendUrl ?? "",
    externalSecretRefs: (initial?.externalSecretRefs ?? []).join(", "),
  };
}

function verifyResultFromAction(state: WizardActionState): DeployTargetConnectionTestResult | null {
  switch (state.kind) {
    case "idle":
      return null;
    case "verified":
      return state.result;
    case "verifying":
    case "saving":
    case "error":
      return state.lastResult;
  }
}

export function createTargetWizardState(props: WizardInitProps) {
  const initial = props.editingTarget;
  const existingSecretKeys = initial?.secretKeys ?? [];

  const [form, setForm] = createStore<WizardFormState>(
    initialWizardFormState(initial, props.oidcPublicHttpsReady),
  );
  const [action, setAction] = createSignal<WizardActionState>({ kind: "idle" });
  let actionSeq = 0;

  const setField =
    <K extends keyof WizardFormState>(key: K) =>
    (next: Updater<WizardFormState[K]>) =>
      setForm((draft) => {
        draft[key] = applyUpdater(draft[key], next);
      });

  const verifying = () => action().kind === "verifying";
  const verifyResult = () => verifyResultFromAction(action());
  const saving = () => action().kind === "saving";
  const error = () => {
    const state = action();
    return state.kind === "error" ? state.message : "";
  };

  const visibleSavedSecrets = createMemo(() =>
    existingSecretKeys.filter((k) => !form.removedSecretKeys.includes(k)),
  );
  const advanced = {
    removedSecretKeys: () => form.removedSecretKeys,
    setRemovedSecretKeys: setField("removedSecretKeys"),
    secretRows: () => form.secretRows,
    setSecretRows: setField("secretRows"),
    stackConfigRows: () => form.stackConfigRows,
    setStackConfigRows: setField("stackConfigRows"),
    workingDir: () => form.workingDir,
    setWorkingDir: setField("workingDir"),
    stackName: () => form.stackName,
    setStackName: setField("stackName"),
    stateBackendUrl: () => form.stateBackendUrl,
    setStateBackendUrl: setField("stateBackendUrl"),
    externalSecretRefs: () => form.externalSecretRefs,
    setExternalSecretRefs: setField("externalSecretRefs"),
    visibleSavedSecrets,
  };

  const resolvedOidcIssuerUrl = () =>
    props.oidcIssuerUrl || `${window.location.origin}/api/deploy-oidc`;
  const expectedOidcSubject = createMemo(
    () =>
      `project:${props.projectSlug || "project"}:target:${deployTargetSlug(form.name.trim() || "target")}:env:${form.environment}`,
  );
  const setupGuide = createMemo(() =>
    buildProviderSetupSnippet({
      provider: form.provider,
      authMode: providerSupportsOidc(form.provider) ? form.authMode : "token",
      issuerUrl: resolvedOidcIssuerUrl(),
      subject: expectedOidcSubject(),
    }),
  );
  const hasEnteredCredentials = createMemo(() => {
    const authFields = composeCredentialPayload(form.provider, form.authMode, form.creds);
    return Boolean(authFields.providerToken || authFields.oidcRoleArn);
  });
  const providerLabel = () => deployProviderLabel(form.provider);

  const runVerification = async () => {
    if (saving() || verifying()) return;
    const seq = ++actionSeq;
    const lastResult = verifyResult();
    setAction({ kind: "verifying", lastResult });
    try {
      const current = snapshot(form);
      const authFields = composeCredentialPayload(
        current.provider,
        current.authMode,
        current.creds,
      );
      const res = await serverCall(
        verifyDeployTargetDraft({
          data: [
            props.projectID,
            {
              name: current.name.trim() || "Target",
              provider: current.provider,
              environment: current.environment,
              ...authFields,
            },
          ],
        }),
      );
      if (seq !== actionSeq) return;
      setAction({ kind: "verified", result: res });
    } catch (cause) {
      if (seq !== actionSeq) return;
      setAction({
        kind: "error",
        message: plainErrorMessage(cause instanceof Error ? cause.message : String(cause)),
        lastResult,
      });
    }
  };

  const submitSave = async (event?: Event) => {
    event?.preventDefault();
    if (!form.name.trim() || saving()) return;
    const seq = ++actionSeq;
    const lastResult = verifyResult();
    setAction({ kind: "saving", lastResult });
    try {
      const current = snapshot(form);
      const payload = buildDeployTargetSavePayload({
        initialId: initial?.id,
        name: current.name,
        provider: current.provider,
        environment: current.environment,
        authMode: current.authMode,
        creds: current.creds,
        region: current.region,
        verifyResult: lastResult,
        secretRows: current.secretRows,
        removedSecretKeys: current.removedSecretKeys,
        stackConfigRows: current.stackConfigRows,
        workingDir: current.workingDir,
        stackName: current.stackName,
        stateBackendUrl: current.stateBackendUrl,
        externalSecretRefs: current.externalSecretRefs,
      });
      await serverCall(saveProjectDeployTarget({ data: [props.projectID, payload] }));
      if (seq === actionSeq) {
        setAction(lastResult ? { kind: "verified", result: lastResult } : { kind: "idle" });
      }
      await props.onSaved();
      props.onClose();
    } catch (cause) {
      if (seq !== actionSeq) return;
      setAction({
        kind: "error",
        message: plainErrorMessage(cause instanceof Error ? cause.message : String(cause)),
        lastResult,
      });
    }
  };

  return {
    step: () => form.step,
    setStep: setField("step"),
    editTab: () => form.editTab,
    setEditTab: setField("editTab"),
    setupOpen: () => form.setupOpen,
    setSetupOpen: setField("setupOpen"),
    provider: () => form.provider,
    environment: () => form.environment,
    setEnvironment: setField("environment"),
    name: () => form.name,
    setName: setField("name"),
    setNameTouched: setField("nameTouched"),
    region: () => form.region,
    setRegion: setField("region"),
    authMode: () => form.authMode,
    setAuthMode: setField("authMode"),
    creds: () => form.creds,
    action,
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
      setForm((draft) => {
        draft.creds[key] = value;
      }),
    advanced,
    selectProvider(next: DeployTargetProvider) {
      actionSeq++;
      setForm((draft) => {
        draft.provider = next;
        draft.authMode = defaultAuthFor(next, props.oidcPublicHttpsReady);
        draft.region = regionPresetsFor(next)[0]?.value ?? "";
        if (!draft.nameTouched) draft.name = suggestedTargetName(next, draft.environment);
      });
      setAction({ kind: "idle" });
    },
    selectEnvironment(next: DeployTargetEnvironment) {
      setForm((draft) => {
        draft.environment = next;
        if (!draft.nameTouched) draft.name = suggestedTargetName(draft.provider, next);
      });
    },
    goToStep(next: 1 | 2 | 3) {
      setForm((draft) => {
        draft.step = next;
      });
      if (next === 3 && hasEnteredCredentials()) void runVerification();
    },
    runVerification,
    submitSave,
  };
}
