import { createMemo, createSignal, For, Show } from "solid-js";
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
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { CodeSnippetBlock } from "../project-agents/code-snippet-block";
import {
  saveProjectDeployTarget,
  verifyDeployTargetDraft,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ProviderIcon } from "./provider-icon";

export const QUICK_PROVIDERS: ReadonlyArray<{
  value: DeployTargetProvider;
  label: string;
  tagline: string;
}> = [
  { value: "hetzner", label: "Hetzner Cloud", tagline: "1 API token · EU" },
  { value: "cloudflare", label: "Cloudflare", tagline: "1 token · Auto account" },
  { value: "kubernetes", label: "Kubernetes", tagline: "Kubeconfig file" },
];

export const HYPERSCALER_PROVIDERS: ReadonlyArray<{
  value: DeployTargetProvider;
  label: string;
  tagline: string;
}> = [
  { value: "aws", label: "AWS", tagline: "OIDC or Access Key" },
  { value: "gcp", label: "Google Cloud", tagline: "OIDC or Service Acct" },
  { value: "azure", label: "Azure", tagline: "OIDC or Principal" },
];

export const ALL_PROVIDERS = [...QUICK_PROVIDERS, ...HYPERSCALER_PROVIDERS];

const ENVIRONMENTS: ReadonlyArray<{ value: DeployTargetEnvironment; label: string }> = [
  { value: "staging", label: "Staging" },
  { value: "production", label: "Production" },
  { value: "development", label: "Development" },
];

