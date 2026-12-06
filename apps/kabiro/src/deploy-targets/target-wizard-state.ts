import { createMemo, createSignal } from "solid-js";
import {
  buildProviderSetupSnippet,
  type DeployTargetAuthMode,
  type DeployTargetConnectionTestResult,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  type DeployTargetView,
  deployTargetSlug,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";
import { plainErrorMessage } from "../command-error";
import {
  saveProjectDeployTarget,
  verifyDeployTargetDraft,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { ALL_PROVIDERS } from "./target-wizard-cloud-step";
import {
  buildDeployTargetSavePayload,
  type CredentialFieldsState,
  composeOidcRoleArn,
  composeProviderToken,
  defaultAuthFor,
  initialCredentialState,
  regionPresetsFor,
  suggestedTargetName,
} from "./target-wizard-providers";

type WizardInitProps = {
  projectID: string;
  projectSlug?: string | undefined;
  editingTarget?: DeployTargetView | undefined;
  oidcIssuerUrl: string | null;
  oidcPublicHttpsReady: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
};

function initialAuthMode(
  initial: DeployTargetView | undefined,
  oidcReady: boolean,
): DeployTargetAuthMode {
  if (!initial) return defaultAuthFor("hetzner", oidcReady);
  return providerSupportsOidc(initial.provider) ? initial.authMode : "token";
}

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

async function verifyWizardDraft(input: {
  projectID: string;
  name: string;
  provider: DeployTargetProvider;
  environment: DeployTargetEnvironment;
  authMode: DeployTargetAuthMode;
  creds: CredentialFieldsState;
  setVerifying: (v: boolean) => void;
  setError: (v: string) => void;
  setVerifyResult: (r: DeployTargetConnectionTestResult) => void;
}) {
  input.setVerifying(true);
  input.setError("");
  try {
    const effectiveAuth: DeployTargetAuthMode = providerSupportsOidc(input.provider)
      ? input.authMode
      : "token";
    const oidcArn = composeOidcRoleArn(input.provider, input.authMode, input.creds);
    const tokenVal = composeProviderToken(input.provider, input.authMode, input.creds);
    const res = await serverCall(
      verifyDeployTargetDraft({
        data: [
          input.projectID,
          {
            name: input.name.trim() || "Target",
            provider: input.provider,
            environment: input.environment,
            authMode: effectiveAuth,
            ...(oidcArn ? { oidcRoleArn: oidcArn } : {}),
            ...(tokenVal ? { providerToken: tokenVal } : {}),
          },
        ],
      }),
    );
    input.setVerifyResult(res);
  } catch (cause) {
    input.setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
  } finally {
    input.setVerifying(false);
  }
}

async function persistWizardTarget(input: {
  projectID: string;
  payload: ReturnType<typeof buildDeployTargetSavePayload>;
  setSaving: (v: boolean) => void;
  setError: (v: string) => void;
  onSaved: () => Promise<void> | void;
  onClose: () => void;
}) {
  input.setSaving(true);
  input.setError("");
  try {
    await serverCall(saveProjectDeployTarget({ data: [input.projectID, input.payload] }));
    input.setSaving(false);
    await input.onSaved();
    input.onClose();
  } catch (cause) {
    input.setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
  } finally {
    input.setSaving(false);
  }
}

function createWizardDerivedMemos(input: {
  props: WizardInitProps;
  name: () => string;
  provider: () => DeployTargetProvider;
  environment: () => DeployTargetEnvironment;
  authMode: () => DeployTargetAuthMode;
  creds: () => CredentialFieldsState;
}) {
  const resolvedOidcIssuerUrl = () =>
    input.props.oidcIssuerUrl || `${window.location.origin}/api/deploy-oidc`;
  const expectedOidcSubject = createMemo(
    () =>
      `project:${input.props.projectSlug || "project"}:target:${deployTargetSlug(input.name().trim() || "target")}:env:${input.environment()}`,
  );
  const setupGuide = createMemo(() =>
    buildProviderSetupSnippet({
      provider: input.provider(),
      authMode: providerSupportsOidc(input.provider()) ? input.authMode() : "token",
      issuerUrl: resolvedOidcIssuerUrl(),
      subject: expectedOidcSubject(),
    }),
  );
  const hasEnteredCredentials = createMemo(() =>
    Boolean(
      composeProviderToken(input.provider(), input.authMode(), input.creds()) ||
        composeOidcRoleArn(input.provider(), input.authMode(), input.creds()),
    ),
  );
  const providerLabel = () =>
    ALL_PROVIDERS.find((p) => p.value === input.provider())?.label ?? input.provider();
  return {
    resolvedOidcIssuerUrl,
    expectedOidcSubject,
    setupGuide,
    hasEnteredCredentials,
    providerLabel,
  };
}

function createCoreWizardSignals(initial: DeployTargetView | undefined, oidcReady: boolean) {
  const initProvider: DeployTargetProvider = initial?.provider ?? "hetzner";
  const initEnv: DeployTargetEnvironment = initial?.environment ?? "staging";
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
  const [authMode, setAuthMode] = createSignal<DeployTargetAuthMode>(
    initialAuthMode(initial, oidcReady),
  );
  const [creds, setCreds] = createSignal<CredentialFieldsState>(initialCredentialState(initial));
  const [verifying, setVerifying] = createSignal(false);
  const [verifyResult, setVerifyResult] = createSignal<DeployTargetConnectionTestResult | null>(
    null,
  );
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  return {
    step,
    setStep,
    editTab,
    setEditTab,
    setupOpen,
    setSetupOpen,
    provider,
    setProvider,
    environment,
    setEnvironment,
    name,
    setName,
    nameTouched,
    setNameTouched,
    region,
    setRegion,
    authMode,
    setAuthMode,
    creds,
    setCreds,
    verifying,
    setVerifying,
    verifyResult,
    setVerifyResult,
    saving,
    setSaving,
    error,
    setError,
  };
}

export function createTargetWizardState(props: WizardInitProps) {
  const initial = props.editingTarget;
  const sig = createCoreWizardSignals(initial, props.oidcPublicHttpsReady);
  const advanced = createAdvancedFieldsState(initial);
  const derived = createWizardDerivedMemos({
    props,
    name: sig.name,
    provider: sig.provider,
    environment: sig.environment,
    authMode: sig.authMode,
    creds: sig.creds,
  });

  const runVerification = () =>
    verifyWizardDraft({
      projectID: props.projectID,
      name: sig.name(),
      provider: sig.provider(),
      environment: sig.environment(),
      authMode: sig.authMode(),
      creds: sig.creds(),
      setVerifying: sig.setVerifying,
      setError: sig.setError,
      setVerifyResult: sig.setVerifyResult,
    });

  const submitSave = async (event?: Event) => {
    event?.preventDefault();
    if (!sig.name().trim() || sig.saving()) return;
    await persistWizardTarget({
      projectID: props.projectID,
      payload: buildDeployTargetSavePayload({
        initialId: initial?.id,
        name: sig.name(),
        provider: sig.provider(),
        environment: sig.environment(),
        authMode: sig.authMode(),
        creds: sig.creds(),
        region: sig.region(),
        verifyResult: sig.verifyResult(),
        secretRows: advanced.secretRows(),
        removedSecretKeys: advanced.removedSecretKeys(),
        stackConfigRows: advanced.stackConfigRows(),
        workingDir: advanced.workingDir(),
        stackName: advanced.stackName(),
        stateBackendUrl: advanced.stateBackendUrl(),
        externalSecretRefs: advanced.externalSecretRefs(),
      }),
      setSaving: sig.setSaving,
      setError: sig.setError,
      onSaved: props.onSaved,
      onClose: props.onClose,
    });
  };

  return {
    ...sig,
    ...derived,
    isEditing: () => Boolean(props.editingTarget),
    updateCred: <K extends keyof CredentialFieldsState>(key: K, value: string) =>
      sig.setCreds((prev) => ({ ...prev, [key]: value })),
    advanced,
    selectProvider(next: DeployTargetProvider) {
      sig.setProvider(next);
      sig.setAuthMode(defaultAuthFor(next, props.oidcPublicHttpsReady));
      sig.setRegion(regionPresetsFor(next)[0]?.value ?? "");
      if (!sig.nameTouched()) sig.setName(suggestedTargetName(next, sig.environment()));
      sig.setVerifyResult(null);
      sig.setError("");
    },
    selectEnvironment(next: DeployTargetEnvironment) {
      sig.setEnvironment(next);
      if (!sig.nameTouched()) sig.setName(suggestedTargetName(sig.provider(), next));
    },
    goToStep(next: 1 | 2 | 3) {
      sig.setStep(next);
      if (next === 3 && derived.hasEnteredCredentials()) void runVerification();
    },
    runVerification,
    submitSave,
  };
}
