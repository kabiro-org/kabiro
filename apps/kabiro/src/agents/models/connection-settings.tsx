import { createMemo, createStore, For, onCleanup, onSettled, Show, untrack } from "solid-js";
import {
  codingReasoningInput,
  type ModelConnectionView,
  type ModelProbeResult,
  type ModelSettingsView,
  modelProvider,
  type PlanningReasoning,
  planningReasoningInput,
} from "#domain/models";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  createSettingsDraftStore,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { FreshAuthentication } from "../../platform/access/fresh-authentication";
import {
  adoptDeploymentModelConnection,
  getModelConnections,
  saveModelConnection,
  selectModelRole,
} from "../../platform/server-functions/agents";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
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

const REASONING_LABELS: Record<PlanningReasoning, TranslationKey> = {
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
  const baseline = createMemo(() => initialRoleDraft(props.data, props.settings, props.role));
  const form = createSettingsDraftStore({
    scope: () => [props.resetDrafts, props.role] as const,
    source: baseline,
    toDraft: (value) =>
      value ? { ...value } : initialRoleDraft(props.data, props.settings, props.role),
    isDirty: (draft) => draft.dirty,
  });
  const label = () =>
    props.role === "build" ? t("common.coding") : t("settingsCore.modelsRolePlanningKnowledge");
  const active = () => props.data.roles.find((entry) => entry.role === props.role);
  const deployment = () =>
    props.data.deployment.find((entry) => entry.role === props.role && entry.configured);
  const connection = () =>
    props.data.connections.find((entry) => entry.connectionID === form.draft.connectionID) ??
    props.data.deployment.find(
      (entry) => entry.connectionID === form.draft.connectionID && entry.configured,
    );
  const models = () =>
    availableModelsForRole({
      data: props.data,
      role: props.role,
      model: form.draft.model,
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
            (s) => s.connectionID === entry.connectionID && s.configured,
          ),
      )
      .map((entry) => ({
        value: entry.connectionID,
        label: t("settingsCore.modelsDeploymentOption", { connection: connectionLabel(entry) }),
      })),
  ];
  const updateDraft = (patch: Partial<RoleDraftState>) =>
    form.patch({ ...patch, dirty: true, result: undefined });
  const supportsReasoning = () => connection()?.provider === "openai";
  const needsPrimary = () =>
    form.draft.dirty || props.checking || active()?.check?.result?.status !== "ready";

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const cur = form.draft;
    const checked = await props.onSave({
      connectionID: cur.connectionID,
      modelId: cur.model.trim(),
      ...(supportsReasoning() ? { reasoningEffort: cur.reasoning } : {}),
    });
    if (!checked) return;
    form.patch({
      result: checked,
      ...(checked.status === "ready"
        ? { dirty: false, custom: false, model: checked.modelId }
        : {}),
    });
  }

  return (
    <section
      class="model-default-row grid min-w-0 grid-cols-[minmax(10rem,0.42fr)_minmax(0,1fr)] items-start gap-x-5 gap-y-3 px-4 py-3 max-[720px]:grid-cols-1"
      aria-label={label()}
    >
      <header class="grid gap-1">
        <h3 class="m-0 text-sm font-semibold text-ink">{label()}</h3>
        <p class="m-0 text-xs text-ink-muted">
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
      <form class="grid gap-3" onSubmit={(e) => void save(e)}>
        <div
          class={`grid min-w-0 gap-3 ${supportsReasoning() ? "grid-cols-[1fr_1fr_0.6fr]" : "grid-cols-2"} max-[720px]:grid-cols-1`}
        >
          <SettingsField
            for={`${props.role}-connection`}
            label={t("settingsCore.modelsConnectionLabel")}
          >
            <ChoiceSelect
              id={`${props.role}-connection`}
              class="w-full"
              value={form.draft.connectionID}
              disabled={props.disabled}
              options={connectionOptions()}
              onChange={(value) => updateDraft({ connectionID: value, model: "", custom: false })}
            />
          </SettingsField>
          <SettingsField for={`${props.role}-model`} label={t("common.model")}>
            <ChoiceSelect
              id={`${props.role}-model`}
              class="w-full"
              value={form.draft.custom ? "__custom" : form.draft.model}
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
          </SettingsField>
          <Show when={supportsReasoning()}>
            <SettingsField
              for={`${props.role}-reasoning`}
              label={t("settingsCore.modelsReasoningLabel")}
            >
              <ChoiceSelect
                id={`${props.role}-reasoning`}
                class="w-full"
                value={form.draft.reasoning}
                disabled={props.disabled}
                options={(props.role === "planning"
                  ? planningReasoningInput.options
                  : codingReasoningInput.options
                ).map((value) => ({ value, label: t(REASONING_LABELS[value]) }))}
                onChange={(value) =>
                  updateDraft({
                    reasoning:
                      props.role === "planning"
                        ? planningReasoningInput.parse(value)
                        : codingReasoningInput.parse(value),
                  })
                }
              />
            </SettingsField>
          </Show>
        </div>
        <Show when={form.draft.custom}>
          <SettingsField
            for={`${props.role}-custom-model`}
            label={t("settingsCore.modelsCustomModelLabel")}
          >
            <Input
              id={`${props.role}-custom-model`}
              class="w-full"
              value={form.draft.model}
              disabled={props.disabled}
              required
              placeholder={t("settingsCore.modelsCustomModelPlaceholder")}
              onValueChange={(model) => updateDraft({ model })}
            />
          </SettingsField>
        </Show>
        <footer class="flex items-center justify-end gap-2">
          <Show when={props.checking}>
            <button type="button" class="quiet-button" onClick={props.onStop}>
              {t("settingsCore.modelsStopCheck")}
            </button>
          </Show>
          <button
            type="submit"
            class={needsPrimary() ? "primary-button" : "quiet-button text-xs!"}
            disabled={props.disabled || !connection() || !form.draft.model.trim()}
          >
            {t(
              props.checking
                ? "settingsCore.modelsChecking"
                : needsPrimary()
                  ? "settingsCore.modelsSaveAndCheck"
                  : "settingsCore.modelsReCheck",
            )}
          </button>
        </footer>
        <Show when={form.draft.result}>
          {(checked) => (
            <p role="status" class="m-0 text-xs text-ink-muted">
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

export function ModelConnectionSettings(props: {
  active?: boolean;
  settings: ModelSettingsView | undefined;
  settingsError?: string | undefined;
  disabled: boolean;
  onChange: () => Promise<void>;
  onBusyAccessor: (accessor: (() => boolean) | undefined) => void;
}) {
  const connectionsQuery = createLiveQuery<Catalogue, "connections">({
    scope: () => "connections",
    readSource: () => null,
    fetch: (_scope, signal) => getModelConnections({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.modelsLoadConnectionsFailed"),
    staleCacheKey: () => "models:connections",
  });
  const data = connectionsQuery.data;
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsCheckFailed") });
  const [state, setState] = createStore<{
    draft: ConnectionDraft | null;
    probing: { role: ModelRole; abort: AbortController } | null;
    fresh: boolean;
    reauthKey: number;
    needsFreshAuth: boolean;
    resetDrafts: number;
  }>({
    draft: null,
    probing: null,
    fresh: true,
    reauthKey: 1,
    needsFreshAuth: false,
    resetDrafts: 0,
  });
  const patchState = (partial: Partial<typeof state>) =>
    setState((s) => {
      Object.assign(s, partial);
    });
  const error = () => action.error() || connectionsQuery.error();
  const isBusy = createMemo(() => action.busy() || state.probing !== null);
  const disabled = () => props.disabled || isBusy();

  onSettled(() => {
    props.onBusyAccessor(isBusy);
    return () => props.onBusyAccessor(undefined);
  });
  onCleanup(() => {
    state.probing?.abort.abort();
    patchState({ draft: null });
  });

  function beginEdit(target?: ModelConnectionView) {
    patchState({
      draft: {
        target,
        provider: target?.provider ?? "openai",
        apiKey: "",
        endpoint: target?.endpoint ?? "",
      },
      fresh: true,
      needsFreshAuth: false,
    });
    action.reset();
  }

  async function saveConnection(event: SubmitEvent) {
    event.preventDefault();
    const cur = state.draft;
    if (disabled() || !cur) return;
    patchState({ needsFreshAuth: false });
    const res = await action.run(
      async () => {
        await saveModelConnection({
          data: [
            {
              commandID: crypto.randomUUID(),
              connectionID: cur.target?.connectionID ?? crypto.randomUUID(),
              version: cur.target?.version ?? 0,
              provider: cur.provider,
              endpoint: cur.endpoint.trim() || null,
              apiKey: cur.apiKey,
            },
          ],
        });
        if (!action.disposed()) await connectionsQuery.reload();
      },
      {
        notice: "saved",
        onError(cause) {
          if (isFreshAuthRequiredError(cause)) {
            setState((s) => {
              s.fresh = false;
              s.needsFreshAuth = true;
              s.reauthKey += 1;
            });
          }
          action.setError(formatConnectionSaveError(cause));
        },
      },
    );
    if (res.ok && !action.disposed()) patchState({ draft: null });
  }

  async function ensureConnection(connectionID: string, signal: AbortSignal) {
    const existing = data()?.connections.find(
      (e) => e.connectionID === connectionID && e.configured,
    );
    if (existing) return existing;
    const dep = data()?.deployment.find((e) => e.connectionID === connectionID && e.configured);
    if (!dep) throw new Error(t("settingsCore.modelsChooseSavedConnectionError"));
    const adopted = await adoptDeploymentModelConnection({
      signal,
      data: [{ commandID: crypto.randomUUID(), role: dep.role, version: 0 }],
    });
    if (!action.disposed())
      connectionsQuery.mutate(upsertCatalogueConnection(untrack(data), adopted));
    return adopted;
  }

  async function selectRole(role: ModelRole, selection: RoleSelection) {
    const settings = props.settings;
    if (disabled() || !settings) return undefined;
    action.clearError();
    const abort = new AbortController();
    patchState({ probing: { role, abort } });
    try {
      const selected = await ensureConnection(selection.connectionID, abort.signal);
      const result = await selectModelRole({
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
      });
      if (!action.disposed()) {
        await Promise.all([connectionsQuery.reload(), props.onChange()]);
        return result;
      }
    } catch (cause) {
      action.setError(
        abort.signal.aborted
          ? t("settingsCore.modelsCheckStoppedError")
          : cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.modelsCheckFailed"),
      );
    } finally {
      if (!action.disposed()) patchState({ probing: null });
    }
    return undefined;
  }

  const ready = createMemo(() =>
    data() && props.settings ? { data: data() as Catalogue, settings: props.settings } : undefined,
  );

  return (
    <section
      class="model-provider-setup grid max-w-[var(--settings-canvas-max,52rem)] gap-4"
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
            <div class="model-defaults grid divide-y divide-line-subtle rounded-md border border-line-subtle bg-card shadow-card">
              <For each={["planning", "build"] as const}>
                {(role) => (
                  <ModelRoleSettingsCard
                    role={role}
                    data={current().data}
                    settings={current().settings}
                    disabled={disabled()}
                    checking={state.probing?.role === role}
                    resetDrafts={state.resetDrafts}
                    onSave={(sel) => selectRole(role, sel)}
                    onStop={() => state.probing?.abort.abort()}
                  />
                )}
              </For>
            </div>
            <SettingsCard
              title={t("settingsCore.modelsApiConnectionsTitle")}
              description={t("settingsCore.modelsApiConnectionsDescription")}
              class="model-credentials pt-0"
              footerHint={
                <Show when={!state.draft && action.notice()}>
                  <span role="status">{t("settingsCore.modelsConnectionSavedNotice")}</span>
                </Show>
              }
              footer={
                <Show when={!state.draft}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={disabled()}
                    onClick={() => beginEdit()}
                  >
                    {t("settingsCore.modelsAddConnection")}
                  </button>
                </Show>
              }
            >
              <div class="settings-rows">
                <For
                  each={current().data.connections.filter((e) => e.configured)}
                  fallback={
                    <Show when={!state.draft}>
                      <p class="m-0 text-xs text-ink-muted">
                        {t("settingsCore.modelsNoConnections")}
                      </p>
                    </Show>
                  }
                >
                  {(entry) => (
                    <div class="settings-row">
                      <div class="settings-row-copy">
                        <strong>{connectionLabel(entry)}</strong>
                      </div>
                      <div class="settings-row-control">
                        <button
                          type="button"
                          class="quiet-button"
                          disabled={disabled()}
                          onClick={() => beginEdit(entry)}
                        >
                          {t("settingsCore.modelsUpdateKey")}
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
              <Show when={props.active !== false ? state.draft : null}>
                {(form) => (
                  <div class="mt-3 grid gap-3">
                    <Show when={state.reauthKey} keyed>
                      {(_key) => (
                        <FreshAuthentication
                          active={props.active !== false}
                          onFresh={(nextFresh) => {
                            patchState({ fresh: nextFresh });
                            if (nextFresh && state.needsFreshAuth) {
                              patchState({ needsFreshAuth: false });
                              action.clearError();
                            }
                          }}
                        />
                      )}
                    </Show>
                    <form
                      class="grid gap-3 rounded-md border border-line-subtle p-4"
                      onSubmit={(e) => void saveConnection(e)}
                    >
                      <div class="grid grid-cols-[minmax(9rem,0.45fr)_1fr] gap-3 max-[640px]:grid-cols-1">
                        <SettingsField
                          for="connection-provider"
                          label={t("settingsCore.modelsProviderLabel")}
                        >
                          <ChoiceSelect
                            id="connection-provider"
                            class="w-full"
                            value={form().provider}
                            disabled={disabled() || Boolean(form().target)}
                            options={current().data.providers.map((p) => ({
                              value: p.provider,
                              label: p.label,
                            }))}
                            onChange={(v) =>
                              setState((s) => {
                                if (s.draft) s.draft.provider = modelProvider.parse(v);
                              })
                            }
                          />
                        </SettingsField>
                        <SettingsField
                          for="connection-key"
                          label={t("settingsCore.modelsApiKeyLabel")}
                        >
                          <Input
                            id="connection-key"
                            class="w-full"
                            type="password"
                            autocomplete="new-password"
                            spellcheck={false}
                            value={form().apiKey}
                            disabled={disabled()}
                            onValueChange={(apiKey) =>
                              setState((s) => {
                                if (s.draft) s.draft.apiKey = apiKey;
                              })
                            }
                          />
                        </SettingsField>
                      </div>
                      <SettingsField
                        for="connection-endpoint"
                        label={t("settingsCore.modelsEndpointLabel")}
                      >
                        <Input
                          id="connection-endpoint"
                          class="w-full"
                          type="url"
                          value={form().endpoint}
                          disabled={disabled()}
                          onValueChange={(endpoint) =>
                            setState((s) => {
                              if (s.draft) s.draft.endpoint = endpoint;
                            })
                          }
                        />
                      </SettingsField>
                      <Show when={error()}>
                        <p role="alert" class="m-0 text-sm text-danger">
                          {error()}
                        </p>
                      </Show>
                      <footer class="flex justify-end gap-2 border-t border-line-subtle pt-2">
                        <button
                          type="button"
                          class="quiet-button"
                          disabled={action.busy()}
                          onClick={() => {
                            action.clearError();
                            patchState({ needsFreshAuth: false, draft: null });
                          }}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          type="submit"
                          class="primary-button"
                          disabled={disabled() || !state.fresh || !form().apiKey.trim()}
                        >
                          {t(action.busy() ? "common.saving" : "common.saveConnection")}
                        </button>
                      </footer>
                    </form>
                  </div>
                )}
              </Show>
            </SettingsCard>
          </>
        )}
      </Show>
      <SettingsErrorBanner
        error={error() && !state.draft ? error() : ""}
        retryLabel={t("settingsCore.reloadSettings")}
        disabled={disabled()}
        onRetry={() => {
          action.clearError();
          void Promise.all([connectionsQuery.reload(), props.onChange()]).then(() => {
            if (!action.disposed() && !connectionsQuery.error()) {
              setState((s) => {
                s.resetDrafts += 1;
              });
            }
          });
        }}
      />
    </section>
  );
}
