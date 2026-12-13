import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import {
  codingReasoningInput,
  type ModelConnectionView,
  type ModelProbeResult,
  type ModelProvider,
  type ModelSettingsView,
  modelProvider,
  type PlanningReasoning,
  planningReasoningInput,
} from "#domain/models";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { FreshAuthentication } from "../../platform/access/fresh-authentication";
import {
  adoptDeploymentModelConnection,
  getModelConnections,
  saveModelConnection,
  selectModelRole,
} from "../../platform/server-functions/agents";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import {
  availableModelsForRole,
  type Catalogue,
  type ConnectionDraft,
  connectionLabel,
  describeRoleAccessStatus,
  formatConnectionSaveError,
  initialRoleDraft,
  isFreshAuthRequiredError,
  type ModelRole,
  modelProbeExplanation,
  type RoleDraftState,
  type RoleSelection,
  upsertCatalogueConnection,
} from "./connection-state";

function ModelField(props: { for: string; label: string; children: JSX.Element }) {
  return (
    <div class="model-role grid gap-1.5 border-t-0 py-0">
      <label for={props.for} class="grid gap-1 text-xs font-medium text-ink-muted">
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

function ModelConnectionCredentials(props: {
  active?: boolean;
  data: Catalogue;
  draft: ConnectionDraft | null;
  saving: boolean;
  savedNotice: boolean;
  fresh: boolean;
  reauthKey: number;
  saveError?: string;
  disabled: boolean;
  onFresh(fresh: boolean): void;
  onAdd(): void;
  onEdit(connection: ModelConnectionView): void;
  onCancel(): void;
  onPatch(patch: Partial<{ provider: ModelProvider; apiKey: string; endpoint: string }>): void;
  onSubmit(event: SubmitEvent): void;
}) {
  const locked = () => props.disabled || props.saving;
  const configuredConnections = () => props.data.connections.filter((entry) => entry.configured);

  return (
    <SettingsCard
      title={t("settingsCore.modelsApiConnectionsTitle")}
      description={t("settingsCore.modelsApiConnectionsDescription")}
      class="model-credentials pt-0"
      ariaLabel={t("settingsCore.modelsApiConnectionsTitle")}
      footerHint={
        <Show when={!props.draft && props.savedNotice}>
          <span role="status">{t("settingsCore.modelsConnectionSavedNotice")}</span>
        </Show>
      }
      footer={
        <Show when={!props.draft}>
          <button type="button" class="quiet-button" disabled={locked()} onClick={props.onAdd}>
            {t("settingsCore.modelsAddConnection")}
          </button>
        </Show>
      }
    >
      <Show
        when={configuredConnections().length}
        fallback={
          <Show when={!props.draft}>
            <p class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
              {t("settingsCore.modelsNoConnections")}
            </p>
          </Show>
        }
      >
        <div class="settings-rows">
          <For each={configuredConnections()}>
            {(entry) => (
              <div class="settings-row model-credential-row">
                <div class="settings-row-copy gap-1 [overflow-wrap:anywhere]">
                  <strong>{connectionLabel(entry)}</strong>
                  <small class="text-ink-muted">
                    {t("settingsCore.modelsEncryptedVersion", { version: entry.version })}
                  </small>
                </div>
                <div class="settings-row-control">
                  <button
                    type="button"
                    class="quiet-button shrink-0"
                    disabled={locked()}
                    aria-label={t("settingsCore.modelsUpdateKeyForAria", {
                      connection: connectionLabel(entry),
                    })}
                    onClick={() => props.onEdit(entry)}
                  >
                    {t("settingsCore.modelsUpdateKey")}
                  </button>
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={props.active !== false ? props.draft : null}>
        {(form) => (
          <div class="mt-3 grid gap-3 [&>.access-reauth]:rounded-md [&>.access-reauth]:border [&>.access-reauth]:border-line-subtle [&>.access-reauth]:bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] [&>.access-reauth]:p-4">
            <Show when={props.reauthKey} keyed>
              {(_key) => (
                <FreshAuthentication active={props.active !== false} onFresh={props.onFresh} />
              )}
            </Show>
            <form
              class="model-credential-form grid grid-cols-[minmax(0,1fr)] gap-3 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4"
              onSubmit={props.onSubmit}
            >
              <div class="flex items-baseline justify-between gap-2">
                <strong class="text-sm font-semibold text-ink">
                  {t(
                    form().target
                      ? "settingsCore.modelsUpdateConnectionKeyTitle"
                      : "settingsCore.modelsAddConnection",
                  )}
                </strong>
                <Show when={form().target}>
                  {(entry) => (
                    <small class="text-xs text-ink-muted">
                      {t("settingsCore.modelsReplacingKeyNote", {
                        connection: connectionLabel(entry()),
                      })}
                    </small>
                  )}
                </Show>
              </div>
              <div class="grid grid-cols-[minmax(9rem,0.45fr)_minmax(0,1fr)] gap-3 max-[640px]:grid-cols-1">
                <ModelField for="connection-provider" label={t("settingsCore.modelsProviderLabel")}>
                  <ChoiceSelect
                    id="connection-provider"
                    class="w-full"
                    value={form().provider}
                    disabled={locked() || Boolean(form().target)}
                    options={props.data.providers.map((entry) => ({
                      value: entry.provider,
                      label: entry.label,
                    }))}
                    onChange={(value) => props.onPatch({ provider: modelProvider.parse(value) })}
                  />
                </ModelField>
                <ModelField for="connection-key" label={t("settingsCore.modelsApiKeyLabel")}>
                  <Input
                    id="connection-key"
                    class="w-full"
                    type="password"
                    autocomplete="new-password"
                    spellcheck={false}
                    value={form().apiKey}
                    disabled={locked()}
                    placeholder={t(
                      form().target
                        ? "settingsCore.modelsReplacementKeyPlaceholder"
                        : "settingsCore.modelsApiKeyPlaceholder",
                    )}
                    onValueChange={(apiKey) => props.onPatch({ apiKey })}
                  />
                </ModelField>
              </div>
              <ModelField for="connection-endpoint" label={t("settingsCore.modelsEndpointLabel")}>
                <Input
                  id="connection-endpoint"
                  class="w-full"
                  type="url"
                  value={form().endpoint}
                  disabled={locked()}
                  placeholder={t("settingsCore.modelsEndpointPlaceholder")}
                  onValueChange={(endpoint) => props.onPatch({ endpoint })}
                />
                <small class="text-xs text-ink-muted">{t("settingsCore.modelsEndpointHint")}</small>
              </ModelField>
              <Show when={props.saveError}>
                <p role="alert" class="model-settings-error m-0 text-sm text-danger">
                  {props.saveError}
                </p>
              </Show>
              <footer class="model-settings-actions flex flex-wrap items-center justify-end gap-2 border-t border-line-subtle pt-2">
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.saving}
                  onClick={props.onCancel}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  class="primary-button"
                  disabled={locked() || !props.fresh || !form().apiKey.trim()}
                >
                  {t(props.saving ? "common.saving" : "common.saveConnection")}
                </button>
              </footer>
            </form>
          </div>
        )}
      </Show>
    </SettingsCard>
  );
}

export function ModelConnectionSettings(props: {
  active?: boolean;
  settings: ModelSettingsView | undefined;
  settingsError?: string | undefined;
  disabled: boolean;
  onChange: () => Promise<void>;
  onBusy: (value: boolean) => void;
}) {
  const connectionsQuery = createLiveQuery<Catalogue, "connections">({
    scope: () => "connections",
    readSource: () => null,
    fetch: (_scope, signal) =>
      serverCall(getModelConnections({ data: [], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.modelsLoadConnectionsFailed"),
    staleCacheKey: () => "models:connections",
  });
  const data = connectionsQuery.data;
  const [draft, setDraft] = createSignal<ConnectionDraft | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [savedNotice, setSavedNotice] = createSignal(false);
  const [probing, setProbing] = createSignal<{ role: ModelRole; abort: AbortController } | null>(
    null,
  );
  const [actionError, setActionError] = createSignal("");
  const [fresh, setFresh] = createSignal(true);
  const [reauthKey, setReauthKey] = createSignal(1);
  const [needsFreshAuth, setNeedsFreshAuth] = createSignal(false);
  const [resetDrafts, setResetDrafts] = createSignal(0);
  let disposed = false;

  const error = () => actionError() || connectionsQuery.error();
  const disabled = () => props.disabled || saving() || probing() !== null;
  const syncBusy = (nextSaving = saving(), nextProbing = probing()) =>
    props.onBusy(nextSaving || nextProbing !== null);

  let wasActive = untrack(() => props.active !== false);
  createEffect(
    () => props.active !== false,
    (active) => {
      const reopened = active && !wasActive;
      wasActive = active;
      if (reopened && untrack(() => data() && !draft() && !probing())) {
        void connectionsQuery.reload();
      }
    },
  );
  createEffect(
    () => Boolean(props.settings),
    (hasSettings) => {
      if (hasSettings && untrack(() => !data() && Boolean(connectionsQuery.error()))) {
        void connectionsQuery.reload();
      }
    },
  );

  onCleanup(() => {
    disposed = true;
    probing()?.abort.abort();
    setDraft(null);
  });

  function beginEdit(target?: ModelConnectionView) {
    setDraft({
      target,
      provider: target?.provider ?? "openai",
      apiKey: "",
      endpoint: target?.endpoint ?? "",
    });
    setSavedNotice(false);
    setFresh(true);
    setNeedsFreshAuth(false);
    setActionError("");
  }

  async function saveConnection(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    if (disabled() || !current) return;
    setActionError("");
    setNeedsFreshAuth(false);
    setSaving(true);
    syncBusy(true, probing());
    try {
      await serverCall(
        saveModelConnection({
          data: [
            {
              commandID: crypto.randomUUID(),
              connectionID: current.target?.connectionID ?? crypto.randomUUID(),
              version: current.target?.version ?? 0,
              provider: current.provider,
              endpoint: current.endpoint.trim() || null,
              apiKey: current.apiKey,
            },
          ],
        }),
      );
      if (disposed) return;
      await connectionsQuery.reload();
      if (disposed) return;
      setDraft(null);
      setSavedNotice(true);
    } catch (cause) {
      if (disposed) return;
      if (isFreshAuthRequiredError(cause)) {
        setFresh(false);
        setNeedsFreshAuth(true);
        setReauthKey((value) => value + 1);
      }
      setActionError(formatConnectionSaveError(cause));
    } finally {
      if (!disposed) {
        setSaving(false);
        syncBusy(false, probing());
      }
    }
  }

  async function ensureConnection(
    connectionID: string,
    signal: AbortSignal,
  ): Promise<ModelConnectionView> {
    const existing = data()?.connections.find(
      (entry) => entry.connectionID === connectionID && entry.configured,
    );
    if (existing) return existing;
    const deployment = data()?.deployment.find(
      (entry) => entry.connectionID === connectionID && entry.configured,
    );
    if (!deployment) throw new Error(t("settingsCore.modelsChooseSavedConnectionError"));
    const version =
      data()?.connections.find((entry) => entry.connectionID === deployment.connectionID)
        ?.version ?? 0;
    const adopted = await serverCall(
      adoptDeploymentModelConnection({
        signal,
        data: [{ commandID: crypto.randomUUID(), role: deployment.role, version }],
      }),
    );
    if (!disposed) connectionsQuery.mutate(upsertCatalogueConnection(untrack(data), adopted));
    return adopted;
  }

  async function selectRole(
    role: ModelRole,
    selection: RoleSelection,
  ): Promise<ModelProbeResult | undefined> {
    const settings = props.settings;
    if (disabled() || !settings) return undefined;
    setActionError("");
    const abort = new AbortController();
    const activeProbe = { role, abort };
    setProbing(activeProbe);
    syncBusy(saving(), activeProbe);
    try {
      const selected = await ensureConnection(selection.connectionID, abort.signal);
      const result = await serverCall(
        selectModelRole({
          signal: abort.signal,
          data: [
            {
              commandID: crypto.randomUUID(),
              settingsVersion: settings.version,
              connectionID: selected.connectionID,
              version: selected.version,
              role,
              modelId: selection.modelId,
              confirmInference: true as const,
              ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
            },
          ],
        }),
      );
      if (!disposed) {
        await Promise.all([connectionsQuery.reload(), props.onChange()]);
        return result;
      }
    } catch (cause) {
      if (!disposed)
        setActionError(
          abort.signal.aborted
            ? t("settingsCore.modelsCheckStoppedError")
            : cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("settingsCore.modelsCheckFailed"),
        );
    } finally {
      if (!disposed) {
        setProbing(null);
        syncBusy(saving(), null);
      }
    }
    return undefined;
  }

  const ready = createMemo(() =>
    data() && props.settings ? { data: data() as Catalogue, settings: props.settings } : undefined,
  );

  return (
    <section
      class="model-provider-setup mb-0 grid max-w-[var(--settings-canvas-max,52rem)] gap-4 [&_h3]:m-0 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-ink [&_input:not([type='checkbox'])]:w-full"
      aria-label={t("settingsCore.modelsKabiroAria")}
    >
      <Show
        when={ready()}
        fallback={
          <Show when={!error() && !props.settingsError}>
            <SettingsCardSkeleton
              rows={3}
              hasFooter
              label={
                props.settings ? t("common.loadingConnections") : t("settingsCore.modelsLoading")
              }
            />
          </Show>
        }
      >
        {(current) => (
          <>
            <div class="model-defaults grid rounded-md border border-line-subtle bg-card shadow-card [&>.model-default-row+.model-default-row]:border-t [&>.model-default-row+.model-default-row]:border-line-subtle">
              <For each={["planning", "build"] as const}>
                {(role) => (
                  <ModelRoleSettingsCard
                    role={role}
                    data={current().data}
                    settings={current().settings}
                    disabled={disabled()}
                    checking={probing()?.role === role}
                    resetDrafts={resetDrafts()}
                    onSave={(selection) => selectRole(role, selection)}
                    onStop={() => probing()?.abort.abort()}
                  />
                )}
              </For>
            </div>
            <p class="model-settings-note model-default-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
              {t("settingsCore.modelsDefaultsNote")}
            </p>
            <ModelConnectionCredentials
              active={props.active !== false}
              data={current().data}
              draft={draft()}
              saving={saving()}
              savedNotice={savedNotice()}
              fresh={fresh()}
              reauthKey={reauthKey()}
              saveError={draft() ? error() : ""}
              disabled={disabled()}
              onFresh={(nextFresh) => {
                setFresh(nextFresh);
                if (nextFresh && needsFreshAuth()) {
                  setNeedsFreshAuth(false);
                  setActionError("");
                }
              }}
              onAdd={() => beginEdit()}
              onEdit={beginEdit}
              onCancel={() => {
                setActionError("");
                setNeedsFreshAuth(false);
                setDraft(null);
              }}
              onPatch={(patch) => setDraft((cur) => (cur ? { ...cur, ...patch } : cur))}
              onSubmit={(event) => void saveConnection(event)}
            />
          </>
        )}
      </Show>
      <Show when={error() && !draft() && (props.settings || !props.settingsError)}>
        <div class="model-settings-error mt-4 text-sm text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={disabled()}
            onClick={() => {
              setActionError("");
              void Promise.all([connectionsQuery.reload(), props.onChange()]).then(() => {
                if (!disposed && !connectionsQuery.error()) setResetDrafts((v) => v + 1);
              });
            }}
          >
            {t("settingsCore.reloadSettings")}
          </button>
        </div>
      </Show>
    </section>
  );
}

const reasoningLabelKeys: Record<PlanningReasoning, TranslationKey> = {
  low: "common.low",
  medium: "common.medium",
  high: "common.high",
  xhigh: "settingsCore.modelsReasoningXhigh",
  max: "settingsCore.modelsReasoningMax",
};

function ModelRoleSettingsCard(props: {
  role: ModelRole;
  data: Catalogue;
  settings: ModelSettingsView;
  disabled: boolean;
  checking: boolean;
  resetDrafts: number;
  onSave: (selection: RoleSelection) => Promise<ModelProbeResult | undefined>;
  onStop: () => void;
}) {
  const [draft, setDraft] = createSignal<RoleDraftState>(
    untrack(() => initialRoleDraft(props.data, props.settings, props.role)),
  );
  let lastReset = untrack(() => props.resetDrafts);

  const label = () =>
    props.role === "build" ? t("common.coding") : t("settingsCore.modelsRolePlanningKnowledge");
  const active = () => props.data.roles.find((entry) => entry.role === props.role);
  const deployment = () =>
    props.data.deployment.find((entry) => entry.role === props.role && entry.configured);
  const connection = () =>
    props.data.connections.find((entry) => entry.connectionID === draft().connectionID) ??
    props.data.deployment.find(
      (entry) => entry.connectionID === draft().connectionID && entry.configured,
    );
  const models = () =>
    availableModelsForRole({
      data: props.data,
      role: props.role,
      model: draft().model,
      provider: connection()?.provider,
    });
  const connectionOptions = () => [
    { value: "", label: t("settingsCore.modelsChooseConnection") },
    ...props.data.connections
      .filter((entry) => entry.configured)
      .map((entry) => ({ value: entry.connectionID, label: connectionLabel(entry) })),
    ...props.data.deployment
      .filter(
        (entry) =>
          entry.configured &&
          !props.data.connections.some(
            (saved) => saved.connectionID === entry.connectionID && saved.configured,
          ),
      )
      .map((entry) => ({
        value: entry.connectionID,
        label: t("settingsCore.modelsDeploymentOption", { connection: connectionLabel(entry) }),
      })),
  ];

  createChangeEffect(
    () => ({
      data: props.data,
      settings: props.settings,
      reset: props.resetDrafts,
      role: props.role,
    }),
    ({ data, settings, reset, role }) => {
      if (untrack(draft).dirty && lastReset === reset) return;
      lastReset = reset;
      setDraft(initialRoleDraft(data, settings, role));
    },
  );

  const updateDraft = (patch: Partial<RoleDraftState>) =>
    setDraft((current) => ({ ...current, ...patch, dirty: true, result: undefined }));
  const supportsReasoning = () => connection()?.provider === "openai";
  const reasoningOptions = () =>
    props.role === "planning" ? planningReasoningInput.options : codingReasoningInput.options;
  const needsPrimaryAction = () =>
    draft().dirty || props.checking || active()?.check?.result?.status !== "ready";

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    const checked = await props.onSave({
      connectionID: current.connectionID,
      modelId: current.model.trim(),
      ...(supportsReasoning() ? { reasoningEffort: current.reasoning } : {}),
    });
    if (!checked) return;
    setDraft((state) => ({
      ...state,
      result: checked,
      ...(checked.status === "ready"
        ? { dirty: false, custom: false, model: checked.modelId }
        : {}),
    }));
  }

  return (
    <section
      class="model-default-row grid min-w-0 grid-cols-[minmax(10rem,0.42fr)_minmax(0,1fr)] items-start gap-x-5 gap-y-3 px-4 py-3 max-[720px]:grid-cols-[minmax(0,1fr)] max-[720px]:gap-3"
      aria-label={label()}
    >
      <header class="grid gap-1 pt-0.5">
        <h3 class="m-0 text-sm font-semibold text-ink">{label()}</h3>
        <p class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
          {t(
            props.role === "build"
              ? "settingsCore.modelsRoleCodingDescription"
              : "settingsCore.modelsRolePlanningDescription",
          )}
        </p>
        <small
          class={`text-xs ${!props.checking && active()?.check?.result?.status === "ready" ? "font-medium text-success" : "text-ink-muted"}`}
        >
          {describeRoleAccessStatus({
            checking: props.checking,
            active: active(),
            deploymentConfigured: Boolean(deployment()),
            endpoint: connection()?.endpoint,
          })}
        </small>
      </header>
      <form class="grid grid-cols-[minmax(0,1fr)] gap-3" onSubmit={(event) => void save(event)}>
        <div
          class={`model-choice-row grid min-w-0 gap-3 ${
            supportsReasoning()
              ? "with-reasoning grid-cols-[repeat(2,minmax(0,1fr))_minmax(6.5rem,0.6fr)]"
              : "grid-cols-[repeat(2,minmax(0,1fr))]"
          } max-[720px]:grid-cols-[minmax(0,1fr)]`}
        >
          <ModelField
            for={`${props.role}-connection`}
            label={t("settingsCore.modelsConnectionLabel")}
          >
            <ChoiceSelect
              id={`${props.role}-connection`}
              class="w-full"
              value={draft().connectionID}
              disabled={props.disabled}
              options={connectionOptions()}
              onChange={(value) => updateDraft({ connectionID: value, model: "", custom: false })}
            />
          </ModelField>
          <ModelField for={`${props.role}-model`} label={t("common.model")}>
            <ChoiceSelect
              id={`${props.role}-model`}
              class="w-full"
              value={draft().custom ? "__custom" : draft().model}
              disabled={props.disabled || !connection()}
              options={[
                { value: "", label: t("settingsCore.modelsChooseModel") },
                ...models().map((id) => ({ value: id, label: id })),
                { value: "__custom", label: t("settingsCore.modelsOtherModelOption") },
              ]}
              onChange={(value) =>
                updateDraft({
                  custom: value === "__custom",
                  model: value === "__custom" ? "" : value,
                })
              }
            />
          </ModelField>
          <Show when={supportsReasoning()}>
            <ModelField
              for={`${props.role}-reasoning`}
              label={t("settingsCore.modelsReasoningLabel")}
            >
              <ChoiceSelect
                id={`${props.role}-reasoning`}
                class="w-full"
                value={draft().reasoning}
                disabled={props.disabled}
                options={reasoningOptions().map((value) => ({
                  value,
                  label: t(reasoningLabelKeys[value]),
                }))}
                onChange={(value) =>
                  updateDraft({
                    reasoning:
                      props.role === "planning"
                        ? planningReasoningInput.parse(value)
                        : codingReasoningInput.parse(value),
                  })
                }
              />
            </ModelField>
          </Show>
        </div>
        <Show when={draft().custom}>
          <ModelField
            for={`${props.role}-custom-model`}
            label={t("settingsCore.modelsCustomModelLabel")}
          >
            <Input
              id={`${props.role}-custom-model`}
              class="w-full"
              value={draft().model}
              disabled={props.disabled}
              required
              placeholder={t("settingsCore.modelsCustomModelPlaceholder")}
              onValueChange={(model) => updateDraft({ model })}
            />
          </ModelField>
        </Show>
        <footer class="model-role-footer flex items-center justify-end gap-3">
          <div class="model-role-actions flex shrink-0 items-center gap-2">
            <Show when={props.checking}>
              <button type="button" class="quiet-button" onClick={props.onStop}>
                {t("settingsCore.modelsStopCheck")}
              </button>
            </Show>
            <button
              type="submit"
              class={needsPrimaryAction() ? "primary-button" : "quiet-button text-xs!"}
              disabled={props.disabled || !connection() || !draft().model.trim()}
            >
              {t(
                props.checking
                  ? "settingsCore.modelsChecking"
                  : needsPrimaryAction()
                    ? "settingsCore.modelsSaveAndCheck"
                    : "settingsCore.modelsReCheck",
              )}
            </button>
          </div>
        </footer>
        <Show when={draft().result}>
          {(checked) => (
            <p
              role="status"
              class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted"
            >
              {checked().status === "ready"
                ? t("settingsCore.modelsSavedAccessChecked")
                : t("settingsCore.modelsNotSavedProbe", {
                    explanation: modelProbeExplanation(checked().status, connection()?.endpoint),
                  })}
            </p>
          )}
        </Show>
      </form>
    </section>
  );
}
