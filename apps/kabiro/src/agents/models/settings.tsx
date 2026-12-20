import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import {
  codingReasoningInput,
  type InheritedModelSettingsView,
  type ModelConnectionView,
  type ModelProbeResult,
  type ModelRole,
  type ModelSettingsView,
  modelProvider,
  modelRoles,
  type PersonalModelSettings,
  type PlanningReasoning,
  type ProjectModelSettings as ProjectSettings,
  planningReasoningInput,
} from "#domain/models";
import { formatNumber, type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  createSettingsDraftStore,
  SETTINGS_BODY_CLASS,
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
  SettingsField,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import {
  getModelConnections,
  getModelSettings,
  getProjectModels,
  saveModelConnection,
  savePersonalModels,
  saveProjectModels,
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
  modelProbeExplanation,
  type RoleDraftState,
  type RoleSelection,
} from "./connection-state";

type ModelScope = "system" | "project" | "personal";

const REASONING_LABELS: Record<PlanningReasoning, TranslationKey> = {
  low: "common.low",
  medium: "common.medium",
  high: "common.high",
  xhigh: "settingsCore.modelsReasoningXhigh",
  max: "settingsCore.modelsReasoningMax",
};
const AUTHORITY_KEYS: Record<ModelScope, TranslationKey> = {
  system: "settingsCore.authorityKabiroAdmin",
  project: "settingsCore.modelsAuthorityProjectLabel",
  personal: "settingsCore.modelsAuthorityPersonalLabel",
};
const roleLabel = (role: ModelRole) => t(role === "planning" ? "common.planning" : "common.build");

const SelectField = (props: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  options: Array<{ value: string; label: string }>;
  onChange: (v: string) => void;
}) => (
  <SettingsField for={props.id} label={props.label}>
    <ChoiceSelect
      id={props.id}
      class="w-full"
      value={props.value}
      disabled={props.disabled}
      options={props.options}
      onChange={props.onChange}
    />
  </SettingsField>
);

