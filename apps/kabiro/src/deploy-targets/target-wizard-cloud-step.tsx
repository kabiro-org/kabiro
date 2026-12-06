import { For, Show } from "solid-js";
import {
  type DeployTargetAuthMode,
  type DeployTargetConnectionTestResult,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";
import { t } from "../i18n/client";
import { Input } from "../ui/input";
import { ProviderIcon } from "./provider-icon";
import { ENVIRONMENTS, regionPresetsFor } from "./target-wizard-providers";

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

export type TargetCloudStepProps = {
  provider: DeployTargetProvider;
  environment: DeployTargetEnvironment;
  name: string;
  region: string;
  onSelectProvider: (provider: DeployTargetProvider) => void;
  onSelectEnvironment: (env: DeployTargetEnvironment) => void;
  onNameChange: (name: string) => void;
  onSelectRegion: (region: string) => void;
};

export function TargetCloudStep(props: TargetCloudStepProps) {
  return (
    <div class="grid gap-4">
      <div class="grid gap-2">
        <span class="font-mono text-[10.5px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
          {t("desktop.deployWizardQuickConnect")}
        </span>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <For each={QUICK_PROVIDERS}>
            {(p) => {
              const selected = () => props.provider === p.value;
              return (
                <button
                  type="button"
                  data-selected={selected() ? "true" : "false"}
                  class="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-line-subtle bg-window px-3 py-2.5 text-left shadow-none transition-colors hover:border-line-strong data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent/50"
                  onClick={() => props.onSelectProvider(p.value)}
                >
                  <ProviderIcon provider={p.value} size={20} />
                  <span class="grid min-w-0 gap-0.5">
                    <strong class="truncate text-xs font-semibold text-ink">{p.label}</strong>
                    <span class="truncate font-mono text-[10px] text-ink-faint">{p.tagline}</span>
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
              const selected = () => props.provider === p.value;
              return (
                <button
                  type="button"
                  data-selected={selected() ? "true" : "false"}
                  class="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-line-subtle bg-window px-3 py-2.5 text-left shadow-none transition-colors hover:border-line-strong data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent/50"
                  onClick={() => props.onSelectProvider(p.value)}
                >
                  <ProviderIcon provider={p.value} size={20} />
                  <span class="grid min-w-0 gap-0.5">
                    <strong class="truncate text-xs font-semibold text-ink">{p.label}</strong>
                    <span class="truncate font-mono text-[10px] text-ink-faint">{p.tagline}</span>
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
            value={props.name}
            onValueChange={props.onNameChange}
          />
        </label>

        <div class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">
            {t("desktop.deployTargetsFieldEnv")}
          </span>
          <div class="grid grid-cols-3 gap-1">
            <For each={ENVIRONMENTS}>
              {(env) => {
                const selected = () => props.environment === env.value;
                return (
                  <button
                    type="button"
                    aria-pressed={selected() ? "true" : "false"}
                    data-selected={selected() ? "true" : "false"}
                    class="h-8.5 cursor-pointer rounded-[6px] border border-line-subtle bg-window text-xs font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                    onClick={() => props.onSelectEnvironment(env.value)}
                  >
                    {env.label}
                  </button>
                );
              }}
            </For>
          </div>
        </div>
      </div>

      <Show when={regionPresetsFor(props.provider).length > 0}>
        <div class="grid gap-1.5">
          <span class="text-xs font-medium text-ink-muted">
            {t("desktop.systemBlueprintRegion")}
          </span>
          <div class="flex flex-wrap gap-1.5">
            <For each={regionPresetsFor(props.provider)}>
              {(preset) => {
                const selected = () => props.region === preset.value;
                return (
                  <button
                    type="button"
                    aria-pressed={selected() ? "true" : "false"}
                    data-selected={selected() ? "true" : "false"}
                    class="h-8 cursor-pointer rounded-[6px] border border-line-subtle bg-window px-2.5 font-mono text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                    onClick={() => props.onSelectRegion(preset.value)}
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
  );
}

export type TargetVerifyStepProps = {
  provider: DeployTargetProvider;
  providerLabel: string;
  environment: DeployTargetEnvironment;
  name: string;
  region: string;
  authMode: DeployTargetAuthMode;
  hasEnteredCredentials: boolean;
  verifying: boolean;
  verifyResult: DeployTargetConnectionTestResult | null;
  onRunVerification: () => void;
};

export function TargetVerifyStep(props: TargetVerifyStepProps) {
  return (
    <div class="grid gap-4">
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-window px-3.5 py-2.5 text-xs">
        <div class="flex items-center gap-2.5">
          <ProviderIcon provider={props.provider} size={18} />
          <div class="grid">
            <strong class="font-semibold text-ink">{props.name}</strong>
            <span class="font-mono text-[11px] text-ink-muted">
              {props.providerLabel} · {props.environment}
              {props.region ? ` · ${props.region}` : ""} ·{" "}
              {providerSupportsOidc(props.provider) && props.authMode === "oidc"
                ? "OIDC"
                : "OpenBao"}
            </span>
          </div>
        </div>
        <button
          type="button"
          class="inline-flex h-7 cursor-pointer items-center rounded-[6px] border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink shadow-none hover:border-line-strong disabled:opacity-50"
          disabled={props.verifying}
          onClick={() => props.onRunVerification()}
        >
          {props.verifying ? t("desktop.deployTargetsTesting") : t("desktop.deployWizardVerifyNow")}
        </button>
      </div>

      <div class="grid gap-2 rounded-[8px] border border-line-subtle bg-card p-3.5 text-xs">
        <div class="flex items-start gap-2.5">
          <span
            class={`mt-1 size-2 flex-none rounded-full ${
              props.verifyResult
                ? props.verifyResult.ok
                  ? "bg-[var(--color-success)]"
                  : "bg-[var(--color-danger)]"
                : !props.hasEnteredCredentials
                  ? "bg-[var(--color-warning)]"
                  : "bg-ink-faint"
            }`}
          />
          <div class="grid gap-0.5">
            <strong
              class={
                props.verifyResult && !props.verifyResult.ok
                  ? "text-danger"
                  : !props.hasEnteredCredentials
                    ? "text-warning"
                    : "text-ink"
              }
            >
              {props.verifying
                ? t("desktop.deployTargetsTesting")
                : (props.verifyResult?.summary ??
                  (props.hasEnteredCredentials
                    ? t("desktop.deployWizardReadyToVerify")
                    : t("desktop.deployWizardNoCredsWarning")))}
            </strong>
            <For each={props.verifyResult?.details ?? []}>
              {(detail) => <span class="font-mono text-[10.5px] text-ink-muted">{detail}</span>}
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
  );
}