function regionPresetsFor(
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

function defaultAuthFor(
  provider: DeployTargetProvider,
  oidcPublicHttpsReady: boolean,
): DeployTargetAuthMode {
  return providerSupportsOidc(provider) && oidcPublicHttpsReady ? "oidc" : "token";
}

function suggestedTargetName(provider: DeployTargetProvider, env: DeployTargetEnvironment): string {
  const envLabel = ENVIRONMENTS.find((e) => e.value === env)?.label ?? env;
  const provLabel =
    ALL_PROVIDERS.find((p) => p.value === provider)?.label.split(" ")[0] ?? provider;
  return `${envLabel} · ${provLabel}`;
}

export function DeployTargetDialog(props: {
  projectID: string;
  projectSlug?: string | undefined;
  editingTarget?: DeployTargetView | undefined;
  oidcIssuerUrl: string | null;
  oidcPublicHttpsReady: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const isEditing = () => Boolean(props.editingTarget);
  const initial = props.editingTarget;

  const [step, setStep] = createSignal<1 | 2 | 3>(1);
  const [editTab, setEditTab] = createSignal<"connection" | "setup" | "advanced">("connection");
  const [setupOpen, setSetupOpen] = createSignal(false);

  const [provider, setProvider] = createSignal<DeployTargetProvider>(
    initial?.provider ?? "hetzner",
  );
  const [environment, setEnvironment] = createSignal<DeployTargetEnvironment>(
    initial?.environment ?? "staging",
  );
  const [name, setName] = createSignal(
    initial?.name ??
      suggestedTargetName(initial?.provider ?? "hetzner", initial?.environment ?? "staging"),
  );
  const [nameTouched, setNameTouched] = createSignal(Boolean(initial));
  const [region, setRegion] = createSignal(
    initial?.stackConfig?.["region"] ??
      regionPresetsFor(initial?.provider ?? "hetzner")[0]?.value ??
      "",
  );

  const [authMode, setAuthMode] = createSignal<DeployTargetAuthMode>(
    initial
      ? providerSupportsOidc(initial.provider)
        ? initial.authMode
        : "token"
      : defaultAuthFor("hetzner", props.oidcPublicHttpsReady),
  );

  // Provider-native credential inputs (zero colon/slash/pipe syntax!)
  const [singleToken, setSingleToken] = createSignal("");
  const [awsAccessKey, setAwsAccessKey] = createSignal("");
  const [awsSecretKey, setAwsSecretKey] = createSignal("");
  const [awsRoleArn, setAwsRoleArn] = createSignal(
    initial?.provider === "aws" ? (initial.oidcRoleArn ?? "") : "",
  );
  const [gcpWifProvider, setGcpWifProvider] = createSignal(
    initial?.provider === "gcp" && initial.oidcRoleArn?.includes("|")
      ? (initial.oidcRoleArn.split("|")[0] ?? "")
      : "",
  );
  const [gcpServiceAccountEmail, setGcpServiceAccountEmail] = createSignal(
    initial?.provider === "gcp" && initial.oidcRoleArn
      ? initial.oidcRoleArn.includes("|")
        ? (initial.oidcRoleArn.split("|")[1] ?? "")
        : initial.oidcRoleArn
      : "",
  );
  const initialAzureParts =
    initial?.provider === "azure" && initial.oidcRoleArn ? initial.oidcRoleArn.split("/") : [];
  const [azureClientId, setAzureClientId] = createSignal(initialAzureParts[0] ?? "");
  const [azureTenantId, setAzureTenantId] = createSignal(initialAzureParts[1] ?? "");
  const [azureSubscriptionId, setAzureSubscriptionId] = createSignal(initialAzureParts[2] ?? "");
  const [azureClientSecret, setAzureClientSecret] = createSignal("");

  // Edit-mode Advanced fields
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

  // Verification & Save state
  const [verifying, setVerifying] = createSignal(false);
  const [verifyResult, setVerifyResult] = createSignal<DeployTargetConnectionTestResult | null>(
    null,
  );
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");

  let fileInputRef: HTMLInputElement | undefined;

  function selectProvider(next: DeployTargetProvider) {
    setProvider(next);
    setAuthMode(defaultAuthFor(next, props.oidcPublicHttpsReady));
    const presets = regionPresetsFor(next);
    setRegion(presets[0]?.value ?? "");
    if (!nameTouched()) setName(suggestedTargetName(next, environment()));
    setVerifyResult(null);
    setError("");
  }

  function selectEnvironment(next: DeployTargetEnvironment) {
    setEnvironment(next);
    if (!nameTouched()) setName(suggestedTargetName(provider(), next));
  }

  function composeOidcRoleArn(): string | undefined {
    const p = provider();
    if (!providerSupportsOidc(p) || authMode() !== "oidc") return undefined;
    if (p === "aws") return awsRoleArn().trim() || undefined;
    if (p === "gcp") {
      const pool = gcpWifProvider().trim();
      const email = gcpServiceAccountEmail().trim();
      if (pool && email) return `${pool}|${email}`;
      return email || pool || undefined;
    }
    if (p === "azure") {
      const c = azureClientId().trim();
      const tId = azureTenantId().trim();
      const s = azureSubscriptionId().trim();
      return c || tId || s ? `${c}/${tId}/${s}` : undefined;
    }
    return undefined;
  }

  function composeProviderToken(): string | undefined {
    const p = provider();
    if (providerSupportsOidc(p) && authMode() === "oidc") return undefined;
    if (p === "aws") {
      const ak = awsAccessKey().trim();
      const sk = awsSecretKey().trim();
      return ak && sk ? `${ak}:${sk}` : undefined;
    }
    if (p === "azure") {
      const c = azureClientId().trim();
      const cs = azureClientSecret().trim();
      const tId = azureTenantId().trim();
      const s = azureSubscriptionId().trim();
      return c && cs && tId && s ? `${c}:${cs}:${tId}:${s}` : undefined;
    }
    return singleToken().trim() || undefined;
  }

  async function runVerification() {
    setVerifying(true);
    setError("");
    try {
      const effectiveAuth: DeployTargetAuthMode = providerSupportsOidc(provider())
        ? authMode()
        : "token";
      const res = await serverCall(
        verifyDeployTargetDraft({
          data: [
            props.projectID,
            {
              name: name().trim() || "Target",
              provider: provider(),
              environment: environment(),
              authMode: effectiveAuth,
              ...(composeOidcRoleArn() ? { oidcRoleArn: composeOidcRoleArn() } : {}),
              ...(composeProviderToken() ? { providerToken: composeProviderToken() } : {}),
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
  }

  async function handleFileDrop(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const text = await file.text();
    setSingleToken(text.trim());
    input.value = "";
  }

  async function submitSave(event?: Event) {
    event?.preventDefault();
    if (!name().trim() || saving()) return;
    setSaving(true);
    setError("");
    try {
      const cleanedSecrets = secretRows()
        .map((row) => ({ name: row.name.trim(), value: row.value }))
        .filter((row) => row.name.length > 0 && row.value.length > 0);
      const cleanedStackConfig: Record<string, string> = {
        ...(verifyResult()?.discoveredConfig ?? {}),
      };
      if (region().trim()) cleanedStackConfig["region"] = region().trim();
      for (const row of stackConfigRows()) {
        const k = row.key.trim();
        if (k.length > 0) cleanedStackConfig[k] = row.value.trim();
      }
      const refs = externalSecretRefs()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const effectiveAuth: DeployTargetAuthMode = providerSupportsOidc(provider())
        ? authMode()
        : "token";
      const oidcArn = composeOidcRoleArn();
      const tokenVal = composeProviderToken();

      const payload: DeployTargetSaveInput = {
        ...(initial?.id ? { id: initial.id } : {}),
        name: name().trim(),
        provider: provider(),
        environment: environment(),
        authMode: effectiveAuth,
        ...(oidcArn ? { oidcRoleArn: oidcArn } : {}),
        ...(tokenVal ? { providerToken: tokenVal } : {}),
        ...(cleanedSecrets.length > 0 ? { runtimeSecrets: cleanedSecrets } : {}),
        ...(removedSecretKeys().length > 0 ? { removeSecretKeys: removedSecretKeys() } : {}),
        stackConfig: cleanedStackConfig,
        workingDir: workingDir().trim() || "infra",
        ...(stackName().trim() ? { stackName: stackName().trim() } : {}),
        stateBackendUrl: stateBackendUrl().trim(),
        externalSecretRefs: refs,
      };

      await serverCall(saveProjectDeployTarget({ data: [props.projectID, payload] }));
      setSaving(false);
      await props.onSaved();
      props.onClose();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSaving(false);
    }
  }

  const expectedOidcSubject = createMemo(() => {
    const slug = deployTargetSlug(name().trim() || "target");
    const projSlug = props.projectSlug || "project";
    return `project:${projSlug}:target:${slug}:env:${environment()}`;
  });

  const setupGuide = createMemo(() =>
    buildProviderSetupSnippet({
      provider: provider(),
      authMode: providerSupportsOidc(provider()) ? authMode() : "token",
      issuerUrl: props.oidcIssuerUrl || `${window.location.origin}/api/deploy-oidc`,
      subject: expectedOidcSubject(),
    }),
  );

  const hasEnteredCredentials = createMemo(() =>
    Boolean(composeProviderToken() || composeOidcRoleArn()),
  );

  const visibleSavedSecrets = createMemo(() =>
    existingSecretKeys().filter((k) => !removedSecretKeys().includes(k)),
  );

  const providerLabel = () =>
    ALL_PROVIDERS.find((p) => p.value === provider())?.label ?? provider();

  const renderCredentialFields = () => (
    <div class="grid gap-3.5">
      <Show when={providerSupportsOidc(provider())}>
        <div class="grid gap-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink-muted">
              {t("desktop.deployTargetsFieldAuth")}
            </span>
            <div class="grid w-44 grid-cols-2 gap-1">
              <For
                each={
                  [
                    { value: "oidc", label: "OIDC" },
                    { value: "token", label: t("desktop.deployWizardAuthCredentials") },
                  ] as const
                }
              >
                {(opt) => {
                  const selected = () => authMode() === opt.value;
                  return (
                    <button
                      type="button"
                      aria-pressed={selected() ? "true" : "false"}
                      data-selected={selected() ? "true" : "false"}
                      class="h-7 cursor-pointer rounded-[6px] border border-line-subtle bg-window text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                      onClick={() => setAuthMode(opt.value)}
                    >
                      {opt.label}
                    </button>
                  );
                }}
              </For>
            </div>
          </div>
          <Show when={!props.oidcPublicHttpsReady}>
            <p class="m-0 rounded-[7px] border border-line-subtle bg-window px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
              {t("desktop.deployWizardLocalOidcNote")}
            </p>
          </Show>
        </div>
      </Show>

      {/* AWS */}
      <Show when={provider() === "aws"}>
        <Show
          when={authMode() === "oidc"}
          fallback={
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="grid gap-1">
                <span class="text-xs font-medium text-ink-muted">Access Key ID</span>
                <Input
                  class="h-8.5 font-mono text-xs"
                  placeholder="AKIA…"
                  value={awsAccessKey()}
                  onValueChange={setAwsAccessKey}
                />
              </label>
              <label class="grid gap-1">
                <span class="text-xs font-medium text-ink-muted">Secret Access Key</span>
                <Input
                  type="password"
                  class="h-8.5 font-mono text-xs"
                  placeholder={isEditing() ? t("desktop.deployTargetsTokenLeaveBlank") : "••••••••"}
                  value={awsSecretKey()}
                  onValueChange={setAwsSecretKey}
                />
              </label>
            </div>
          }
        >
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">
              {t("desktop.deployTargetsFieldOidcRole")}
            </span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="arn:aws:iam::123456789012:role/kabiro-deploy"
              value={awsRoleArn()}
              onValueChange={setAwsRoleArn}
            />
          </label>
        </Show>
      </Show>

      {/* GCP */}
      <Show when={provider() === "gcp"}>
        <Show
          when={authMode() === "oidc"}
          fallback={
            <div class="grid gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-ink-muted">Service Account JSON</span>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
                  onClick={() => fileInputRef?.click()}
                >
                  {t("desktop.deployWizardDropFile")} (.json)
                </button>
              </div>
              <textarea
                rows={4}
                class="w-full resize-y rounded-[7px] border border-line-subtle bg-input px-3 py-2 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
                placeholder='{"type":"service_account","project_id":"…","client_email":"…"}'
                value={singleToken()}
                onInput={(e) => setSingleToken(e.currentTarget.value)}
              />
            </div>
          }
        >
          <div class="grid gap-3">
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-muted">Workload Identity Provider</span>
              <Input
                class="h-8.5 font-mono text-xs"
                placeholder="projects/123456/locations/global/workloadIdentityPools/kabiro/providers/kabiro"
                value={gcpWifProvider()}
                onValueChange={setGcpWifProvider}
              />
            </label>
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-muted">Service Account Email</span>
              <Input
                class="h-8.5 font-mono text-xs"
                placeholder="deployer@my-project.iam.gserviceaccount.com"
                value={gcpServiceAccountEmail()}
                onValueChange={setGcpServiceAccountEmail}
              />
            </label>
          </div>
        </Show>
      </Show>

      {/* Azure */}
      <Show when={provider() === "azure"}>
        <div class="grid gap-3 sm:grid-cols-2">
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">Client ID</span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="00000000-0000-…"
              value={azureClientId()}
              onValueChange={setAzureClientId}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">Tenant ID</span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="00000000-0000-…"
              value={azureTenantId()}
              onValueChange={setAzureTenantId}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">Subscription ID</span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="00000000-0000-…"
              value={azureSubscriptionId()}
              onValueChange={setAzureSubscriptionId}
            />
          </label>
          <Show when={authMode() === "token"}>
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-muted">Client Secret</span>
              <Input
                type="password"
                class="h-8.5 font-mono text-xs"
                placeholder={isEditing() ? t("desktop.deployTargetsTokenLeaveBlank") : "••••••••"}
                value={azureClientSecret()}
                onValueChange={setAzureClientSecret}
              />
            </label>
          </Show>
        </div>
      </Show>

      {/* Kubernetes */}
      <Show when={provider() === "kubernetes"}>
        <div class="grid gap-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink-muted">Kubeconfig YAML</span>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
              onClick={() => fileInputRef?.click()}
            >
              {t("desktop.deployWizardDropFile")} (.yaml)
            </button>
          </div>
          <textarea
            rows={5}
            class="w-full resize-y rounded-[7px] border border-line-subtle bg-input px-3 py-2 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
            placeholder="apiVersion: v1&#10;kind: Config&#10;clusters: ..."
            value={singleToken()}
            onInput={(e) => setSingleToken(e.currentTarget.value)}
          />
        </div>
      </Show>

      {/* Hetzner & Cloudflare */}
      <Show when={provider() === "hetzner" || provider() === "cloudflare"}>
        <label class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">
            {provider() === "hetzner" ? "Hetzner Project API Token" : "Cloudflare API Token"}
          </span>
          <Input
            type="password"
            class="h-8.5 font-mono text-xs"
            placeholder={
              isEditing()
                ? t("desktop.deployTargetsTokenLeaveBlank")
                : t("desktop.deployTargetsTokenPlaceholder")
            }
            value={singleToken()}
            onValueChange={setSingleToken}
          />
        </label>
        <Show when={provider() === "cloudflare"}>
          <p class="m-0 text-[11px] text-ink-muted">
            {t("desktop.deployWizardCloudflareAutoNote")}
          </p>
        </Show>
      </Show>

      <input
        ref={fileInputRef}
        type="file"
        accept=".yaml,.yml,.json,.conf,.kubeconfig,text/plain"
        class="hidden"
        onChange={(e) => void handleFileDrop(e)}
      />
    </div>
  );

  const renderSetupGuideBlock = () => (
    <div class="grid gap-3 rounded-[8px] border border-line-subtle bg-window p-3.5 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <strong class="font-medium text-ink">{setupGuide().title}</strong>
        <Show when={setupGuide().consoleUrl}>
          {(url) => (
            <a
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1 text-xs font-medium text-river-deep no-underline hover:underline"
            >
              <span>{setupGuide().consoleLabel ?? url()}</span>
              <span>↗</span>
            </a>
          )}
        </Show>
      </div>

      <ol class="m-0 grid list-decimal gap-1.5 pl-4 text-xs leading-relaxed text-ink-soft">
        <For each={setupGuide().steps}>{(stepText) => <li>{stepText}</li>}</For>
      </ol>

      <Show when={providerSupportsOidc(provider()) && authMode() === "oidc"}>
        <dl class="m-0 grid gap-1.5 rounded-[7px] border border-line-subtle bg-card px-3 py-2 font-mono text-[11px]">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <dt class="text-ink-faint">{t("desktop.deployTargetsOidcIssuer")}</dt>
            <dd class="m-0 text-ink select-all">
              {props.oidcIssuerUrl || `${window.location.origin}/api/deploy-oidc`}
            </dd>
          </div>
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <dt class="text-ink-faint">{t("desktop.deployTargetsOidcSubject")}</dt>
            <dd class="m-0 text-ink select-all">{expectedOidcSubject()}</dd>
          </div>
        </dl>
      </Show>

      <Show when={setupGuide().snippet}>
        {(code) => (
          <div class="flex max-h-52 flex-col">
            <CodeSnippetBlock
              code={code()}
              filePath={setupGuide().fileName ?? "setup.sh"}
              language={setupGuide().language ?? "bash"}
            />
          </div>
        )}
      </Show>
    </div>
  );

  return (
    <div class="fixed inset-0 z-[var(--layer-modal)] grid place-items-center p-4">
      <button
        type="button"
        aria-label={t("common.cancel")}
        tabindex={-1}
        class="fixed inset-0 border-0 bg-[var(--material-backdrop)] [backdrop-filter:var(--backdrop-backdrop)]"
        onClick={() => {
          if (!saving()) props.onClose();
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={
          isEditing() ? t("desktop.deployTargetsEditTitle") : t("desktop.deployTargetsNewTitle")
        }
        onKeyDown={(e) => {
          if (e.key === "Escape" && !saving()) props.onClose();
        }}
        class="glass-dialog relative z-10 flex max-h-[min(86dvh,48rem)] w-[min(42rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-[12px] border border-line-strong bg-[rgb(var(--surface-rgb))]/98 shadow-float"
      >
        <header class="flex flex-none items-center justify-between gap-4 border-b border-line-subtle px-5 py-3.5">
          <div class="flex items-center gap-2.5">
            <h2 class="m-0 font-sans text-sm font-semibold tracking-[var(--tracking-tight)] text-ink">
              {isEditing()
                ? t("desktop.deployTargetsEditTitle")
                : t("desktop.deployTargetsNewTitle")}
            </h2>
          </div>
          <button
            type="button"
            class="inline-grid size-7 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-ink-muted shadow-none hover:bg-code hover:text-ink [&_svg]:size-3.5"
            aria-label={t("common.cancel")}
            disabled={saving()}
            onClick={() => props.onClose()}
          >
            <Icon name="close" />
          </button>
        </header>

        {/* Stepper (New) or Tabs (Edit) */}
        <Show
          when={!isEditing()}
          fallback={
            <div
              role="tablist"
              class="flex flex-none items-center gap-5 border-b border-line-subtle px-5"
            >
              <For
                each={
                  [
                    { id: "connection", label: t("desktop.deployTargetsTabConnection") },
                    { id: "setup", label: t("desktop.deployTargetsTabSetup") },
                    { id: "advanced", label: t("desktop.deployTargetsTabAdvanced") },
                  ] as const
                }
              >
                {(tab) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={editTab() === tab.id ? "true" : "false"}
                    data-active={editTab() === tab.id ? "true" : "false"}
                    class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
                    onClick={() => setEditTab(tab.id)}
                  >
                    <span>{tab.label}</span>
                    <Show when={editTab() === tab.id}>
                      <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
                    </Show>
                  </button>
                )}
              </For>
            </div>
          }
        >
          <div class="flex flex-none items-center gap-5 border-b border-line-subtle px-5">
            <For
              each={
                [
                  { id: 1 as const, label: t("desktop.deployWizardStepCloud") },
                  { id: 2 as const, label: t("desktop.deployWizardStepConnect") },
                  { id: 3 as const, label: t("desktop.deployWizardStepVerify") },
                ] as const
              }
            >
              {(item) => (
                <button
                  type="button"
                  data-active={step() === item.id ? "true" : "false"}
                  class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
                  onClick={() => {
                    setStep(item.id);
                    if (item.id === 3 && (composeProviderToken() || composeOidcRoleArn())) {
                      void runVerification();
                    }
                  }}
                >
                  <span>{item.label}</span>
                  <Show when={step() === item.id}>
                    <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>

        <div class="min-h-[340px] flex-1 overflow-y-auto px-5 py-4">
          <Show when={error()}>
            {(msg) => (
              <div class="mb-3 rounded-[8px] border border-line-danger bg-danger-surface px-3 py-2 text-xs text-danger">
                {msg()}
              </div>
            )}
          </Show>

          {/* NEW TARGET: 3-Step Self-Hosted-Aware Guided Wizard */}
          <Show when={!isEditing()}>
            <Show when={step() === 1}>
              <div class="grid gap-4">
                <div class="grid gap-2">
                  <span class="font-mono text-[10.5px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                    {t("desktop.deployWizardQuickConnect")}
                  </span>
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <For each={QUICK_PROVIDERS}>
                      {(p) => {
                        const selected = () => provider() === p.value;
                        return (
                          <button
                            type="button"
                            data-selected={selected() ? "true" : "false"}
                            class="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-line-subtle bg-window px-3 py-2.5 text-left shadow-none transition-colors hover:border-line-strong data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent/50"
                            onClick={() => selectProvider(p.value)}
                          >
                            <ProviderIcon provider={p.value} size={20} />
                            <span class="grid min-w-0 gap-0.5">
                              <strong class="truncate text-xs font-semibold text-ink">
                                {p.label}
                              </strong>
                              <span class="truncate font-mono text-[10px] text-ink-faint">
                                {p.tagline}
                              </span>
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </div>

                <div class="grid gap-2">
                  <span class="font-mono text-[10.5px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                    {t("desktop.deployWizardHyperscalers")}
                  </span>
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <For each={HYPERSCALER_PROVIDERS}>
                      {(p) => {
                        const selected = () => provider() === p.value;
                        return (
                          <button
                            type="button"
                            data-selected={selected() ? "true" : "false"}
                            class="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-line-subtle bg-window px-3 py-2.5 text-left shadow-none transition-colors hover:border-line-strong data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent/50"
                            onClick={() => selectProvider(p.value)}
                          >
                            <ProviderIcon provider={p.value} size={20} />
                            <span class="grid min-w-0 gap-0.5">
                              <strong class="truncate text-xs font-semibold text-ink">
                                {p.label}
                              </strong>
                              <span class="truncate font-mono text-[10px] text-ink-faint">
                                {p.tagline}
                              </span>
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </div>

                <div class="grid gap-3 border-t border-line-subtle pt-3 sm:grid-cols-2">
                  <label class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldName")}
                    </span>
                    <Input
                      required
                      class="h-8.5 text-xs"
                      placeholder="Production EU"
                      value={name()}
                      onValueChange={(val) => {
                        setNameTouched(true);
                        setName(val);
                      }}
                    />
                  </label>

                  <div class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldEnv")}
                    </span>
                    <div class="grid grid-cols-3 gap-1">
                      <For each={ENVIRONMENTS}>
                        {(env) => {
                          const selected = () => environment() === env.value;
                          return (
                            <button
                              type="button"
                              aria-pressed={selected() ? "true" : "false"}
                              data-selected={selected() ? "true" : "false"}
                              class="h-8.5 cursor-pointer rounded-[6px] border border-line-subtle bg-window text-xs font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                              onClick={() => selectEnvironment(env.value)}
                            >
                              {env.label}
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </div>

                <Show when={regionPresetsFor(provider()).length > 0}>
                  <div class="grid gap-1.5">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.systemBlueprintRegion")}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                      <For each={regionPresetsFor(provider())}>
                        {(preset) => {
                          const selected = () => region() === preset.value;
                          return (
                            <button
                              type="button"
                              aria-pressed={selected() ? "true" : "false"}
                              data-selected={selected() ? "true" : "false"}
                              class="h-8 cursor-pointer rounded-[6px] border border-line-subtle bg-window px-2.5 font-mono text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                              onClick={() => setRegion(preset.value)}
                            >
                              {preset.label}
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </Show>
              </div>
            </Show>

            <Show when={step() === 2}>
              <div class="grid gap-4">
                <div class="flex items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-window px-3 py-2 text-xs">
                  <div class="flex items-center gap-2">
                    <ProviderIcon provider={provider()} size={16} />
                    <strong class="font-medium text-ink">{name() || providerLabel()}</strong>
                    <span class="font-mono text-[11px] text-ink-faint">
                      · {environment()}
                      {region() ? ` · ${region()}` : ""}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
                    onClick={() => setSetupOpen((v) => !v)}
                  >
                    {setupOpen()
                      ? t("desktop.deployWizardSetupHide")
                      : t("desktop.deployWizardSetupToggle")}
                  </button>
                </div>

                {renderCredentialFields()}

                <Show when={setupOpen()}>{renderSetupGuideBlock()}</Show>
              </div>
            </Show>

            <Show when={step() === 3}>
              <div class="grid gap-4">
                <div class="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-window px-3.5 py-2.5 text-xs">
                  <div class="flex items-center gap-2.5">
                    <ProviderIcon provider={provider()} size={18} />
                    <div class="grid">
                      <strong class="font-semibold text-ink">{name()}</strong>
                      <span class="font-mono text-[11px] text-ink-muted">
                        {providerLabel()} · {environment()}
                        {region() ? ` · ${region()}` : ""} ·{" "}
                        {providerSupportsOidc(provider()) && authMode() === "oidc"
                          ? "OIDC"
                          : "OpenBao"}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="inline-flex h-7 cursor-pointer items-center rounded-[6px] border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink shadow-none hover:border-line-strong disabled:opacity-50"
                    disabled={verifying()}
                    onClick={() => void runVerification()}
                  >
                    {verifying()
                      ? t("desktop.deployTargetsTesting")
                      : t("desktop.deployWizardVerifyNow")}
                  </button>
                </div>

                <div class="grid gap-2 rounded-[8px] border border-line-subtle bg-card p-3.5 text-xs">
                  <div class="flex items-start gap-2.5">
                    <span
                      class={`mt-1 size-2 flex-none rounded-full ${
                        verifyResult()
                          ? verifyResult()?.ok
                            ? "bg-[var(--color-success)]"
                            : "bg-[var(--color-danger)]"
                          : !hasEnteredCredentials()
                            ? "bg-[var(--color-warning)]"
                            : "bg-ink-faint"
                      }`}
                    />
                    <div class="grid gap-0.5">
                      <strong
                        class={
                          verifyResult() && !verifyResult()?.ok
                            ? "text-danger"
                            : !hasEnteredCredentials()
                              ? "text-warning"
                              : "text-ink"
                        }
                      >
                        {verifying()
                          ? t("desktop.deployTargetsTesting")
                          : (verifyResult()?.summary ??
                            (hasEnteredCredentials()
                              ? t("desktop.deployWizardReadyToVerify")
                              : t("desktop.deployWizardNoCredsWarning")))}
                      </strong>
                      <For each={verifyResult()?.details ?? []}>
                        {(detail) => (
                          <span class="font-mono text-[10.5px] text-ink-muted">{detail}</span>
                        )}
                      </For>
                    </div>
                  </div>

                  <div class="flex items-center gap-2.5 border-t border-line-subtle pt-2 text-ink-soft">
                    <span class="size-2 flex-none rounded-full bg-[var(--color-success)]" />
                    <span>{t("desktop.deployWizardReadyState")}</span>
                  </div>

                  <div class="flex items-center gap-2.5 text-ink-soft">
                    <span class="size-2 flex-none rounded-full bg-[var(--color-success)]" />
                    <span>{t("desktop.deployWizardReadyOtel")}</span>
                  </div>
                </div>
              </div>
            </Show>
          </Show>

          {/* EDIT EXISTING TARGET: Clean Connection / Setup / Advanced tabs */}
          <Show when={isEditing()}>
            <form
              id="deploy-target-edit-form"
              class="grid gap-4"
              onSubmit={(e) => void submitSave(e)}
            >
              <div class={editTab() === "connection" ? "grid gap-4" : "hidden"}>
                <div class="grid gap-3 sm:grid-cols-2">
                  <label class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldName")}
                    </span>
                    <Input required class="h-8.5 text-xs" value={name()} onValueChange={setName} />
                  </label>
                  <div class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldEnv")}
                    </span>
                    <div class="grid grid-cols-3 gap-1">
                      <For each={ENVIRONMENTS}>
                        {(env) => {
                          const selected = () => environment() === env.value;
                          return (
                            <button
                              type="button"
                              aria-pressed={selected() ? "true" : "false"}
                              data-selected={selected() ? "true" : "false"}
                              class="h-8.5 cursor-pointer rounded-[6px] border border-line-subtle bg-window text-xs font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                              onClick={() => setEnvironment(env.value)}
                            >
                              {env.label}
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </div>

                {renderCredentialFields()}

                <Show when={regionPresetsFor(provider()).length > 0}>
                  <div class="grid gap-1.5 border-t border-line-subtle pt-3">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.systemBlueprintRegion")}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                      <For each={regionPresetsFor(provider())}>
                        {(preset) => {
                          const selected = () => region() === preset.value;
                          return (
                            <button
                              type="button"
                              aria-pressed={selected() ? "true" : "false"}
                              data-selected={selected() ? "true" : "false"}
                              class="h-8 cursor-pointer rounded-[6px] border border-line-subtle bg-window px-2.5 font-mono text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                              onClick={() => setRegion(preset.value)}
                            >
                              {preset.label}
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </Show>
              </div>

              <Show when={editTab() === "setup"}>
                <div class="grid gap-3">
                  <div class="flex items-center gap-2 text-xs font-medium text-ink">
                    <ProviderIcon provider={provider()} size={16} />
                    <span>{setupGuide().title}</span>
                  </div>
                  {renderSetupGuideBlock()}
                </div>
              </Show>

              <div class={editTab() === "advanced" ? "grid gap-4" : "hidden"}>
                <div class="grid gap-2">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsRuntimeSecrets")}
                    </span>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
                      onClick={() => setSecretRows((prev) => [...prev, { name: "", value: "" }])}
                    >
                      + {t("desktop.deployTargetsAddSecret")}
                    </button>
                  </div>

                  <Show when={visibleSavedSecrets().length > 0}>
                    <div class="grid gap-1.5">
                      <span class="text-[11px] text-ink-faint">
                        {t("desktop.deployTargetsSavedSecrets")}
                      </span>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={visibleSavedSecrets()}>
                          {(key) => (
                            <span class="inline-flex items-center gap-1 rounded-[5px] border border-line-subtle bg-window px-2 py-0.5 font-mono text-[10.5px] text-ink">
                              <span>{key}</span>
                              <button
                                type="button"
                                class="cursor-pointer border-0 bg-transparent p-0 text-ink-faint shadow-none hover:text-danger"
                                aria-label={`Remove saved secret ${key}`}
                                onClick={() => setRemovedSecretKeys((prev) => [...prev, key])}
                              >
                                ×
                              </button>
                            </span>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>

                  <For each={secretRows()}>
                    {(row, idx) => (
                      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
                        <Input
                          class="h-8 font-mono text-xs"
                          placeholder="DATABASE_URL"
                          value={row.name}
                          onValueChange={(val) =>
                            setSecretRows((prev) =>
                              prev.map((item, i) => (i === idx() ? { ...item, name: val } : item)),
                            )
                          }
                        />
                        <Input
                          type="password"
                          class="h-8 font-mono text-xs"
                          placeholder="secret value"
                          value={row.value}
                          onValueChange={(val) =>
                            setSecretRows((prev) =>
                              prev.map((item, i) => (i === idx() ? { ...item, value: val } : item)),
                            )
                          }
                        />
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent px-1.5 text-ink-faint hover:text-danger"
                          aria-label="Remove secret"
                          onClick={() =>
                            setSecretRows((prev) => prev.filter((_, i) => i !== idx()))
                          }
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </For>
                </div>

                <div class="grid gap-2">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsStackConfig")}
                    </span>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
                      onClick={() =>
                        setStackConfigRows((prev) => [...prev, { key: "", value: "" }])
                      }
                    >
                      + {t("desktop.deployTargetsAddConfig")}
                    </button>
                  </div>
                  <For each={stackConfigRows()}>
                    {(row, idx) => (
                      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
                        <Input
                          class="h-8 font-mono text-xs"
                          placeholder="accountId / publicUrl"
                          value={row.key}
                          onValueChange={(val) =>
                            setStackConfigRows((prev) =>
                              prev.map((item, i) => (i === idx() ? { ...item, key: val } : item)),
                            )
                          }
                        />
                        <Input
                          class="h-8 font-mono text-xs"
                          placeholder="value"
                          value={row.value}
                          onValueChange={(val) =>
                            setStackConfigRows((prev) =>
                              prev.map((item, i) => (i === idx() ? { ...item, value: val } : item)),
                            )
                          }
                        />
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent px-1.5 text-ink-faint hover:text-danger"
                          aria-label="Remove config"
                          onClick={() =>
                            setStackConfigRows((prev) => prev.filter((_, i) => i !== idx()))
                          }
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </For>
                </div>

                <div class="grid gap-3 sm:grid-cols-2">
                  <label class="grid gap-1">
                    <span class="text-xs text-ink-muted">
                      {t("desktop.deployTargetsFieldWorkingDir")}
                    </span>
                    <Input
                      class="h-8 font-mono text-xs"
                      value={workingDir()}
                      onValueChange={setWorkingDir}
                    />
                  </label>
                  <label class="grid gap-1">
                    <span class="text-xs text-ink-muted">
                      {t("desktop.deployTargetsFieldStack")}
                    </span>
                    <Input
                      class="h-8 font-mono text-xs"
                      placeholder="prod-eu-production"
                      value={stackName()}
                      onValueChange={setStackName}
                    />
                  </label>
                </div>

                <label class="grid gap-1">
                  <span class="text-xs text-ink-muted">
                    {t("desktop.deployTargetsFieldStateBackend")}
                  </span>
                  <Input
                    class="h-8 font-mono text-xs"
                    placeholder="Empty = Kabiro Garage encrypted state"
                    value={stateBackendUrl()}
                    onValueChange={setStateBackendUrl}
                  />
                </label>

                <label class="grid gap-1">
                  <span class="text-xs text-ink-muted">
                    {t("desktop.deployTargetsFieldExternalRefs")}
                  </span>
                  <Input
                    class="h-8 font-mono text-xs"
                    placeholder="aws-secretsmanager://prod/app, vault://kv/prod"
                    value={externalSecretRefs()}
                    onValueChange={setExternalSecretRefs}
                  />
                </label>
              </div>
            </form>
          </Show>
        </div>

        <footer class="flex flex-none items-center justify-between gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-5 py-3">
          <div>
            <Show when={!isEditing() && step() > 1}>
              <Button
                type="button"
                class="quiet-button h-8 px-3 text-xs"
                disabled={saving()}
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
              >
                ← {t("desktop.deployWizardBack")}
              </Button>
            </Show>
          </div>
          <div class="flex items-center gap-2">
            <Button
              type="button"
              class="quiet-button h-8 px-3 text-xs"
              disabled={saving()}
              onClick={() => props.onClose()}
            >
              {t("common.cancel")}
            </Button>

            <Show
              when={!isEditing() && step() < 3}
              fallback={
                <Button
                  type="button"
                  class="primary-button h-8 px-3.5 text-xs"
                  disabled={saving() || !name().trim()}
                  onClick={() => void submitSave()}
                >
                  {saving() ? t("common.saving") : t("desktop.deployTargetsSave")}
                </Button>
              }
            >
              <Button
                type="button"
                class="primary-button h-8 px-3.5 text-xs"
                disabled={!name().trim()}
                onClick={() => {
                  const next = step() === 1 ? 2 : 3;
                  setStep(next);
                  if (next === 3 && (composeProviderToken() || composeOidcRoleArn())) {
                    void runVerification();
                  }
                }}
              >
                {t("desktop.deployWizardNext")} →
              </Button>
            </Show>
          </div>
        </footer>
      </div>
    </div>
  );
}
