import { Show } from "solid-js";
import type { DeployTargetView } from "#domain/project/deploy-targets";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ProviderIcon } from "./provider-icon";
import { TargetAdvancedTab } from "./target-wizard-advanced";
import {
  ALL_PROVIDERS,
  HYPERSCALER_PROVIDERS,
  QUICK_PROVIDERS,
  TargetCloudStep,
  TargetVerifyStep,
} from "./target-wizard-cloud-step";
import { TargetSetupGuideBlock } from "./target-wizard-credentials";
import {
  TargetConnectStep,
  TargetDialogEditConnectionTab,
  TargetDialogFooter,
  TargetDialogHeaderTabs,
} from "./target-wizard-edit-tabs";
import { createTargetWizardState } from "./target-wizard-state";

export { ALL_PROVIDERS, HYPERSCALER_PROVIDERS, QUICK_PROVIDERS };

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

        <TargetDialogHeaderTabs
          isEditing={s.isEditing()}
          step={s.step()}
          editTab={s.editTab()}
          onSelectEditTab={s.setEditTab}
          onSelectStep={s.goToStep}
        />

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
              <TargetCloudStep
                provider={s.provider()}
                environment={s.environment()}
                name={s.name()}
                region={s.region()}
                onSelectProvider={s.selectProvider}
                onSelectEnvironment={s.selectEnvironment}
                onNameChange={(val) => {
                  s.setNameTouched(true);
                  s.setName(val);
                }}
                onSelectRegion={s.setRegion}
              />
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
              <TargetDialogEditConnectionTab
                visible={s.editTab() === "connection"}
                name={s.name()}
                onNameChange={s.setName}
                environment={s.environment()}
                onEnvironmentChange={s.setEnvironment}
                provider={s.provider()}
                authMode={s.authMode()}
                oidcPublicHttpsReady={props.oidcPublicHttpsReady}
                creds={s.creds()}
                onAuthModeChange={s.setAuthMode}
                onCredChange={s.updateCred}
                region={s.region()}
                onRegionChange={s.setRegion}
              />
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

        <TargetDialogFooter
          isEditing={s.isEditing()}
          step={s.step()}
          saving={s.saving()}
          canProceed={Boolean(s.name().trim())}
          onBack={() => s.setStep((cur) => (cur === 3 ? 2 : 1))}
          onCancel={() => props.onClose()}
          onNext={() => s.goToStep(s.step() === 1 ? 2 : 3)}
          onSave={() => void s.submitSave()}
        />
      </div>
    </div>
  );
}
