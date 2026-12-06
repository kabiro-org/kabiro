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
import { CodeSnippetBlock } from "../project-agents/code-snippet-block";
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
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { ChoiceSelect } from "../ui/select";
import { ProviderIcon } from "./provider-icon";

const PROVIDERS: ReadonlyArray<{
  value: DeployTargetProvider;
  label: string;
  tagline: string;
}> = [
  { value: "hetzner", label: "Hetzner Cloud", tagline: "EU · API Token" },
  { value: "aws", label: "AWS", tagline: "OIDC · Zero-secret" },
  { value: "kubernetes", label: "Kubernetes", tagline: "Scoped Kubeconfig" },
  { value: "cloudflare", label: "Cloudflare", tagline: "Workers · Token" },
  { value: "gcp", label: "Google Cloud", tagline: "OIDC / Service Acct" },
  { value: "azure", label: "Azure", tagline: "OIDC · Entra ID" },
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
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [formOpen, setFormOpen] = createSignal(false);
  const [modalTab, setModalTab] = createSignal<"connection" | "setup" | "advanced">("connection");
  const [editingId, setEditingId] = createSignal<string | undefined>(undefined);

  // Form fields
  const [name, setName] = createSignal("");
  const [provider, setProvider] = createSignal<DeployTargetProvider>("hetzner");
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
    setModalTab("connection");
    setName("");
    setProvider("hetzner");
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
    setModalTab("connection");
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
      setSaving(false);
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
      props.onTargetsChanged?.();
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

  const setupFileName = createMemo(() =>
    setupGuide().language === "json"
      ? provider() === "azure"
        ? "federated-credential.json"
        : "trust-policy.json"
      : "setup.sh",
  );

  const providerLabel = (p: DeployTargetProvider) =>
    PROVIDERS.find((item) => item.value === p)?.label ?? p;

  return (
    <div class="flex h-full min-h-0 flex-col bg-window text-ink">
      {/* Single 44px Linear Top Bar */}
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
        <Show when={canManage()}>
          <Button type="button" class="primary-button h-7.5 px-3 text-xs" onClick={openNew}>
            <Icon name="plus" />
            <span>{t("desktop.deployTargetsConnect")}</span>
          </Button>
        </Show>
      </header>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show when={notice()}>
          {(msg) => (
            <div class="border-b border-line-subtle bg-card/60 px-6 py-2 text-xs text-ink-soft">
              {msg()}
            </div>
          )}
        </Show>

        <Show when={error() && !formOpen()}>
          <div class="border-b border-line-danger bg-danger-surface px-6 py-2 text-xs text-danger">
            {error()}
          </div>
        </Show>

        <Show
          when={!loading()}
          fallback={<p class="m-0 px-6 py-8 text-xs text-ink-muted">{t("common.loading")}</p>}
        >
          <Show
            when={targets().length > 0}
            fallback={
              <div class="mx-auto flex max-w-md flex-col items-center justify-center gap-3 px-6 py-24 text-center">
                <span class="inline-grid size-10 place-items-center rounded-xl border border-line-subtle bg-card text-ink-muted [&_svg]:size-5">
                  <Icon name="cloud" />
                </span>
                <p class="m-0 text-xs leading-relaxed text-ink-muted">
                  {t("desktop.deployTargetsEmpty")}
                </p>
                <Show when={canManage()}>
                  <Button type="button" class="quiet-button h-8 px-3 text-xs" onClick={openNew}>
                    <Icon name="plus" />
                    <span>{t("desktop.deployTargetsConnect")}</span>
                  </Button>
                </Show>
              </div>
            }
          >
            {/* Linear Column Header Strip */}
            <div class="flex items-center justify-between border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-6 py-1.5 font-mono text-[10.5px] font-medium tracking-[0.04em] text-ink-faint uppercase">
              <span>{t("desktop.systemNavTargets")}</span>
              <span>{t("desktop.deployTargetsFieldAuth")}</span>
            </div>

            {/* Clean Full-Bleed Linear Rows */}
            <div class="divide-y divide-line-subtle border-b border-line-subtle">
              <For each={targets()}>
                {(target) => {
                  const testResult = () => testResults()[target.id];
                  return (
                    <article class="grid gap-2 px-6 py-3 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                      <div class="flex flex-wrap items-center justify-between gap-4">
                        <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                          <span
                            class={`size-2 flex-none rounded-full ${
                              testResult()
                                ? testResult()?.ok
                                  ? "bg-[var(--color-success)]"
                                  : "bg-[var(--color-danger)]"
                                : target.lastDeployedAt
                                  ? "bg-[var(--color-success)]"
                                  : "bg-ink-faint"
                            }`}
                          />
                          <ProviderIcon provider={target.provider} size={16} />
                          <strong class="text-[13px] font-medium text-ink">{target.name}</strong>
                          <span class="font-mono text-[11px] text-ink-muted">
                            {providerLabel(target.provider)}
                          </span>
                          <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                            {target.environment}
                          </span>
                          <Show when={target.lastReleaseVersion}>
                            {(ver) => (
                              <span class="font-mono text-[11px] text-ink-faint">v{ver()}</span>
                            )}
                          </Show>
                        </div>

                        <div class="flex flex-none items-center gap-2">
                          <span class="hidden font-mono text-[11px] text-ink-faint md:inline">
                            {target.authMode === "oidc" ? "OIDC" : "OpenBao"} ·{" "}
                            {target.stateBackendMode === "external"
                              ? target.stateBackendUrl
                              : t("desktop.deployTargetsStateGarage")}
                            <Show when={target.lastDeployedAt}>
                              {(at) => ` · ${formatTime(at())}`}
                            </Show>
                          </span>

                          <button
                            type="button"
                            class="inline-flex h-7 cursor-pointer items-center rounded-[6px] border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:bg-code hover:text-ink disabled:opacity-50"
                            disabled={testingId() === target.id}
                            onClick={() => void testTarget(target)}
                          >
                            {testingId() === target.id
                              ? t("desktop.deployTargetsTesting")
                              : t("desktop.deployTargetsTestConnection")}
                          </button>

                          <Show when={canManage()}>
                            <Menu>
                              <MenuTrigger
                                class="inline-grid size-7 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                                aria-label={t("desktop.systemMoreActions")}
                              >
                                <Icon name="more" />
                              </MenuTrigger>
                              <MenuContent align="end" class="w-44">
                                <MenuItem
                                  value="scaffold"
                                  disabled={scaffoldingId() === target.id}
                                  onSelect={() => void scaffoldTarget(target)}
                                >
                                  {scaffoldingId() === target.id
                                    ? t("desktop.deployTargetsScaffolding")
                                    : t("desktop.deployTargetsScaffold")}
                                </MenuItem>
                                <MenuItem value="edit" onSelect={() => openEdit(target)}>
                                  {t("common.edit")}
                                </MenuItem>
                                <MenuItem
                                  value="remove"
                                  class="text-danger"
                                  onSelect={() => void removeTarget(target)}
                                >
                                  {t("common.remove")}
                                </MenuItem>
                              </MenuContent>
                            </Menu>
                          </Show>
                        </div>
                      </div>

                      <Show when={testResult()}>
                        {(res) => (
                          <div
                            class={`flex flex-wrap items-center gap-2 pl-4.5 text-xs ${
                              res().ok ? "text-ink-muted" : "text-danger"
                            }`}
                          >
                            <span>{res().summary}</span>
                            <Show when={res().details.length > 0}>
                              <span class="font-mono text-[10.5px] opacity-75">
                                — {res().details[0]}
                              </span>
                            </Show>
                            <Show when={!res().ok && canManage()}>
                              <button
                                type="button"
                                class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep shadow-none hover:underline"
                                onClick={() => openEdit(target)}
                              >
                                {t("common.edit")} →
                              </button>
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

      {/* Linear-Grade Connect / Edit Target Modal with Visual Provider Picker */}
      <Show when={formOpen()}>
        <div class="fixed inset-0 z-[var(--layer-modal)] grid place-items-center p-4">
          <button
            type="button"
            aria-label={t("common.cancel")}
            tabindex={-1}
            class="fixed inset-0 border-0 bg-[var(--material-backdrop)] [backdrop-filter:var(--backdrop-backdrop)]"
            onClick={() => {
              if (!saving()) setFormOpen(false);
            }}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={
              editingId() ? t("desktop.deployTargetsEditTitle") : t("desktop.deployTargetsNewTitle")
            }
            onKeyDown={(e) => {
              if (e.key === "Escape" && !saving()) setFormOpen(false);
            }}
            class="glass-dialog relative z-10 flex max-h-[min(86dvh,48rem)] w-[min(42rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-[12px] border border-line-strong bg-[rgb(var(--surface-rgb))]/98 shadow-float"
          >
            <header class="flex flex-none items-center justify-between gap-4 border-b border-line-subtle px-5 py-3.5">
              <h2 class="m-0 font-sans text-sm font-semibold tracking-[var(--tracking-tight)] text-ink">
                {editingId()
                  ? t("desktop.deployTargetsEditTitle")
                  : t("desktop.deployTargetsNewTitle")}
              </h2>
              <button
                type="button"
                class="inline-grid size-7 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-ink-muted shadow-none hover:bg-code hover:text-ink [&_svg]:size-3.5"
                aria-label={t("common.cancel")}
                disabled={saving()}
                onClick={() => setFormOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>

            {/* Flat Linear / Vercel Underline Tab Bar — zero accordions */}
            <div
              role="tablist"
              class="flex flex-none items-center gap-5 border-b border-line-subtle px-5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={modalTab() === "connection" ? "true" : "false"}
                data-active={modalTab() === "connection" ? "true" : "false"}
                class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
                onClick={() => setModalTab("connection")}
              >
                <span>{t("desktop.deployTargetsTabConnection")}</span>
                <Show when={modalTab() === "connection"}>
                  <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
                </Show>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={modalTab() === "setup" ? "true" : "false"}
                data-active={modalTab() === "setup" ? "true" : "false"}
                class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
                onClick={() => setModalTab("setup")}
              >
                <span>{t("desktop.deployTargetsTabSetup")}</span>
                <Show when={modalTab() === "setup"}>
                  <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
                </Show>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={modalTab() === "advanced" ? "true" : "false"}
                data-active={modalTab() === "advanced" ? "true" : "false"}
                class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
                onClick={() => setModalTab("advanced")}
              >
                <span>{t("desktop.deployTargetsTabAdvanced")}</span>
                <Show when={modalTab() === "advanced"}>
                  <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
                </Show>
              </button>
            </div>

            <div class="min-h-[340px] flex-1 overflow-y-auto px-5 py-4">
              <Show when={error()}>
                {(msg) => (
                  <div class="mb-3 rounded-[8px] border border-line-danger bg-danger-surface px-3 py-2 text-xs text-danger">
                    {msg()}
                  </div>
                )}
              </Show>

              <form id="deploy-target-form" class="grid gap-4" onSubmit={(e) => void submitForm(e)}>
                {/* Tab 1: Connection — Visual Provider Grid with Official Brand SVGs */}
                <div class={modalTab() === "connection" ? "grid gap-4" : "hidden"}>
                  <div class="grid gap-1.5">
                    <span class="text-xs font-medium text-ink-muted">
                      {t("desktop.deployTargetsFieldProvider")}
                    </span>
                    <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      <For each={PROVIDERS}>
                        {(p) => {
                          const selected = () => provider() === p.value;
                          return (
                            <button
                              type="button"
                              data-selected={selected() ? "true" : "false"}
                              class="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-line-subtle bg-window px-3 py-2.5 text-left shadow-none transition-colors hover:border-line-strong data-[selected=true]:border-ink/50 data-[selected=true]:bg-code/60"
                              onClick={() => {
                                setProvider(p.value);
                                setAuthMode(providerSupportsOidc(p.value) ? "oidc" : "token");
                              }}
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

                  <div class="grid gap-3 sm:grid-cols-2">
                    <label class="grid gap-1">
                      <span class="text-xs font-medium text-ink-muted">
                        {t("desktop.deployTargetsFieldName")}
                      </span>
                      <Input
                        required
                        class="h-8.5 text-xs"
                        placeholder="Production EU"
                        value={name()}
                        onValueChange={setName}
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

                  <div class="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)]">
                    <label class="grid gap-1">
                      <span class="text-xs font-medium text-ink-muted">
                        {t("desktop.deployTargetsFieldAuth")}
                      </span>
                      <ChoiceSelect
                        aria-label={t("desktop.deployTargetsFieldAuth")}
                        class="min-h-8.5 py-1 text-xs"
                        value={authMode()}
                        options={[
                          { value: "oidc", label: "OIDC" },
                          { value: "token", label: "Token / Kubeconfig" },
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
                </div>

                {/* Tab 2: Setup Guide — Syntax-Highlighted Snippet & OIDC Metadata */}
                <Show when={modalTab() === "setup"}>
                  <div class="grid gap-3">
                    <div class="flex items-center gap-2 text-xs font-medium text-ink">
                      <ProviderIcon provider={provider()} size={16} />
                      <span>{setupGuide().title}</span>
                    </div>

                    <Show when={providerSupportsOidc(provider()) && authMode() === "oidc"}>
                      <dl class="m-0 grid gap-1.5 rounded-[8px] border border-line-subtle bg-window px-3.5 py-2.5 font-mono text-[11px]">
                        <div class="flex flex-wrap items-baseline justify-between gap-2">
                          <dt class="text-ink-faint">{t("desktop.deployTargetsOidcIssuer")}</dt>
                          <dd class="m-0 text-ink select-all">
                            {oidcIssuerUrl() || `${window.location.origin}/api/deploy-oidc`}
                          </dd>
                        </div>
                        <div class="flex flex-wrap items-baseline justify-between gap-2">
                          <dt class="text-ink-faint">{t("desktop.deployTargetsOidcSubject")}</dt>
                          <dd class="m-0 text-ink select-all">{expectedOidcSubject()}</dd>
                        </div>
                      </dl>
                      <Show when={!oidcPublicHttpsReady()}>
                        <p class="m-0 text-xs text-ink-muted">
                          {t("desktop.deployTargetsOidcLocalHint")}
                        </p>
                      </Show>
                    </Show>

                    <div class="flex max-h-64 flex-col">
                      <CodeSnippetBlock
                        code={setupGuide().snippet}
                        filePath={setupFileName()}
                        language={setupGuide().language}
                      />
                    </div>
                  </div>
                </Show>

                {/* Tab 3: Advanced — Write-Only Runtime Secrets, Pulumi Paths & Custom State Backend */}
                <div class={modalTab() === "advanced" ? "grid gap-4" : "hidden"}>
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
                    <For each={secretRows()}>
                      {(row, idx) => (
                        <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
                          <Input
                            class="h-8 font-mono text-xs"
                            placeholder="DATABASE_URL"
                            value={row.name}
                            onValueChange={(val) =>
                              setSecretRows((prev) =>
                                prev.map((item, i) =>
                                  i === idx() ? { ...item, name: val } : item,
                                ),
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
                                prev.map((item, i) =>
                                  i === idx() ? { ...item, value: val } : item,
                                ),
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
            </div>

            <footer class="flex flex-none items-center justify-end gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-5 py-3">
              <Button
                type="button"
                class="quiet-button h-8 px-3 text-xs"
                disabled={saving()}
                onClick={() => setFormOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                form="deploy-target-form"
                class="primary-button h-8 px-3.5 text-xs"
                disabled={saving() || !name().trim()}
              >
                {saving() ? t("common.saving") : t("desktop.deployTargetsSave")}
              </Button>
            </footer>
          </div>
        </div>
      </Show>
    </div>
  );
}
