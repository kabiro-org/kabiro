import { For, Show } from "solid-js";
import {
  type DeployTargetAuthMode,
  type DeployTargetProvider,
  type ProviderSetupGuide,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";
import { t } from "../../app/i18n/client";
import { CodeSnippetBlock } from "../../agents/project-agents/code-snippet-block";
import { Input, Textarea } from "../../app/ui/input";
import type { CredentialFieldsState } from "./target-wizard-state";

function LabeledMonoInput(props: {
  label: string;
  value: string;
  placeholder?: string | undefined;
  type?: "text" | "password" | undefined;
  heightClass?: string | undefined;
  labelClass?: string | undefined;
  onValueChange: (val: string) => void;
}) {
  return (
    <label class="grid gap-1">
      <span class={props.labelClass ?? "text-xs font-medium text-ink-muted"}>{props.label}</span>
      <Input
        type={props.type ?? "text"}
        class={`${props.heightClass ?? "h-8.5"} font-mono text-xs`}
        placeholder={props.placeholder}
        value={props.value}
        onValueChange={props.onValueChange}
      />
    </label>
  );
}

function FileDropTextareaField(props: {
  label: string;
  extension: string;
  rows: number;
  placeholder: string;
  value: string;
  onPickFile: () => void;
  onValueChange: (value: string) => void;
}) {
  return (
    <div class="grid gap-1.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-medium text-ink-muted">{props.label}</span>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
          onClick={props.onPickFile}
        >
          {t("desktop.deployWizardDropFile")} ({props.extension})
        </button>
      </div>
      <Textarea
        rows={props.rows}
        class="w-full resize-y rounded-[7px] border border-line-subtle bg-input px-3 py-2 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
        placeholder={props.placeholder}
        value={props.value}
        onValueChange={props.onValueChange}
      />
    </div>
  );
}

export type TargetCredentialFieldsProps = {
  provider: DeployTargetProvider;
  authMode: DeployTargetAuthMode;
  isEditing: boolean;
  oidcPublicHttpsReady: boolean;
  creds: CredentialFieldsState;
  onAuthModeChange: (mode: DeployTargetAuthMode) => void;
  onCredChange: <K extends keyof CredentialFieldsState>(key: K, value: string) => void;
};

export function TargetCredentialFields(props: TargetCredentialFieldsProps) {
  let fileInputRef: HTMLInputElement | undefined;

  async function handleFileDrop(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const text = await file.text();
    props.onCredChange("singleToken", text.trim());
    input.value = "";
  }

  const secretPlaceholder = () =>
    props.isEditing ? t("desktop.deployTargetsTokenLeaveBlank") : "••••••••";

  return (
    <div class="grid gap-3.5">
      <Show when={providerSupportsOidc(props.provider)}>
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
                  const selected = () => props.authMode === opt.value;
                  return (
                    <button
                      type="button"
                      aria-pressed={selected() ? "true" : "false"}
                      data-selected={selected() ? "true" : "false"}
                      class="h-7 cursor-pointer rounded-[6px] border border-line-subtle bg-window text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[selected=true]:border-river-deep/60 data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                      onClick={() => props.onAuthModeChange(opt.value)}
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

      <Show when={props.provider === "aws"}>
        <Show
          when={props.authMode === "oidc"}
          fallback={
            <div class="grid gap-3 sm:grid-cols-2">
              <LabeledMonoInput
                label="Access Key ID"
                placeholder="AKIA…"
                value={props.creds.awsAccessKey}
                onValueChange={(v) => props.onCredChange("awsAccessKey", v)}
              />
              <LabeledMonoInput
                label="Secret Access Key"
                type="password"
                placeholder={secretPlaceholder()}
                value={props.creds.awsSecretKey}
                onValueChange={(v) => props.onCredChange("awsSecretKey", v)}
              />
            </div>
          }
        >
          <LabeledMonoInput
            label={t("desktop.deployTargetsFieldOidcRole")}
            placeholder="arn:aws:iam::123456789012:role/kabiro-deploy"
            value={props.creds.awsRoleArn}
            onValueChange={(v) => props.onCredChange("awsRoleArn", v)}
          />
        </Show>
      </Show>

      <Show when={props.provider === "gcp"}>
        <Show
          when={props.authMode === "oidc"}
          fallback={
            <FileDropTextareaField
              label="Service Account JSON"
              extension=".json"
              rows={4}
              placeholder='{"type":"service_account","project_id":"…","client_email":"…"}'
              value={props.creds.singleToken}
              onPickFile={() => fileInputRef?.click()}
              onValueChange={(value) => props.onCredChange("singleToken", value)}
            />
          }
        >
          <div class="grid gap-3">
            <LabeledMonoInput
              label="Workload Identity Provider"
              placeholder="projects/123456/locations/global/workloadIdentityPools/kabiro/providers/kabiro"
              value={props.creds.gcpWifProvider}
              onValueChange={(v) => props.onCredChange("gcpWifProvider", v)}
            />
            <LabeledMonoInput
              label="Service Account Email"
              placeholder="deployer@my-project.iam.gserviceaccount.com"
              value={props.creds.gcpServiceAccountEmail}
              onValueChange={(v) => props.onCredChange("gcpServiceAccountEmail", v)}
            />
          </div>
        </Show>
      </Show>

      <Show when={props.provider === "azure"}>
        <div class="grid gap-3 sm:grid-cols-2">
          <LabeledMonoInput
            label="Client ID"
            placeholder="00000000-0000-…"
            value={props.creds.azureClientId}
            onValueChange={(v) => props.onCredChange("azureClientId", v)}
          />
          <LabeledMonoInput
            label="Tenant ID"
            placeholder="00000000-0000-…"
            value={props.creds.azureTenantId}
            onValueChange={(v) => props.onCredChange("azureTenantId", v)}
          />
          <LabeledMonoInput
            label="Subscription ID"
            placeholder="00000000-0000-…"
            value={props.creds.azureSubscriptionId}
            onValueChange={(v) => props.onCredChange("azureSubscriptionId", v)}
          />
          <Show when={props.authMode === "token"}>
            <LabeledMonoInput
              label="Client Secret"
              type="password"
              placeholder={secretPlaceholder()}
              value={props.creds.azureClientSecret}
              onValueChange={(v) => props.onCredChange("azureClientSecret", v)}
            />
          </Show>
        </div>
      </Show>

      <Show when={props.provider === "kubernetes"}>
        <FileDropTextareaField
          label="Kubeconfig YAML"
          extension=".yaml"
          rows={5}
          placeholder={"apiVersion: v1\nkind: Config\nclusters: ..."}
          value={props.creds.singleToken}
          onPickFile={() => fileInputRef?.click()}
          onValueChange={(value) => props.onCredChange("singleToken", value)}
        />
      </Show>

      <Show when={props.provider === "hetzner" || props.provider === "cloudflare"}>
        <LabeledMonoInput
          label={
            props.provider === "hetzner" ? "Hetzner Project API Token" : "Cloudflare API Token"
          }
          type="password"
          placeholder={
            props.isEditing
              ? t("desktop.deployTargetsTokenLeaveBlank")
              : t("desktop.deployTargetsTokenPlaceholder")
          }
          value={props.creds.singleToken}
          onValueChange={(v) => props.onCredChange("singleToken", v)}
        />
        <Show when={props.provider === "cloudflare"}>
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
}

export type TargetSetupGuideBlockProps = {
  provider: DeployTargetProvider;
  authMode: DeployTargetAuthMode;
  setupGuide: ProviderSetupGuide;
  oidcIssuerUrl: string;
  expectedOidcSubject: string;
};

export function TargetSetupGuideBlock(props: TargetSetupGuideBlockProps) {
  return (
    <div class="grid gap-3 rounded-[8px] border border-line-subtle bg-window p-3.5 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <strong class="font-medium text-ink">{props.setupGuide.title}</strong>
        <Show when={props.setupGuide.consoleUrl}>
          {(url) => (
            <a
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1 text-xs font-medium text-river-deep no-underline hover:underline"
            >
              <span>{props.setupGuide.consoleLabel ?? url()}</span>
              <span>↗</span>
            </a>
          )}
        </Show>
      </div>

      <ol class="m-0 grid list-decimal gap-1.5 pl-4 text-xs leading-relaxed text-ink-soft">
        <For each={props.setupGuide.steps}>{(stepText) => <li>{stepText}</li>}</For>
      </ol>

      <Show when={providerSupportsOidc(props.provider) && props.authMode === "oidc"}>
        <dl class="m-0 grid gap-1.5 rounded-[7px] border border-line-subtle bg-card px-3 py-2 font-mono text-[11px]">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <dt class="text-ink-faint">{t("desktop.deployTargetsOidcIssuer")}</dt>
            <dd class="m-0 text-ink select-all">{props.oidcIssuerUrl}</dd>
          </div>
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <dt class="text-ink-faint">{t("desktop.deployTargetsOidcSubject")}</dt>
            <dd class="m-0 text-ink select-all">{props.expectedOidcSubject}</dd>
          </div>
        </dl>
      </Show>

      <Show when={props.setupGuide.snippet}>
        {(code) => (
          <div class="flex max-h-52 flex-col">
            <CodeSnippetBlock
              code={code()}
              filePath={props.setupGuide.fileName ?? "setup.sh"}
              language={props.setupGuide.language ?? "bash"}
            />
          </div>
        )}
      </Show>
    </div>
  );
}

function KeyValueRowsSection(props: {
  title: string;
  addLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  valueType?: "text" | "password" | undefined;
  removeAriaLabel: string;
  rows: ReadonlyArray<{ key: string; value: string }>;
  onAdd: () => void;
  onUpdate: (idx: number, field: "key" | "value", val: string) => void;
  onRemove: (idx: number) => void;
  savedKeys?: readonly string[] | undefined;
  onRemoveSavedKey?: ((key: string) => void) | undefined;
}) {
  return (
    <div class="grid gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-medium text-ink-muted">{props.title}</span>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
          onClick={props.onAdd}
        >
          + {props.addLabel}
        </button>
      </div>

      <Show when={(props.savedKeys?.length ?? 0) > 0}>
        <div class="grid gap-1.5">
          <span class="text-[11px] text-ink-faint">{t("desktop.deployTargetsSavedSecrets")}</span>
          <div class="flex flex-wrap gap-1.5">
            <For each={props.savedKeys ?? []}>
              {(key) => (
                <span class="inline-flex items-center gap-1 rounded-[5px] border border-line-subtle bg-window px-2 py-0.5 font-mono text-[10.5px] text-ink">
                  <span>{key}</span>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent p-0 text-ink-faint shadow-none hover:text-danger"
                    aria-label={`Remove saved secret ${key}`}
                    onClick={() => props.onRemoveSavedKey?.(key)}
                  >
                    ×
                  </button>
                </span>
              )}
            </For>
          </div>
        </div>
      </Show>

      <For each={props.rows}>
        {(row, idx) => (
          <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
            <Input
              class="h-8 font-mono text-xs"
              placeholder={props.keyPlaceholder}
              value={row.key}
              onValueChange={(val) => props.onUpdate(idx(), "key", val)}
            />
            <Input
              type={props.valueType ?? "text"}
              class="h-8 font-mono text-xs"
              placeholder={props.valuePlaceholder}
              value={row.value}
              onValueChange={(val) => props.onUpdate(idx(), "value", val)}
            />
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1.5 text-ink-faint hover:text-danger"
              aria-label={props.removeAriaLabel}
              onClick={() => props.onRemove(idx())}
            >
              ×
            </button>
          </div>
        )}
      </For>
    </div>
  );
}

export type TargetAdvancedTabProps = {
  visible: boolean;
  visibleSavedSecrets: readonly string[];
  onRemoveSavedSecret: (key: string) => void;
  secretRows: ReadonlyArray<{ name: string; value: string }>;
  onAddSecretRow: () => void;
  onUpdateSecretRow: (idx: number, field: "name" | "value", val: string) => void;
  onRemoveSecretRow: (idx: number) => void;
  stackConfigRows: ReadonlyArray<{ key: string; value: string }>;
  onAddStackConfigRow: () => void;
  onUpdateStackConfigRow: (idx: number, field: "key" | "value", val: string) => void;
  onRemoveStackConfigRow: (idx: number) => void;
  workingDir: string;
  onWorkingDirChange: (val: string) => void;
  stackName: string;
  onStackNameChange: (val: string) => void;
  stateBackendUrl: string;
  onStateBackendUrlChange: (val: string) => void;
  externalSecretRefs: string;
  onExternalSecretRefsChange: (val: string) => void;
};

export function TargetAdvancedTab(props: TargetAdvancedTabProps) {
  return (
    <div class={props.visible ? "grid gap-4" : "hidden"}>
      <KeyValueRowsSection
        title={t("desktop.deployTargetsRuntimeSecrets")}
        addLabel={t("desktop.deployTargetsAddSecret")}
        keyPlaceholder="DATABASE_URL"
        valuePlaceholder="secret value"
        valueType="password"
        removeAriaLabel="Remove secret"
        savedKeys={props.visibleSavedSecrets}
        onRemoveSavedKey={props.onRemoveSavedSecret}
        rows={props.secretRows.map((row) => ({ key: row.name, value: row.value }))}
        onAdd={props.onAddSecretRow}
        onUpdate={(idx, field, val) =>
          props.onUpdateSecretRow(idx, field === "key" ? "name" : "value", val)
        }
        onRemove={props.onRemoveSecretRow}
      />

      <KeyValueRowsSection
        title={t("desktop.deployTargetsStackConfig")}
        addLabel={t("desktop.deployTargetsAddConfig")}
        keyPlaceholder="accountId / publicUrl"
        valuePlaceholder="value"
        removeAriaLabel="Remove config"
        rows={props.stackConfigRows}
        onAdd={props.onAddStackConfigRow}
        onUpdate={props.onUpdateStackConfigRow}
        onRemove={props.onRemoveStackConfigRow}
      />

      <div class="grid gap-3 sm:grid-cols-2">
        <LabeledMonoInput
          label={t("desktop.deployTargetsFieldWorkingDir")}
          heightClass="h-8"
          labelClass="text-xs text-ink-muted"
          value={props.workingDir}
          onValueChange={props.onWorkingDirChange}
        />
        <LabeledMonoInput
          label={t("desktop.deployTargetsFieldStack")}
          heightClass="h-8"
          labelClass="text-xs text-ink-muted"
          placeholder="prod-eu-production"
          value={props.stackName}
          onValueChange={props.onStackNameChange}
        />
      </div>

      <LabeledMonoInput
        label={t("desktop.deployTargetsFieldStateBackend")}
        heightClass="h-8"
        labelClass="text-xs text-ink-muted"
        placeholder="Empty = Kabiro Garage encrypted state"
        value={props.stateBackendUrl}
        onValueChange={props.onStateBackendUrlChange}
      />

      <LabeledMonoInput
        label={t("desktop.deployTargetsFieldExternalRefs")}
        heightClass="h-8"
        labelClass="text-xs text-ink-muted"
        placeholder="aws-secretsmanager://prod/app, vault://kv/prod"
        value={props.externalSecretRefs}
        onValueChange={props.onExternalSecretRefsChange}
      />
    </div>
  );
}
