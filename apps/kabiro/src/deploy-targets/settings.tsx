import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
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
import { formatTime, t } from "../i18n/client";
import { Icon } from "../icon";
import {
  deleteProjectDeployTarget,
  listProjectDeployTargets,
  saveProjectDeployTarget,
  scaffoldDeployTargetInfra,
  testDeployTargetConnection,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ChoiceSelect } from "../ui/select";

const PROVIDERS: ReadonlyArray<{ value: DeployTargetProvider; label: string }> = [
  { value: "kubernetes", label: "Kubernetes" },
  { value: "aws", label: "AWS" },
  { value: "azure", label: "Azure" },
  { value: "gcp", label: "Google Cloud (GCP)" },
  { value: "cloudflare", label: "Cloudflare" },
  { value: "hetzner", label: "Hetzner Cloud" },
];

const ENVIRONMENTS: ReadonlyArray<{ value: DeployTargetEnvironment; label: string }> = [
  { value: "staging", label: "Staging" },
  { value: "production", label: "Production" },
  { value: "development", label: "Development" },
];

export function DeployTargetSettings(props: {
  projectID: string;
  projectSlug?: string | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  autoOpenNew?: boolean | undefined;
  onAutoOpenConsumed?: (() => void) | undefined;
  onTargetsChanged?: (() => void) | undefined;
}) {
  const [targets, setTargets] = createSignal<DeployTargetView[]>([]);
  const [canManage, setCanManage] = createSignal(false);
  const [oidcIssuerUrl, setOidcIssuerUrl] = createSignal<string | null>(null);
  const [oidcPublicHttpsReady, setOidcPublicHttpsReady] = createSignal(false);
  const [loading, setLoading] = createSignal(true);
  const [saving, setSaving] = createSignal(false);
  const [scaffoldingId, setScaffoldingId] = createSignal<string | null>(null);
  const [testingId, setTestingId] = createSignal<string | null>(null);
  const [testResults, setTestResults] = createSignal<
    Record<string, DeployTargetConnectionTestResult>
  >({});
  const [copiedSnippet, setCopiedSnippet] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [formOpen, setFormOpen] = createSignal(false);
  const [editingId, setEditingId] = createSignal<string | undefined>(undefined);

  // Smooth default form fields
  const [name, setName] = createSignal("");
  const [provider, setProvider] = createSignal<DeployTargetProvider>("kubernetes");
  const [environment, setEnvironment] = createSignal<DeployTargetEnvironment>("staging");
  const [authMode, setAuthMode] = createSignal<DeployTargetAuthMode>("token");
  const [oidcRoleArn, setOidcRoleArn] = createSignal("");
  const [providerToken, setProviderToken] = createSignal("");
  const [secretRows, setSecretRows] = createSignal<Array<{ name: string; value: string }>>([]);

  // Collapsed Advanced fields
  const [workingDir, setWorkingDir] = createSignal("infra");
  const [stackName, setStackName] = createSignal("");
  const [stateBackendUrl, setStateBackendUrl] = createSignal("");
  const [externalSecretRefs, setExternalSecretRefs] = createSignal("");

  async function refresh() {
    if (!props.projectID) return;
    setLoading(true);
    setError("");
    try {
      const data = await serverCall(listProjectDeployTargets({ data: [props.projectID] }));
      setTargets(data.targets);
      setCanManage(data.canManage);
      setOidcIssuerUrl(data.oidcIssuerUrl);
      setOidcPublicHttpsReady(data.oidcPublicHttpsReady);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setLoading(false);
    }
  }

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      if (!id || active === false) return;
      void refresh();
    },
  );

  createEffect(
    () => [props.active, props.autoOpenNew, canManage(), loading()] as const,
    ([active, autoOpen, manage, isLoading]) => {
      if (active === false || !autoOpen || isLoading) return;
      if (manage && !formOpen()) openNew();
      props.onAutoOpenConsumed?.();
    },
  );

  function openNew() {
    setEditingId(undefined);
    setName("");
    setProvider("kubernetes");
    setEnvironment("staging");
    setAuthMode("token");
    setOidcRoleArn("");
    setProviderToken("");
    setSecretRows([]);
    setWorkingDir("infra");
    setStackName("");
    setStateBackendUrl("");
    setExternalSecretRefs("");
    setError("");
    setFormOpen(true);
  }

  function openEdit(target: DeployTargetView) {
    setEditingId(target.id);
    setName(target.name);
    setProvider(target.provider);
    setEnvironment(target.environment);
    setAuthMode(target.authMode);
    setOidcRoleArn(target.oidcRoleArn ?? "");
    setProviderToken("");
    setSecretRows([]);
    setWorkingDir(target.workingDir);
    setStackName(target.stackName);
    setStateBackendUrl(target.stateBackendUrl ?? "");
    setExternalSecretRefs(target.externalSecretRefs.join(", "));
    setError("");
    setFormOpen(true);
  }

  async function submitForm(event: Event) {
    event.preventDefault();
    if (!name().trim() || saving()) return;
    setSaving(true);
    setError("");
    try {
      const cleanedSecrets = secretRows()
        .map((row) => ({ name: row.name.trim(), value: row.value }))
        .filter((row) => row.name.length > 0 && row.value.length > 0);
      const refs = externalSecretRefs()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      await serverCall(
        saveProjectDeployTarget({
          data: [
            props.projectID,
            {
              ...(editingId() ? { id: editingId() } : {}),
              name: name().trim(),
              provider: provider(),
              environment: environment(),
              authMode: authMode(),
              ...(authMode() === "oidc" && oidcRoleArn().trim()
                ? { oidcRoleArn: oidcRoleArn().trim() }
                : {}),
              ...(providerToken().trim() ? { providerToken: providerToken().trim() } : {}),
              ...(cleanedSecrets.length > 0 ? { runtimeSecrets: cleanedSecrets } : {}),
              workingDir: workingDir().trim() || "infra",
              ...(stackName().trim() ? { stackName: stackName().trim() } : {}),
              stateBackendUrl: stateBackendUrl().trim(),
              externalSecretRefs: refs,
            },
          ],
        }),
      );
      setFormOpen(false);
      await refresh();
      props.onTargetsChanged?.();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSaving(false);
    }
  }

  async function removeTarget(target: DeployTargetView) {
    setError("");
    setNotice("");
    try {
      await serverCall(deleteProjectDeployTarget({ data: [props.projectID, target.id] }));
      await refresh();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  async function scaffoldTarget(target: DeployTargetView) {
    setScaffoldingId(target.id);
    setError("");
    setNotice("");
    try {
      await serverCall(scaffoldDeployTargetInfra({ data: [props.projectID, target.id] }));
      setNotice(t("desktop.deployTargetsScaffolded", { dir: target.workingDir }));
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setScaffoldingId(null);
    }
  }

  async function testTarget(target: DeployTargetView) {
    setTestingId(target.id);
    setError("");
    try {
      const res = await serverCall(
        testDeployTargetConnection({ data: [props.projectID, target.id] }),
      );
      setTestResults((prev) => ({ ...prev, [target.id]: res }));
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setTestingId(null);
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
      issuerUrl: oidcIssuerUrl() || `${window.location.origin}/api/deploy-oidc`,
      subject: expectedOidcSubject(),
    }),
  );

  async function copySetupSnippet() {
    try {
      await navigator.clipboard.writeText(setupGuide().snippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 1800);
    } catch {
      /* Clipboard may be unavailable in non-secure contexts */
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-window text-ink">
      <header class="flex h-11 flex-none items-center justify-between gap-3 border-b border-line-subtle px-5">
        <div class="flex min-w-0 items-center gap-2.5">
          <Show
            when={props.headerNav}
            fallback={
              <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.systemNavTargets")}
              </h1>
            }
          >
            {props.headerNav}
          </Show>
        </div>
        <Show when={canManage() && !formOpen()}>
          <Button type="button" class="primary-button h-7.5 px-3 text-xs" onClick={openNew}>
            <Icon name="plus" />
            <span>{t("desktop.deployTargetsConnect")}</span>
          </Button>
        </Show>
      </header>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="grid w-full gap-0">
          <div class="border-b border-line-subtle px-6 py-3">
            <p class="m-0 text-xs text-ink-muted">{t("desktop.deployTargetsSubtitle")}</p>
          </div>

          <Show when={notice()}>
            {(msg) => (
              <div class="border-b border-line-subtle bg-card/60 px-6 py-2.5 text-xs text-ink-soft">
                {msg()}
              </div>
            )}
          </Show>

          <Show when={error()}>
            {(msg) => (
              <div class="border-b border-line-danger bg-danger-surface px-6 py-2.5 text-xs text-danger">
                {msg()}
              </div>
            )}
          </Show>

          <Show when={formOpen()}>
            <div class="border-b border-line-subtle px-6 py-5">
              <form class="grid max-w-3xl gap-4" onSubmit={(e) => void submitForm(e)}>
                <div class="flex items-center justify-between gap-2">
                  <h2 class="m-0 font-sans text-sm font-semibold text-ink">
                    {editingId()
                      ? t("desktop.deployTargetsEditTitle")
                      : t("desktop.deployTargetsNewTitle")}
                  </h2>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent text-xs text-ink-muted hover:text-ink"
                    onClick={() => setFormOpen(false)}
                  >
                    ×
                  </button>
                </div>

                <div class="grid gap-3 sm:grid-cols-3">
                  <label class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldName")}
                    </span>
                    <Input
                      class="h-8.5 text-xs"
                      placeholder="Production EU"
                      value={name()}
                      onValueChange={setName}
                    />
                  </label>

                  <label class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldProvider")}
                    </span>
                    <ChoiceSelect
                      aria-label={t("desktop.deployTargetsFieldProvider")}
                      class="min-h-8.5 py-1 text-xs"
                      value={provider()}
                      options={PROVIDERS.map((p) => ({ value: p.value, label: p.label }))}
                      onChange={(next) => {
                        const p = next as DeployTargetProvider;
                        setProvider(p);
                        setAuthMode(providerSupportsOidc(p) ? "oidc" : "token");
                      }}
                    />
                  </label>

                  <label class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldEnv")}
                    </span>
                    <ChoiceSelect
                      aria-label={t("desktop.deployTargetsFieldEnv")}
                      class="min-h-8.5 py-1 text-xs"
                      value={environment()}
                      options={ENVIRONMENTS.map((e) => ({ value: e.value, label: e.label }))}
                      onChange={(next) => setEnvironment(next as DeployTargetEnvironment)}
                    />
                  </label>
                </div>

                <div class="grid gap-3 sm:grid-cols-[180px_minmax(0,1fr)]">
                  <label class="grid gap-1">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldAuth")}
                    </span>
                    <ChoiceSelect
                      aria-label={t("desktop.deployTargetsFieldAuth")}
                      class="min-h-8.5 py-1 text-xs"
                      value={authMode()}
                      options={[
                        { value: "oidc", label: "OIDC (short-lived)" },
                        { value: "token", label: "Scoped Token / Kubeconfig" },
                      ]}
                      onChange={(next) => setAuthMode(next as DeployTargetAuthMode)}
                    />
                  </label>

                  <Show
                    when={authMode() === "oidc"}
                    fallback={
                      <label class="grid gap-1">
                        <span class="text-xs font-medium text-ink-muted">
                          {t("desktop.deployTargetsFieldToken")}
                        </span>
                        <Input
                          type="password"
                          class="h-8.5 font-mono text-xs"
                          placeholder={
                            editingId()
                              ? t("desktop.deployTargetsTokenLeaveBlank")
                              : t("desktop.deployTargetsTokenPlaceholder")
                          }
                          value={providerToken()}
                          onValueChange={setProviderToken}
                        />
                      </label>
                    }
                  >
                    <label class="grid gap-1">
                      <span class="text-xs font-medium text-ink-muted">
                        {t("desktop.deployTargetsFieldOidcRole")}
                      </span>
                      <Input
                        class="h-8.5 font-mono text-xs"
                        placeholder={
                          provider() === "azure"
                            ? "<client-id>/<tenant-id>/<subscription-id>"
                            : provider() === "gcp"
                              ? "deployer@my-project.iam.gserviceaccount.com"
                              : "arn:aws:iam::123456789012:role/kabiro-deploy"
                        }
                        value={oidcRoleArn()}
                        onValueChange={setOidcRoleArn}
                      />
                    </label>
                  </Show>
                </div>

                {/* Provider-guided Connection Setup (OIDC Trust Policy / Scoped Token guide) */}
                <details class="rounded-md border border-line-subtle bg-window/50 px-3.5 py-2.5 text-xs">
                  <summary class="cursor-pointer font-medium text-ink-soft select-none">
                    {t("desktop.deployTargetsSetupGuide")} — {setupGuide().title}
                  </summary>
                  <div class="mt-2.5 grid gap-2.5">
                    <Show when={providerSupportsOidc(provider()) && authMode() === "oidc"}>
                      <div class="grid gap-1 font-mono text-[11px] text-ink-muted">
                        <div>
                          <span class="text-ink-faint">
                            {t("desktop.deployTargetsOidcIssuer")}:{" "}
                          </span>
                          <span class="text-ink select-all">
                            {oidcIssuerUrl() || `${window.location.origin}/api/deploy-oidc`}
                          </span>
                        </div>
                        <div>
                          <span class="text-ink-faint">
                            {t("desktop.deployTargetsOidcSubject")}:{" "}
                          </span>
                          <span class="text-ink select-all">{expectedOidcSubject()}</span>
                        </div>
                      </div>
                      <Show when={!oidcPublicHttpsReady()}>
                        <p class="m-0 text-[11px] text-ink-muted">
                          {t("desktop.deployTargetsOidcLocalHint")}
                        </p>
                      </Show>
                    </Show>
                    <div class="flex items-center justify-end">
                      <button
                        type="button"
                        class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-river-deep hover:bg-code"
                        onClick={() => void copySetupSnippet()}
                      >
                        {copiedSnippet()
                          ? t("desktop.deployTargetsCopied")
                          : t("desktop.deployTargetsCopySnippet")}
                      </button>
                    </div>
                    <pre class="m-0 max-h-48 overflow-auto rounded-md bg-code p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                      {setupGuide().snippet}
                    </pre>
                  </div>
                </details>

                {/* Write-Only Runtime Secrets (sealed in OpenBao, invisible to Coding Workspaces) */}
                <div class="grid gap-2">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsRuntimeSecrets")}
                    </span>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-river-deep hover:underline"
                      onClick={() => setSecretRows((rows) => [...rows, { name: "", value: "" }])}
                    >
                      + {t("desktop.deployTargetsAddSecret")}
                    </button>
                  </div>
                  <For each={secretRows()}>
                    {(row, idx) => (
                      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] items-center gap-2">
                        <Input
                          class="h-8 font-mono text-xs"
                          placeholder="SLACK_BOT_TOKEN"
                          value={row.name}
                          onValueChange={(value) =>
                            setSecretRows((list) =>
                              list.map((item, i) =>
                                i === idx() ? { ...item, name: value } : item,
                              ),
                            )
                          }
                        />
                        <Input
                          type="password"
                          class="h-8 font-mono text-xs"
                          placeholder="••••••••"
                          value={row.value}
                          onValueChange={(value) =>
                            setSecretRows((list) =>
                              list.map((item, i) => (i === idx() ? { ...item, value } : item)),
                            )
                          }
                        />
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                          aria-label="Remove secret"
                          onClick={() =>
                            setSecretRows((list) => list.filter((_, i) => i !== idx()))
                          }
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </For>
                </div>

                {/* Collapsed Advanced Options (90% of users never need to open this) */}
                <details class="rounded-md border border-line-subtle bg-card/50 px-3.5 py-2.5 text-xs">
                  <summary class="cursor-pointer font-medium text-ink-muted select-none hover:text-ink">
                    {t("desktop.deployTargetsAdvancedSummary")}
                  </summary>
                  <div class="mt-3 grid gap-3">
                    <div class="grid gap-3 sm:grid-cols-2">
                      <label class="grid gap-1">
                        <span class="text-xs text-ink-muted">
                          {t("desktop.deployTargetsFieldWorkingDir")}
                        </span>
                        <Input
                          class="h-8 font-mono text-xs"
                          placeholder="infra"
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
                          placeholder="prod-eu"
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
                        placeholder="s3://my-company-infra-state (optional — defaults to Kabiro Garage)"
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
                        placeholder="prod/db-url, prod/slack-bot-token"
                        value={externalSecretRefs()}
                        onValueChange={setExternalSecretRefs}
                      />
                    </label>
                  </div>
                </details>

                <div class="flex justify-end gap-2">
                  <Button
                    type="button"
                    class="quiet-button h-8 px-3 text-xs"
                    onClick={() => setFormOpen(false)}
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button
                    type="submit"
                    class="primary-button h-8 px-3.5 text-xs"
                    disabled={saving() || !name().trim()}
                  >
                    {saving() ? t("common.saving") : t("desktop.deployTargetsSave")}
                  </Button>
                </div>
              </form>
            </div>
          </Show>

          <Show
            when={!loading()}
            fallback={<p class="m-0 px-6 py-5 text-xs text-ink-muted">{t("common.loading")}</p>}
          >
            <Show
              when={targets().length > 0}
              fallback={
                <div class="grid justify-items-start gap-2 px-6 py-8">
                  <p class="m-0 text-sm text-ink-muted">{t("desktop.deployTargetsEmpty")}</p>
                </div>
              }
            >
              <div class="divide-y divide-line-subtle border-b border-line-subtle">
                <For each={targets()}>
                  {(target) => {
                    const testResult = () => testResults()[target.id];
                    return (
                      <article class="grid gap-2 px-6 py-3.5 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                        <div class="flex flex-wrap items-center justify-between gap-4">
                          <div class="grid min-w-0 gap-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <strong class="text-sm font-semibold text-ink">{target.name}</strong>
                              <span class="rounded-pill bg-card-subtle px-2 py-0.5 font-mono text-[10.5px] text-ink-soft">
                                {target.provider}
                              </span>
                              <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10.5px] font-medium text-river-deep">
                                {target.environment}
                              </span>
                              <Show when={target.lastReleaseVersion}>
                                {(ver) => (
                                  <span class="font-mono text-[11px] text-ink-muted">v{ver()}</span>
                                )}
                              </Show>
                            </div>
                            <div class="flex flex-wrap items-center gap-2 font-mono text-[11px] text-ink-faint">
                              <span>{target.authMode === "oidc" ? "OIDC" : "OpenBao token"}</span>
                              <span>·</span>
                              <span>
                                {target.stateBackendMode === "external"
                                  ? target.stateBackendUrl
                                  : t("desktop.deployTargetsStateGarage")}
                              </span>
                              <Show when={target.secretKeys.length > 0}>
                                <span>·</span>
                                <span>{target.secretKeys.length} secret(s)</span>
                              </Show>
                              <Show when={target.lastDeployedAt}>
                                {(at) => (
                                  <>
                                    <span>·</span>
                                    <span>{formatTime(at())}</span>
                                  </>
                                )}
                              </Show>
                            </div>
                          </div>
                          <div class="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft hover:bg-code hover:text-ink disabled:opacity-45"
                              disabled={testingId() === target.id}
                              onClick={() => void testTarget(target)}
                            >
                              {testingId() === target.id
                                ? t("desktop.deployTargetsTesting")
                                : t("desktop.deployTargetsTestConnection")}
                            </button>
                            <Show when={canManage()}>
                              <button
                                type="button"
                                class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft hover:bg-code hover:text-ink disabled:opacity-45"
                                disabled={scaffoldingId() === target.id}
                                onClick={() => void scaffoldTarget(target)}
                              >
                                {scaffoldingId() === target.id
                                  ? t("desktop.deployTargetsScaffolding")
                                  : t("desktop.deployTargetsScaffold")}
                              </button>
                              <button
                                type="button"
                                class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft hover:bg-code hover:text-ink"
                                onClick={() => openEdit(target)}
                              >
                                {t("common.edit")}
                              </button>
                              <button
                                type="button"
                                class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-faint hover:text-danger"
                                onClick={() => void removeTarget(target)}
                              >
                                {t("common.remove")}
                              </button>
                            </Show>
                          </div>
                        </div>

                        <Show when={testResult()}>
                          {(res) => (
                            <div
                              class={`grid gap-1 rounded-md px-3 py-2 text-xs ${
                                res().ok
                                  ? "border border-line-subtle bg-window/60 text-ink-soft"
                                  : "border border-line-danger bg-danger-surface text-danger"
                              }`}
                            >
                              <div class="flex items-center gap-2 font-medium">
                                <span
                                  class={`size-1.5 flex-none rounded-full ${
                                    res().ok
                                      ? "bg-[var(--color-success)]"
                                      : "bg-[var(--color-danger)]"
                                  }`}
                                />
                                <span>{res().summary}</span>
                              </div>
                              <Show when={res().details.length > 0}>
                                <div class="grid gap-0.5 pl-3.5 font-mono text-[10.5px] opacity-80">
                                  <For each={res().details}>{(line) => <span>{line}</span>}</For>
                                </div>
                              </Show>
                            </div>
                          )}
                        </Show>
                      </article>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
