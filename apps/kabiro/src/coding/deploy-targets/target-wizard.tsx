import { For, Show } from "solid-js";
import {
  type DeployTargetAuthMode,
  type DeployTargetConnectionTestResult,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  type DeployTargetView,
  type ProviderSetupGuide,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";
import { Input } from "../../app/ui/input";
import { ProviderIcon } from "./provider-icon";
import {
  TargetAdvancedTab,
  TargetCredentialFields,
  TargetSetupGuideBlock,
} from "./target-wizard-credentials";
import {
  type CredentialFieldsState,
  createTargetWizardState,
  ENVIRONMENTS,
  HYPERSCALER_PROVIDERS,
  type ProviderOption,
  QUICK_PROVIDERS,
  regionPresetsFor,
} from "./target-wizard-state";

function ProviderGroupGrid(props: {
  title: string;
  providers: ReadonlyArray<ProviderOption>;
  selected: DeployTargetProvider;
  onSelect: (provider: DeployTargetProvider) => void;
}) {
  return (
    <div class="grid gap-2">
      <span class="font-mono text-[10.5px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
        {props.title}
      </span>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <For each={props.providers}>
          {(p) => {
            const selected = () => props.selected === p.value;
            return (
              <button
                type="button"
                data-selected={selected() ? "true" : "false"}
                class="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-line-subtle bg-window px-3 py-2.5 text-left shadow-none transition-colors hover:border-line-strong data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent/50"
                onClick={() => props.onSelect(p.value)}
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
  );
}

function TargetIdentityFields(props: {
  name: string;
  placeholder?: string | undefined;
  environment: DeployTargetEnvironment;
  borderTop?: boolean | undefined;
  onNameChange: (name: string) => void;
  onSelectEnvironment: (env: DeployTargetEnvironment) => void;
}) {
  return (
    <div
      class={`grid gap-3 sm:grid-cols-2${props.borderTop ? " border-t border-line-subtle pt-3" : ""}`}
    >
      <label class="grid gap-1">
        <span class="text-xs font-medium text-ink-muted">
          {t("desktop.deployTargetsFieldName")}
        </span>
        <Input
          required
          class="h-8.5 text-xs"
          placeholder={props.placeholder}
          value={props.name}
          onValueChange={props.onNameChange}
        />
      </label>

      <div class="grid gap-1">
        <span class="text-xs font-medium text-ink-muted">{t("desktop.deployTargetsFieldEnv")}</span>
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
  );
}

function TargetRegionPicker(props: {
  provider: DeployTargetProvider;
  region: string;
  borderTop?: boolean | undefined;
  onSelectRegion: (region: string) => void;
}) {
  return (
    <Show when={regionPresetsFor(props.provider).length > 0}>
      <div class={`grid gap-1.5${props.borderTop ? " border-t border-line-subtle pt-3" : ""}`}>
        <span class="text-xs font-medium text-ink-muted">{t("desktop.systemBlueprintRegion")}</span>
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
  );
}

const TAB_BUTTON_CLASS =
  "relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink";

function DialogTabBar<T extends string | number>(props: {
  items: ReadonlyArray<{ id: T; label: string }>;
  activeId: T;
  roleTablist?: boolean | undefined;
  onSelect: (id: T) => void;
}) {
  const indicator = (active: boolean) => (
    <Show when={active}>
      <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
    </Show>
  );
  return (
    <div
      role={props.roleTablist ? "tablist" : undefined}
      class="flex flex-none items-center gap-5 border-b border-line-subtle px-5"
    >
      <For each={props.items}>
        {(item) => {
          const active = () => props.activeId === item.id;
          return (
            <Show
              when={props.roleTablist}
              fallback={
                <button
                  type="button"
                  data-active={active() ? "true" : "false"}
                  class={TAB_BUTTON_CLASS}
                  onClick={() => props.onSelect(item.id)}
                >
                  <span>{item.label}</span>
                  {indicator(active())}
                </button>
              }
            >
              <button
                type="button"
                role="tab"
                aria-selected={active() ? "true" : "false"}
                data-active={active() ? "true" : "false"}
                class={TAB_BUTTON_CLASS}
                onClick={() => props.onSelect(item.id)}
              >
                <span>{item.label}</span>
                {indicator(active())}
              </button>
            </Show>
          );
        }}
      </For>
    </div>
  );
}

function TargetConnectStep(props: {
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

function TargetVerifyStep(props: {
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
}) {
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

export type DeployTargetDialogProps = {
  projectID: string;
  projectSlug?: string | undefined;
  editingTarget?: DeployTargetView | undefined;
  oidcIssuerUrl: string | null;
  oidcPublicHttpsReady: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
};

export function DeployTargetDialog(props: DeployTargetDialogProps) {
  const s = createTargetWizardState(props);

  return (
    <div class="fixed inset-0 z-[var(--layer-modal)] grid place-items-center p-4">
      <button
        type="button"
        aria-label={t("common.cancel")}
        tabindex={-1}
        class="fixed inset-0 border-0 bg-[var(--material-backdrop)] [backdrop-filter:var(--backdrop-backdrop)]"
        onClick={() => !s.saving() && props.onClose()}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={
          s.isEditing() ? t("desktop.deployTargetsEditTitle") : t("desktop.deployTargetsNewTitle")
        }
        onKeyDown={(e) => e.key === "Escape" && !s.saving() && props.onClose()}
        class="glass-dialog relative z-10 flex max-h-[min(86dvh,48rem)] w-[min(42rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-[12px] border border-line-strong bg-[rgb(var(--surface-rgb))]/98 shadow-float"
      >
        <header class="flex flex-none items-center justify-between gap-4 border-b border-line-subtle px-5 py-3.5">
          <h2 class="m-0 font-sans text-sm font-semibold tracking-[var(--tracking-tight)] text-ink">
            {s.isEditing()
              ? t("desktop.deployTargetsEditTitle")
              : t("desktop.deployTargetsNewTitle")}
          </h2>
          <button
            type="button"
            class="inline-grid size-7 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-ink-muted shadow-none hover:bg-code hover:text-ink [&_svg]:size-3.5"
            aria-label={t("common.cancel")}
            disabled={s.saving()}
            onClick={() => props.onClose()}
          >
            <Icon name="close" />
          </button>
        </header>

        <Show
          when={!s.isEditing()}
          fallback={
            <DialogTabBar
              roleTablist
              activeId={s.editTab()}
              onSelect={s.setEditTab}
              items={[
                { id: "connection", label: t("desktop.deployTargetsTabConnection") },
                { id: "setup", label: t("desktop.deployTargetsTabSetup") },
                { id: "advanced", label: t("desktop.deployTargetsTabAdvanced") },
              ]}
            />
          }
        >
          <DialogTabBar
            activeId={s.step()}
            onSelect={s.goToStep}
            items={[
              { id: 1 as const, label: t("desktop.deployWizardStepCloud") },
              { id: 2 as const, label: t("desktop.deployWizardStepConnect") },
              { id: 3 as const, label: t("desktop.deployWizardStepVerify") },
            ]}
          />
        </Show>

        <div class="min-h-[340px] flex-1 overflow-y-auto px-5 py-4">
          <Show when={s.error()}>
            {(msg) => (
              <div class="mb-3 rounded-[8px] border border-line-danger bg-danger-surface px-3 py-2 text-xs text-danger">
                {msg()}
              </div>
            )}
          </Show>

          <Show when={!s.isEditing()}>
            <Show when={s.step() === 1}>
              <div class="grid gap-4">
                <ProviderGroupGrid
                  title={t("desktop.deployWizardQuickConnect")}
                  providers={QUICK_PROVIDERS}
                  selected={s.provider()}
                  onSelect={s.selectProvider}
                />
                <ProviderGroupGrid
                  title={t("desktop.deployWizardHyperscalers")}
                  providers={HYPERSCALER_PROVIDERS}
                  selected={s.provider()}
                  onSelect={s.selectProvider}
                />
                <TargetIdentityFields
                  name={s.name()}
                  placeholder="Production EU"
                  environment={s.environment()}
                  borderTop
                  onNameChange={(val) => {
                    s.setNameTouched(true);
                    s.setName(val);
                  }}
                  onSelectEnvironment={s.selectEnvironment}
                />
                <TargetRegionPicker
                  provider={s.provider()}
                  region={s.region()}
                  onSelectRegion={s.setRegion}
                />
              </div>
            </Show>
            <Show when={s.step() === 2}>
              <TargetConnectStep
                provider={s.provider()}
                providerLabel={s.providerLabel()}
                name={s.name()}
                environment={s.environment()}
                region={s.region()}
                authMode={s.authMode()}
                oidcPublicHttpsReady={props.oidcPublicHttpsReady}
                creds={s.creds()}
                setupOpen={s.setupOpen()}
                setupGuide={s.setupGuide()}
                oidcIssuerUrl={s.resolvedOidcIssuerUrl()}
                expectedOidcSubject={s.expectedOidcSubject()}
                onToggleSetup={() => s.setSetupOpen((v) => !v)}
                onAuthModeChange={s.setAuthMode}
                onCredChange={s.updateCred}
              />
            </Show>
            <Show when={s.step() === 3}>
              <TargetVerifyStep
                provider={s.provider()}
                providerLabel={s.providerLabel()}
                environment={s.environment()}
                name={s.name()}
                region={s.region()}
                authMode={s.authMode()}
                hasEnteredCredentials={s.hasEnteredCredentials()}
                verifying={s.verifying()}
                verifyResult={s.verifyResult()}
                onRunVerification={() => void s.runVerification()}
              />
            </Show>
          </Show>

          <Show when={s.isEditing()}>
            <form
              id="deploy-target-edit-form"
              class="grid gap-4"
              onSubmit={(e) => void s.submitSave(e)}
            >
              <div class={s.editTab() === "connection" ? "grid gap-4" : "hidden"}>
                <TargetIdentityFields
                  name={s.name()}
                  environment={s.environment()}
                  onNameChange={s.setName}
                  onSelectEnvironment={s.setEnvironment}
                />
                <TargetCredentialFields
                  provider={s.provider()}
                  authMode={s.authMode()}
                  isEditing={true}
                  oidcPublicHttpsReady={props.oidcPublicHttpsReady}
                  creds={s.creds()}
                  onAuthModeChange={s.setAuthMode}
                  onCredChange={s.updateCred}
                />
                <TargetRegionPicker
                  provider={s.provider()}
                  region={s.region()}
                  borderTop
                  onSelectRegion={s.setRegion}
                />
              </div>
              <Show when={s.editTab() === "setup"}>
                <div class="grid gap-3">
                  <div class="flex items-center gap-2 text-xs font-medium text-ink">
                    <ProviderIcon provider={s.provider()} size={16} />
                    <span>{s.setupGuide().title}</span>
                  </div>
                  <TargetSetupGuideBlock
                    provider={s.provider()}
                    authMode={s.authMode()}
                    setupGuide={s.setupGuide()}
                    oidcIssuerUrl={s.resolvedOidcIssuerUrl()}
                    expectedOidcSubject={s.expectedOidcSubject()}
                  />
                </div>
              </Show>
              <TargetAdvancedTab
                visible={s.editTab() === "advanced"}
                visibleSavedSecrets={s.advanced.visibleSavedSecrets()}
                onRemoveSavedSecret={(key) =>
                  s.advanced.setRemovedSecretKeys((prev) => [...prev, key])
                }
                secretRows={s.advanced.secretRows()}
                onAddSecretRow={() =>
                  s.advanced.setSecretRows((prev) => [...prev, { name: "", value: "" }])
                }
                onUpdateSecretRow={(idx, field, val) =>
                  s.advanced.setSecretRows((prev) =>
                    prev.map((item, i) => (i === idx ? { ...item, [field]: val } : item)),
                  )
                }
                onRemoveSecretRow={(idx) =>
                  s.advanced.setSecretRows((prev) => prev.filter((_, i) => i !== idx))
                }
                stackConfigRows={s.advanced.stackConfigRows()}
                onAddStackConfigRow={() =>
                  s.advanced.setStackConfigRows((prev) => [...prev, { key: "", value: "" }])
                }
                onUpdateStackConfigRow={(idx, field, val) =>
                  s.advanced.setStackConfigRows((prev) =>
                    prev.map((item, i) => (i === idx ? { ...item, [field]: val } : item)),
                  )
                }
                onRemoveStackConfigRow={(idx) =>
                  s.advanced.setStackConfigRows((prev) => prev.filter((_, i) => i !== idx))
                }
                workingDir={s.advanced.workingDir()}
                onWorkingDirChange={s.advanced.setWorkingDir}
                stackName={s.advanced.stackName()}
                onStackNameChange={s.advanced.setStackName}
                stateBackendUrl={s.advanced.stateBackendUrl()}
                onStateBackendUrlChange={s.advanced.setStateBackendUrl}
                externalSecretRefs={s.advanced.externalSecretRefs()}
                onExternalSecretRefsChange={s.advanced.setExternalSecretRefs}
              />
            </form>
          </Show>
        </div>

        <footer class="flex flex-none items-center justify-between gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-5 py-3">
          <div>
            <Show when={!s.isEditing() && s.step() > 1}>
              <Button
                type="button"
                class="quiet-button h-8 px-3 text-xs"
                disabled={s.saving()}
                onClick={() => s.setStep((cur) => (cur === 3 ? 2 : 1))}
              >
                ← {t("desktop.deployWizardBack")}
              </Button>
            </Show>
          </div>
          <div class="flex items-center gap-2">
            <Button
              type="button"
              class="quiet-button h-8 px-3 text-xs"
              disabled={s.saving()}
              onClick={() => props.onClose()}
            >
              {t("common.cancel")}
            </Button>
            <Show
              when={!s.isEditing() && s.step() < 3}
              fallback={
                <Button
                  type="button"
                  class="primary-button h-8 px-3.5 text-xs"
                  disabled={s.saving() || !s.name().trim()}
                  onClick={() => void s.submitSave()}
                >
                  {s.saving() ? t("common.saving") : t("desktop.deployTargetsSave")}
                </Button>
              }
            >
              <Button
                type="button"
                class="primary-button h-8 px-3.5 text-xs"
                disabled={!s.name().trim()}
                onClick={() => s.goToStep(s.step() === 1 ? 2 : 3)}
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
