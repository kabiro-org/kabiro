import { For, Show } from "solid-js";
import type {
  DeployTargetAuthMode,
  DeployTargetEnvironment,
  DeployTargetProvider,
  ProviderSetupGuide,
} from "#domain/project/deploy-targets";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ProviderIcon } from "./provider-icon";
import { TargetCredentialFields, TargetSetupGuideBlock } from "./target-wizard-credentials";
import {
  type CredentialFieldsState,
  ENVIRONMENTS,
  regionPresetsFor,
} from "./target-wizard-providers";

export function TargetDialogHeaderTabs(props: {
  isEditing: boolean;
  step: 1 | 2 | 3;
  editTab: "connection" | "setup" | "advanced";
  onSelectEditTab: (tab: "connection" | "setup" | "advanced") => void;
  onSelectStep: (step: 1 | 2 | 3) => void;
}) {
  return (
    <Show
      when={!props.isEditing}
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
                aria-selected={props.editTab === tab.id ? "true" : "false"}
                data-active={props.editTab === tab.id ? "true" : "false"}
                class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
                onClick={() => props.onSelectEditTab(tab.id)}
              >
                <span>{tab.label}</span>
                <Show when={props.editTab === tab.id}>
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
              data-active={props.step === item.id ? "true" : "false"}
              class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
              onClick={() => props.onSelectStep(item.id)}
            >
              <span>{item.label}</span>
              <Show when={props.step === item.id}>
                <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
              </Show>
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}

export function TargetConnectStep(props: {
  provider: DeployTargetProvider;
  providerLabel: string;
  name: string;
  environment: DeployTargetEnvironment;
  region: string;
  authMode: DeployTargetAuthMode;
  oidcPublicHttpsReady: boolean;
  creds: CredentialFieldsState;
  setupOpen: boolean;
  setupGuide: ProviderSetupGuide;
  oidcIssuerUrl: string;
  expectedOidcSubject: string;
  onToggleSetup: () => void;
  onAuthModeChange: (mode: DeployTargetAuthMode) => void;
  onCredChange: <K extends keyof CredentialFieldsState>(key: K, value: string) => void;
}) {
  return (
    <div class="grid gap-4">
      <div class="flex items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-window px-3 py-2 text-xs">
        <div class="flex items-center gap-2">
          <ProviderIcon provider={props.provider} size={16} />
          <strong class="font-medium text-ink">{props.name || props.providerLabel}</strong>
          <span class="font-mono text-[11px] text-ink-faint">
            · {props.environment}
            {props.region ? ` · ${props.region}` : ""}
          </span>
        </div>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
          onClick={() => props.onToggleSetup()}
        >
          {props.setupOpen
            ? t("desktop.deployWizardSetupHide")
            : t("desktop.deployWizardSetupToggle")}
        </button>
      </div>
      <TargetCredentialFields
        provider={props.provider}
        authMode={props.authMode}
        isEditing={false}
        oidcPublicHttpsReady={props.oidcPublicHttpsReady}
        creds={props.creds}
        onAuthModeChange={props.onAuthModeChange}
        onCredChange={props.onCredChange}
      />
      <Show when={props.setupOpen}>
        <TargetSetupGuideBlock
          provider={props.provider}
          authMode={props.authMode}
          setupGuide={props.setupGuide}
          oidcIssuerUrl={props.oidcIssuerUrl}
          expectedOidcSubject={props.expectedOidcSubject}
        />
      </Show>
    </div>
  );
}

export function TargetDialogEditConnectionTab(props: {
  visible: boolean;
  name: string;
  onNameChange: (val: string) => void;
  environment: DeployTargetEnvironment;
  onEnvironmentChange: (env: DeployTargetEnvironment) => void;
  provider: DeployTargetProvider;
  authMode: DeployTargetAuthMode;
  oidcPublicHttpsReady: boolean;
  creds: CredentialFieldsState;
  onAuthModeChange: (mode: DeployTargetAuthMode) => void;
  onCredChange: <K extends keyof CredentialFieldsState>(key: K, value: string) => void;
  region: string;
  onRegionChange: (val: string) => void;
}) {
  return (
    <div class={props.visible ? "grid gap-4" : "hidden"}>
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">
            {t("desktop.deployTargetsFieldName")}
          </span>
          <Input
            required
            class="h-8.5 text-xs"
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
                    onClick={() => props.onEnvironmentChange(env.value)}
                  >
                    {env.label}
                  </button>
                );
              }}
            </For>
          </div>
        </div>
      </div>

      <TargetCredentialFields
        provider={props.provider}
        authMode={props.authMode}
        isEditing={true}
        oidcPublicHttpsReady={props.oidcPublicHttpsReady}
        creds={props.creds}
        onAuthModeChange={props.onAuthModeChange}
        onCredChange={props.onCredChange}
      />

      <Show when={regionPresetsFor(props.provider).length > 0}>
        <div class="grid gap-1.5 border-t border-line-subtle pt-3">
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
                    onClick={() => props.onRegionChange(preset.value)}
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

export function TargetDialogFooter(props: {
  isEditing: boolean;
  step: 1 | 2 | 3;
  saving: boolean;
  canProceed: boolean;
  onBack: () => void;
  onCancel: () => void;
  onNext: () => void;
  onSave: () => void;
}) {
  return (
    <footer class="flex flex-none items-center justify-between gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-5 py-3">
      <div>
        <Show when={!props.isEditing && props.step > 1}>
          <Button
            type="button"
            class="quiet-button h-8 px-3 text-xs"
            disabled={props.saving}
            onClick={() => props.onBack()}
          >
            ← {t("desktop.deployWizardBack")}
          </Button>
        </Show>
      </div>
      <div class="flex items-center gap-2">
        <Button
          type="button"
          class="quiet-button h-8 px-3 text-xs"
          disabled={props.saving}
          onClick={() => props.onCancel()}
        >
          {t("common.cancel")}
        </Button>
        <Show
          when={!props.isEditing && props.step < 3}
          fallback={
            <Button
              type="button"
              class="primary-button h-8 px-3.5 text-xs"
              disabled={props.saving || !props.canProceed}
              onClick={() => props.onSave()}
            >
              {props.saving ? t("common.saving") : t("desktop.deployTargetsSave")}
            </Button>
          }
        >
          <Button
            type="button"
            class="primary-button h-8 px-3.5 text-xs"
            disabled={!props.canProceed}
            onClick={() => props.onNext()}
          >
            {t("desktop.deployWizardNext")} →
          </Button>
        </Show>
      </div>
    </footer>
  );
}