function ModelRoleRow(props: {
  role: ModelRole;
  reloadSeq: number;
  data: Catalogue;
  settings: ModelSettingsView;
  disabled: boolean;
  checking: boolean;
  onSave: (selection: RoleSelection) => Promise<ModelProbeResult | undefined>;
  onStop: () => void;
}) {
  const baseline = createMemo(() => initialRoleDraft(props.data, props.settings, props.role));
  const form = createSettingsDraftStore({
    scope: () => `${props.role}:${props.reloadSeq}`,
    source: baseline,
    toDraft: (v) => (v ? { ...v } : initialRoleDraft(props.data, props.settings, props.role)),
    isDirty: (draft) => draft.dirty,
  });
  const label = () =>
    t(props.role === "build" ? "common.coding" : "settingsCore.modelsRolePlanningKnowledge");
  const active = () => props.data.roles.find((e) => e.role === props.role);
  const connection = () =>
    props.data.connections.find((e) => e.connectionID === form.draft.connectionID);
  const models = () =>
    availableModelsForRole({
      data: props.data,
      role: props.role,
      model: form.draft.model,
      provider: connection()?.provider,
      connectionID: form.draft.connectionID,
    });
  const updateDraft = (patch: Partial<RoleDraftState>) =>
    form.patch({ ...patch, dirty: true, result: undefined });
  const supportsReasoning = () => connection()?.provider === "openai";
  const needsPrimary = () =>
    form.draft.dirty || props.checking || active()?.check?.result?.status !== "ready";

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    const cur = form.draft;
    void props
      .onSave({
        connectionID: cur.connectionID,
        modelId: cur.model.trim(),
        ...(supportsReasoning() ? { reasoningEffort: cur.reasoning } : {}),
      })
      .then((checked) => {
        if (checked)
          form.patch({
            result: checked,
            ...(checked.status === "ready"
              ? { dirty: false, custom: false, model: checked.modelId }
              : {}),
          });
      });
  };

  return (
    <section
      class="model-default-row grid min-w-0 grid-cols-[minmax(10rem,0.42fr)_minmax(0,1fr)] items-start gap-x-5 gap-y-3 px-4 py-3 @max-[680px]/workspace:grid-cols-1"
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
          class={[
            "text-xs",
            !props.checking && active()?.check?.result?.status === "ready"
              ? "font-medium text-success"
              : "text-ink-muted",
          ]}
        >
          {describeRoleAccessStatus({
            checking: props.checking,
            active: active(),
            endpoint: connection()?.endpoint,
          })}
        </small>
      </header>
      <form class="grid gap-3" onSubmit={submit}>
        <div
          class={[
            "grid min-w-0 gap-3 @max-[560px]/workspace:grid-cols-1",
            supportsReasoning() ? "grid-cols-[1fr_1fr_0.6fr]" : "grid-cols-2",
          ]}
        >
          <SelectField
            id={`${props.role}-connection`}
            label={t("settingsCore.modelsConnectionLabel")}
            value={form.draft.connectionID}
            disabled={props.disabled}
            options={[
              { value: "", label: t("settingsCore.modelsChooseConnection") },
              ...props.data.connections
                .filter((e) => e.configured)
                .map((e) => ({ value: e.connectionID, label: connectionLabel(e) })),
            ]}
            onChange={(value) => updateDraft({ connectionID: value, model: "", custom: false })}
          />
          <SelectField
            id={`${props.role}-model`}
            label={t("common.model")}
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
          <Show when={supportsReasoning()}>
            <SelectField
              id={`${props.role}-reasoning`}
              label={t("settingsCore.modelsReasoningLabel")}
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
            <button type="button" class="quiet-button" onClick={() => props.onStop()}>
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

function SystemModelSettings(props: {
  active?: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const settingsQuery = createAsyncRead<ModelSettingsView, "system">({
    scope: () => "system",
    fetch: (_s, signal) => getModelSettings({ ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.modelsLoadFailed"),
  });
  const connectionsQuery = createAsyncRead<Catalogue, "connections">({
    scope: () => "connections",
    fetch: (_s, signal) => getModelConnections({ ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.modelsLoadConnectionsFailed"),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsCheckFailed") });
  const [reloadSeq, setReloadSeq] = createSignal(0);
  const [draft, setDraft] = createSignal<ConnectionDraft | null>(null);
  const [probing, setProbing] = createSignal<{ role: ModelRole; abort: AbortController } | null>(
    null,
  );
  const patchDraft = (partial: Partial<ConnectionDraft>) =>
    setDraft((cur) => (cur ? { ...cur, ...partial } : null));
  const error = () => action.error() || connectionsQuery.error() || settingsQuery.error();
  const disabled = () => action.busy() || probing() !== null;
  const ready = createMemo(() => {
    const [data, settings] = [connectionsQuery.data(), settingsQuery.data()];
    return data && settings ? { data, settings } : undefined;
  });

  onCleanup(() => {
    probing()?.abort.abort();
    setDraft(null);
  });

  const beginEdit = (target?: ModelConnectionView) => {
    setDraft({
      target,
      provider: target?.provider ?? "openai",
      apiKey: "",
      endpoint: target?.endpoint ?? "",
    });
    action.reset();
  };

  async function selectRole(role: ModelRole, selection: RoleSelection) {
    const settings = settingsQuery.data();
    if (disabled() || !settings) return undefined;
    action.clearError();
    const selected = connectionsQuery
      .data()
      ?.connections.find((e) => e.connectionID === selection.connectionID && e.configured);
    if (!selected) {
      action.setError(t("settingsCore.modelsChooseSavedConnectionError"));
      return undefined;
    }
    const abort = new AbortController();
    setProbing({ role, abort });
    try {
      const result = await selectModelRole({
        signal: abort.signal,
        data: {
          commandID: crypto.randomUUID(),
          settingsVersion: settings.version,
          connectionID: selected.connectionID,
          version: selected.version,
          role,
          modelId: selection.modelId,
          confirmInference: true as const,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        },
      });
      if (!action.disposed()) {
        await Promise.all([connectionsQuery.reload(), settingsQuery.reload()]);
        await props.onModelsChanged?.();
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
      if (!action.disposed()) setProbing(null);
    }
    return undefined;
  }

  const submitConnection = (e: SubmitEvent) => {
    e.preventDefault();
    const cur = draft();
    if (disabled() || !cur) return;
    void action
      .run(
        async () => {
          await saveModelConnection({
            data: {
              commandID: crypto.randomUUID(),
              connectionID: cur.target?.connectionID ?? crypto.randomUUID(),
              version: cur.target?.version ?? 0,
              provider: cur.provider,
              endpoint: cur.endpoint.trim() || null,
              apiKey: cur.apiKey,
            },
          });
          if (!action.disposed()) await connectionsQuery.reload();
        },
        { notice: "saved", onError: (cause) => action.setError(formatConnectionSaveError(cause)) },
      )
      .then((res) => {
        if (res.ok && !action.disposed()) setDraft(null);
      });
  };

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <section
        class="model-provider-setup grid max-w-[var(--settings-canvas-max,52rem)] gap-4"
        aria-label={t("settingsCore.modelsKabiroAria")}
      >
        <Show
          when={ready()}
          fallback={
            <Show when={!error()}>
              <SettingsCardSkeleton
                rows={3}
                hasFooter
                label={t(
                  settingsQuery.data() ? "common.loadingConnections" : "settingsCore.modelsLoading",
                )}
              />
            </Show>
          }
        >
          {(current) => (
            <>
              <div class="model-defaults grid divide-y divide-line-subtle border-y border-line-subtle bg-transparent">
                <For each={modelRoles}>
                  {(role) => (
                    <ModelRoleRow
                      role={role}
                      reloadSeq={reloadSeq()}
                      data={current().data}
                      settings={current().settings}
                      disabled={disabled()}
                      checking={probing()?.role === role}
                      onSave={(sel) => selectRole(role, sel)}
                      onStop={() => probing()?.abort.abort()}
                    />
                  )}
                </For>
              </div>
              <SettingsCard
                title={t("settingsCore.modelsApiConnectionsTitle")}
                description={t("settingsCore.modelsApiConnectionsDescription")}
                class="model-credentials pt-0"
                footerHint={
                  <Show when={!draft() && action.notice()}>
                    <span role="status">{t("settingsCore.modelsConnectionSavedNotice")}</span>
                  </Show>
                }
                footer={
                  <Show when={!draft()}>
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
                    keyed={(e) => e.connectionID}
                    fallback={
                      <Show when={!draft()}>
                        <p class="m-0 px-4 py-3 text-xs text-ink-muted">
                          {t("settingsCore.modelsNoConnections")}
                        </p>
                      </Show>
                    }
                  >
                    {(entry) => (
                      <div class="settings-row">
                        <div class="settings-row-copy">
                          <strong>{connectionLabel(entry())}</strong>
                          <Show when={entry().discoveredModels?.length}>
                            {(count) => (
                              <span class="text-xs tabular-nums text-ink-muted">
                                {t("settingsCore.navModels")}: {formatNumber(count())}
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="settings-row-control">
                          <button
                            type="button"
                            class="quiet-button"
                            disabled={disabled()}
                            onClick={() => beginEdit(entry())}
                          >
                            {t("settingsCore.modelsUpdateKey")}
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
                <Show when={props.active !== false ? draft() : null}>
                  {(form) => (
                    <form
                      class="mt-3 grid gap-3 rounded-sm border border-line-subtle bg-subpane p-4"
                      onSubmit={submitConnection}
                    >
                      <div class="grid grid-cols-[minmax(9rem,0.45fr)_1fr] gap-3 max-[640px]:grid-cols-1">
                        <SelectField
                          id="connection-provider"
                          label={t("settingsCore.modelsProviderLabel")}
                          value={form().provider}
                          disabled={disabled() || Boolean(form().target)}
                          options={current().data.providers.map((p) => ({
                            value: p.provider,
                            label: p.label,
                          }))}
                          onChange={(v) => patchDraft({ provider: modelProvider.parse(v) })}
                        />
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
                            onValueChange={(apiKey) => patchDraft({ apiKey })}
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
                          onValueChange={(endpoint) => patchDraft({ endpoint })}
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
                            setDraft(null);
                          }}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          type="submit"
                          class="primary-button"
                          disabled={disabled() || !form().apiKey.trim()}
                        >
                          {t(action.busy() ? "common.saving" : "common.saveConnection")}
                        </button>
                      </footer>
                    </form>
                  )}
                </Show>
              </SettingsCard>
            </>
          )}
        </Show>
        <SettingsErrorBanner
          error={error() && !draft() ? error() : ""}
          retryLabel={t("settingsCore.reloadSettings")}
          disabled={disabled()}
          onRetry={() => {
            action.clearError();
            void Promise.all([connectionsQuery.reload(), settingsQuery.reload()]).then(() => {
              if (!action.disposed()) setReloadSeq((n) => n + 1);
            });
          }}
        />
      </section>
    </div>
  );
}

function ProjectModelSettings(props: { projectID: string; management: boolean }) {
  const query = createAsyncRead<InheritedModelSettingsView, string>({
    scope: () => props.projectID,
    fetch: (id, signal) => getProjectModels({ data: id, ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.modelsLoadFailed"),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsSaveFailed") });
  const scopeKey = () => (props.management ? "project" : "personal");
  const canEdit = () => !props.management || query.data()?.canManageProject === true;
  const form = createSettingsDraftStore({
    scope: () => props.projectID,
    source: query.data,
    toDraft: (v) => ({
      project: v ? structuredClone(v.project) : undefined,
      personal: v ? structuredClone(v.personal) : undefined,
    }),
    isDirty: (draft, baseline) =>
      baseline !== undefined &&
      JSON.stringify(draft[scopeKey()]) !== JSON.stringify(baseline[scopeKey()]),
    onScopeChange: () => action.reset(),
  });
  const fieldOf = (role: ModelRole) => (role === "planning" ? "planningModelId" : "buildModelId");
  const selection = (role: ModelRole) => form.draft[scopeKey()]?.[fieldOf(role)];
  const select = (role: ModelRole, id: string | null) => {
    form.update((draft) => {
      const target = draft[scopeKey()];
      if (target) target[fieldOf(role)] = id;
    });
    action.reset();
  };

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!canEdit()) return;
    const [snap, id] = [form.snapshot(), props.projectID];
    void action
      .run(
        () =>
          props.management
            ? saveProjectModels({ data: { id, input: snap.project as ProjectSettings } })
            : savePersonalModels({ data: { id, input: snap.personal as PersonalModelSettings } }),
        { notice: "saved", isCurrent: () => id === props.projectID },
      )
      .then((res) => {
        if (res.ok && !action.disposed() && id === props.projectID) {
          query.mutate(res.value);
          form.sync(res.value, id);
        }
      });
  };

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <Show
        when={query.data()}
        fallback={
          <Show
            when={query.loading() || !(action.error() || query.error())}
            fallback={
              <p class="model-settings-error" role="status">
                {t("settingsCore.modelsLoadUnavailable")}
              </p>
            }
          >
            <SettingsCardSkeleton rows={2} hasFooter label={t("settingsCore.modelsLoading")} />
          </Show>
        }
      >
        {(current) => (
          <form class="grid gap-3" onSubmit={submit}>
            <SettingsCard
              title={t(
                props.management
                  ? "settingsCore.modelsProjectDefaultsTitle"
                  : "settingsCore.modelsPersonalOverridesTitle",
              )}
              description={t(
                props.management
                  ? "settingsCore.modelsProjectDefaultsDescription"
                  : "settingsCore.modelsPersonalOverridesDescription",
              )}
              footerHint={
                <span role="status">
                  {t(
                    action.notice()
                      ? "settingsCore.modelsSettingsSaved"
                      : "settingsCore.modelsAppliesNewWork",
                  )}
                </span>
              }
              footer={
                <Show when={canEdit()}>
                  <button
                    type="submit"
                    class="primary-button"
                    disabled={action.busy() || !form.dirty()}
                  >
                    {t(action.busy() ? "common.saving" : "settingsCore.modelsSaveButton")}
                  </button>
                </Show>
              }
            >
              <div class="settings-rows">
                <For each={modelRoles}>
                  {(role) => (
                    <section
                      class="settings-row model-role-row"
                      aria-label={t("settingsCore.modelsRoleConfigAria", { role: roleLabel(role) })}
                    >
                      <div class="settings-row-copy">
                        <label for={`${role}-project-model`}>
                          <strong>{roleLabel(role)}</strong>
                        </label>
                        <span class="text-xs text-ink-muted">
                          {
                            (props.management ? current().projectEffective : current().effective)[
                              role
                            ].modelId
                          }
                        </span>
                      </div>
                      <div class="settings-row-control flex items-center gap-2">
                        <ChoiceSelect
                          id={`${role}-project-model`}
                          value={selection(role) ?? ""}
                          disabled={action.busy() || !canEdit()}
                          options={[
                            { value: "", label: t("settingsCore.modelsUseInheritedDefault") },
                            ...current().system.models.map((id) => ({ value: id, label: id })),
                          ]}
                          onChange={(value) => select(role, value || null)}
                        />
                        <Show when={canEdit()}>
                          <button
                            type="button"
                            class="quiet-button"
                            disabled={action.busy() || selection(role) == null}
                            onClick={() => select(role, null)}
                          >
                            {t("common.reset")}
                          </button>
                        </Show>
                      </div>
                    </section>
                  )}
                </For>
              </div>
            </SettingsCard>
          </form>
        )}
      </Show>
      <SettingsErrorBanner
        error={action.error() || query.error()}
        retryLabel={t("settingsCore.reloadSettings")}
        disabled={action.busy()}
        onRetry={() => {
          action.clearError();
          void query.reload().then(() => {
            const latest = query.data();
            if (latest) form.sync(latest);
          });
        }}
      />
    </div>
  );
}

export function ModelSettings(props: {
  active?: boolean;
  systemManager: boolean;
  projectManager: boolean;
  developer?: boolean;
  project: { id: string; name: string } | undefined;
  scope?: ModelScope | undefined;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const scopes = createMemo((): SettingsScopeOption<ModelScope>[] => [
    ...(props.systemManager
      ? [
          {
            id: "system" as const,
            label: t("settingsCore.modelsScopeKabiroDefaults"),
            hint: t("settingsCore.modelsScopeKabiroDefaultsHint"),
          },
        ]
      : []),
    ...(props.project && props.projectManager
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", { name: props.project.name }),
            hint: t("common.projectScopeHint"),
          },
        ]
      : []),
    ...(props.project && props.developer !== false
      ? [
          {
            id: "personal" as const,
            label: t("settingsCore.modelsScopePersonal"),
            hint: t("settingsCore.modelsScopePersonalHint", { name: props.project.name }),
          },
        ]
      : []),
  ]);
  const defaultScope = createMemo<ModelScope>(() =>
    props.scope && scopes().some((i) => i.id === props.scope)
      ? props.scope
      : (scopes()[0]?.id ?? "personal"),
  );
  const [rawScope, setSelectedScope] = createSignal<ModelScope>(() => defaultScope());
  const selectedScope = createMemo<ModelScope>(() =>
    scopes().some((i) => i.id === rawScope()) ? rawScope() : defaultScope(),
  );

  return (
    <section class="settings-configuration" aria-label={t("settingsCore.modelsAgentSettingsAria")}>
      <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-1">
        <div class="settings-scope-bar mb-0!">
          <Show when={scopes().length > 1}>
            <SettingsScopeTabs
              label={t("settingsCore.modelsScopeLabel")}
              options={scopes()}
              value={selectedScope()}
              onChange={setSelectedScope}
            />
          </Show>
          <div class="settings-scope-bar-controls">
            <SettingsAuthorityBadge
              label={t(AUTHORITY_KEYS[selectedScope()])}
              tone={selectedScope()}
            />
          </div>
        </div>
      </div>
      <Show
        when={selectedScope() === "system" && props.systemManager}
        fallback={
          <Show when={props.project}>
            {(project) => (
              <ProjectModelSettings
                projectID={project().id}
                management={selectedScope() === "project"}
              />
            )}
          </Show>
        }
      >
        <SystemModelSettings
          active={props.active ?? true}
          onModelsChanged={props.onModelsChanged}
        />
      </Show>
    </section>
  );
}
