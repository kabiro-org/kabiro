import { For, Show } from "solid-js";
import {
  type DeployTargetAuthMode,
  type DeployTargetProvider,
  type ProviderSetupGuide,
  providerSupportsOidc,
} from "#domain/project/deploy-targets";
import { t } from "../i18n/client";
import { CodeSnippetBlock } from "../project-agents/code-snippet-block";
import { Input, Textarea } from "../ui/input";
import type { CredentialFieldsState } from "./target-wizard-providers";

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
              <label class="grid gap-1">
                <span class="text-xs font-medium text-ink-muted">Access Key ID</span>
                <Input
                  class="h-8.5 font-mono text-xs"
                  placeholder="AKIA…"
                  value={props.creds.awsAccessKey}
                  onValueChange={(v) => props.onCredChange("awsAccessKey", v)}
                />
              </label>
              <label class="grid gap-1">
                <span class="text-xs font-medium text-ink-muted">Secret Access Key</span>
                <Input
                  type="password"
                  class="h-8.5 font-mono text-xs"
                  placeholder={
                    props.isEditing ? t("desktop.deployTargetsTokenLeaveBlank") : "••••••••"
                  }
                  value={props.creds.awsSecretKey}
                  onValueChange={(v) => props.onCredChange("awsSecretKey", v)}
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
              value={props.creds.awsRoleArn}
              onValueChange={(v) => props.onCredChange("awsRoleArn", v)}
            />
          </label>
        </Show>
      </Show>

      <Show when={props.provider === "gcp"}>
        <Show
          when={props.authMode === "oidc"}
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
              <Textarea
                rows={4}
                class="w-full resize-y rounded-[7px] border border-line-subtle bg-input px-3 py-2 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
                placeholder='{"type":"service_account","project_id":"…","client_email":"…"}'
                value={props.creds.singleToken}
                onInput={(e) => props.onCredChange("singleToken", e.currentTarget.value)}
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
                value={props.creds.gcpWifProvider}
                onValueChange={(v) => props.onCredChange("gcpWifProvider", v)}
              />
            </label>
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-muted">Service Account Email</span>
              <Input
                class="h-8.5 font-mono text-xs"
                placeholder="deployer@my-project.iam.gserviceaccount.com"
                value={props.creds.gcpServiceAccountEmail}
                onValueChange={(v) => props.onCredChange("gcpServiceAccountEmail", v)}
              />
            </label>
          </div>
        </Show>
      </Show>

      <Show when={props.provider === "azure"}>
        <div class="grid gap-3 sm:grid-cols-2">
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">Client ID</span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="00000000-0000-…"
              value={props.creds.azureClientId}
              onValueChange={(v) => props.onCredChange("azureClientId", v)}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">Tenant ID</span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="00000000-0000-…"
              value={props.creds.azureTenantId}
              onValueChange={(v) => props.onCredChange("azureTenantId", v)}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-muted">Subscription ID</span>
            <Input
              class="h-8.5 font-mono text-xs"
              placeholder="00000000-0000-…"
              value={props.creds.azureSubscriptionId}
              onValueChange={(v) => props.onCredChange("azureSubscriptionId", v)}
            />
          </label>
          <Show when={props.authMode === "token"}>
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-muted">Client Secret</span>
              <Input
                type="password"
                class="h-8.5 font-mono text-xs"
                placeholder={
                  props.isEditing ? t("desktop.deployTargetsTokenLeaveBlank") : "••••••••"
                }
                value={props.creds.azureClientSecret}
                onValueChange={(v) => props.onCredChange("azureClientSecret", v)}
              />
            </label>
          </Show>
        </div>
      </Show>

      <Show when={props.provider === "kubernetes"}>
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
          <Textarea
            rows={5}
            class="w-full resize-y rounded-[7px] border border-line-subtle bg-input px-3 py-2 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
            placeholder="apiVersion: v1&#10;kind: Config&#10;clusters: ..."
            value={props.creds.singleToken}
            onInput={(e) => props.onCredChange("singleToken", e.currentTarget.value)}
          />
        </div>
      </Show>

      <Show when={props.provider === "hetzner" || props.provider === "cloudflare"}>
        <label class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">
            {props.provider === "hetzner" ? "Hetzner Project API Token" : "Cloudflare API Token"}
          </span>
          <Input
            type="password"
            class="h-8.5 font-mono text-xs"
            placeholder={
              props.isEditing
                ? t("desktop.deployTargetsTokenLeaveBlank")
                : t("desktop.deployTargetsTokenPlaceholder")
            }
            value={props.creds.singleToken}
            onValueChange={(v) => props.onCredChange("singleToken", v)}
          />
        </label>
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
