import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import {
  type ModelConnectionView,
  type ModelProbeResult,
  type ModelRole,
  type ModelSettingsView,
  modelProvider,
  modelRoles,
} from "#domain/models";
import { formatNumber, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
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
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  AUTHORITY_KEYS,
  availableModelsForRole,
  type Catalogue,
  type ConnectionDraft,
  connectionLabel,
  describeRoleAccessStatus,
  initialRoleDraft,
  type ModelScope,
  modelProbeExplanation,
  modelScopeOptions,
  REASONING_KEYS,
  type RoleDraftState,
  type RoleSelection,
  reasoningSchemaFor,
} from "./connection-state";
import { ProjectModelSettings } from "./project-settings";

const SelectField = (p: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
}) => (
  <SettingsField for={p.id} label={p.label}>
    <ChoiceSelect
      id={p.id}
      class="w-full"
      value={p.value}
      disabled={p.disabled}
      options={p.options}
      onChange={p.onChange}
    />
  </SettingsField>
);

function ModelRoleRow(props: {
  role: ModelRole;
  data: Catalogue;
  settings: ModelSettingsView;
  disabled: boolean;
  checking: boolean;
  registerReset: (fn: () => void) => () => void;
  onSave: (selection: RoleSelection) => Promise<ModelProbeResult | undefined>;
  onStop: () => void;
}) {
  const base = createMemo(() => initialRoleDraft(props.data, props.settings, props.role));
  const form = createSettingsDraftStore({
    scope: () => props.role,
    source: base,
    toDraft: (v) => (v ? { ...v } : initialRoleDraft(props.data, props.settings, props.role)),
    isDirty: (d) => d.dirty,
  });
  onCleanup(props.registerReset(() => form.sync(base())));

  const label = () =>
    t(props.role === "build" ? "common.coding" : "settingsCore.modelsRolePlanningKnowledge");
  const active = () => props.data.roles.find((e) => e.role === props.role);
  const conn = () => props.data.connections.find((e) => e.connectionID === form.draft.connectionID);
  const openai = () => conn()?.provider === "openai";
  const ready = () => !props.checking && active()?.check?.result?.status === "ready";
  const primary = () => form.draft.dirty || !ready();
  const patch = (p: Partial<RoleDraftState>) =>
    form.patch({ ...p, dirty: true, result: undefined });

  const onSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    const d = form.draft;
    void props
      .onSave({
        connectionID: d.connectionID,
        modelId: d.model.trim(),
        ...(openai() ? { reasoningEffort: d.reasoning } : {}),
      })
      .then((res) => {
        if (!res) return;
        form.patch({
          result: res,
          ...(res.status === "ready" ? { dirty: false, custom: false, model: res.modelId } : {}),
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
        <small class={["text-xs", ready() ? "font-medium text-success" : "text-ink-muted"]}>
          {describeRoleAccessStatus({
            checking: props.checking,
            active: active(),
            endpoint: conn()?.endpoint,
          })}
        </small>
      </header>
      <form class="grid gap-3" onSubmit={onSubmit}>
        <div
          class={[
            "grid min-w-0 gap-3 @max-[560px]/workspace:grid-cols-1",
            openai() ? "grid-cols-[1fr_1fr_0.6fr]" : "grid-cols-2",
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
            onChange={(connectionID) => patch({ connectionID, model: "", custom: false })}
          />
          <SelectField
            id={`${props.role}-model`}
            label={t("common.model")}
            value={form.draft.custom ? "__custom" : form.draft.model}
            disabled={props.disabled || !conn()}
            options={[
              { value: "", label: t("settingsCore.modelsChooseModel") },
              ...availableModelsForRole({
                data: props.data,
                role: props.role,
                model: form.draft.model,
                provider: conn()?.provider,
                connectionID: form.draft.connectionID,
              }).map((id) => ({ value: id, label: id })),
              { value: "__custom", label: t("settingsCore.modelsOtherModelOption") },
            ]}
            onChange={(v) => patch({ custom: v === "__custom", model: v === "__custom" ? "" : v })}
          />
          <Show when={openai()}>
            <SelectField
              id={`${props.role}-reasoning`}
              label={t("settingsCore.modelsReasoningLabel")}
              value={form.draft.reasoning}
              disabled={props.disabled}
              options={reasoningSchemaFor(props.role).options.map((value) => ({
                value,
                label: t(REASONING_KEYS[value]),
              }))}
              onChange={(v) => patch({ reasoning: reasoningSchemaFor(props.role).parse(v) })}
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
              onValueChange={(model) => patch({ model })}
            />
          </SettingsField>
        </Show>
        <footer class="flex items-center justify-end gap-2">
          <Show when={props.checking}>
            <Button variant="quiet" size="md" onClick={() => props.onStop()}>
              {t("settingsCore.modelsStopCheck")}
            </Button>
          </Show>
          <Button
            type="submit"
            variant={primary() ? "primary" : "quiet"}
            size={primary() ? "md" : "sm"}
            disabled={props.disabled || !conn() || !form.draft.model.trim()}
          >
            {t(
              props.checking
                ? "settingsCore.modelsChecking"
                : primary()
                  ? "settingsCore.modelsSaveAndCheck"
                  : "settingsCore.modelsReCheck",
            )}
          </Button>
        </footer>
        <Show when={form.draft.result}>
          {(checked) => (
            <p role="status" class="m-0 text-xs text-ink-muted">
              {checked().status === "ready"
                ? t("settingsCore.modelsSavedAccessChecked")
                : t("settingsCore.modelsNotSavedProbe", {
                    explanation: modelProbeExplanation(checked().status, conn()?.endpoint),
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
  const sysQ = createAsyncRead<{ data: Catalogue; settings: ModelSettingsView }, "system">({
    scope: () => "system",
    fetch: async (_s, signal) => {
      const [settings, data] = await Promise.all([
        rpc.getModelSettings(undefined, signal),
        rpc.getModelConnections(undefined, signal).catch((cause) => {
          throw cause instanceof Error
            ? cause
            : new Error(t("settingsCore.modelsLoadConnectionsFailed"));
        }),
      ]);
      return { data, settings };
    },
    fallbackError: t("settingsCore.modelsLoadFailed"),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsCheckFailed") });
  const resetters = new Set<() => void>();
  const registerReset = (fn: () => void) => {
    resetters.add(fn);
    return () => resetters.delete(fn);
  };
  const [draft, setDraft] = createSignal<ConnectionDraft | null>(null);
  const [probing, setProbing] = createSignal<{ role: ModelRole; abort: AbortController } | null>(
    null,
  );
  const patch = (p: Partial<ConnectionDraft>) => setDraft((c) => (c ? { ...c, ...p } : null));
  const error = () => action.error() || sysQ.error();
  const disabled = () => action.busy() || probing() !== null;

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
    const cur = sysQ.data();
    if (disabled() || !cur) return undefined;
    action.clearError();
    const selected = cur.data.connections.find(
      (e) => e.connectionID === selection.connectionID && e.configured,
    );
    if (!selected) return void action.setError(t("settingsCore.modelsChooseSavedConnectionError"));
    const abort = new AbortController();
    setProbing({ role, abort });
    try {
      const res = await rpc.selectModelRole(
        {
          settingsVersion: cur.settings.version,
          connectionID: selected.connectionID,
          role,
          modelId: selection.modelId,
          confirmInference: true as const,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        },
        abort.signal,
      );
      if (!action.disposed()) {
        await sysQ.reload();
        await props.onModelsChanged?.();
        return res;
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

  const saveConnection = (e: SubmitEvent) => {
    e.preventDefault();
    const d = draft();
    if (disabled() || !d) return;
    void action
      .run(
        async () => {
          await rpc.saveModelConnection({
            connectionID: d.target?.connectionID ?? crypto.randomUUID(),
            version: d.target?.version ?? 0,
            provider: d.provider,
            endpoint: d.endpoint.trim() || null,
            apiKey: d.apiKey,
          });
          if (!action.disposed()) await sysQ.reload();
        },
        {
          notice: "saved",
          onError: (c) =>
            action.setError(
              c instanceof Error
                ? plainErrorMessage(c.message)
                : t("settingsCore.modelsSaveConnectionFailed"),
            ),
        },
      )
      .then((res) => res.ok && !action.disposed() && setDraft(null));
  };

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <section
        class="model-provider-setup grid max-w-[var(--settings-canvas-max,52rem)] gap-4"
        aria-label={t("settingsCore.modelsKabiroAria")}
      >
        <Show
          when={sysQ.data()}
          fallback={
            <Show when={!error()}>
              <SettingsCardSkeleton rows={3} hasFooter label={t("settingsCore.modelsLoading")} />
            </Show>
          }
        >
          {(cur) => (
            <>
              <div class="model-defaults grid divide-y divide-line-subtle border-y border-line-subtle bg-transparent">
                <For each={modelRoles} keyed={(role) => role}>
                  {(role) => (
                    <ModelRoleRow
                      role={role()}
                      data={cur().data}
                      settings={cur().settings}
                      disabled={disabled()}
                      checking={probing()?.role === role()}
                      registerReset={registerReset}
                      onSave={(sel) => selectRole(role(), sel)}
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
                    <Button
                      variant="quiet"
                      size="md"
                      disabled={disabled()}
                      onClick={() => beginEdit()}
                    >
                      {t("settingsCore.modelsAddConnection")}
                    </Button>
                  </Show>
                }
              >
                <div class="settings-rows">
                  <For
                    each={cur().data.connections.filter((e) => e.configured)}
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
                            {(c) => (
                              <span class="text-xs tabular-nums text-ink-muted">
                                {t("settingsCore.navModels")}: {formatNumber(c())}
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="settings-row-control">
                          <Button
                            variant="quiet"
                            size="md"
                            disabled={disabled()}
                            onClick={() => beginEdit(entry())}
                          >
                            {t("settingsCore.modelsUpdateKey")}
                          </Button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
                <Show when={props.active !== false ? draft() : null}>
                  {(form) => (
                    <form
                      class="mt-3 grid gap-3 rounded-sm border border-line-subtle bg-subpane p-4"
                      onSubmit={saveConnection}
                    >
                      <div class="grid grid-cols-[minmax(9rem,0.45fr)_1fr] gap-3 max-[640px]:grid-cols-1">
                        <SelectField
                          id="connection-provider"
                          label={t("settingsCore.modelsProviderLabel")}
                          value={form().provider}
                          disabled={disabled() || Boolean(form().target)}
                          options={cur().data.providers.map((p) => ({
                            value: p.provider,
                            label: p.label,
                          }))}
                          onChange={(v) => patch({ provider: modelProvider.parse(v) })}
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
                            onValueChange={(apiKey) => patch({ apiKey })}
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
                          onValueChange={(endpoint) => patch({ endpoint })}
                        />
                      </SettingsField>
                      <Show when={error()}>
                        {(msg) => (
                          <p role="alert" class="m-0 text-sm text-danger">
                            {msg()}
                          </p>
                        )}
                      </Show>
                      <footer class="flex justify-end gap-2 border-t border-line-subtle pt-2">
                        <Button
                          variant="quiet"
                          size="md"
                          disabled={action.busy()}
                          onClick={() => {
                            action.clearError();
                            setDraft(null);
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          type="submit"
                          variant="primary"
                          size="md"
                          disabled={disabled() || !form().apiKey.trim()}
                        >
                          {t(action.busy() ? "common.saving" : "common.saveConnection")}
                        </Button>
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
            void sysQ.reload().then(() => {
              if (!action.disposed()) for (const fn of resetters) fn();
            });
          }}
        />
      </section>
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
  const scopes = createMemo(() => modelScopeOptions(props));
  const fallback = createMemo<ModelScope>(() =>
    props.scope && scopes().some((i) => i.id === props.scope)
      ? props.scope
      : (scopes()[0]?.id ?? "personal"),
  );
  const [rawScope, setSelectedScope] = createSignal<ModelScope>(() => fallback());
  const selectedScope = createMemo<ModelScope>(() =>
    scopes().some((i) => i.id === rawScope()) ? rawScope() : fallback(),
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
            {(p) => (
              <ProjectModelSettings projectID={p().id} management={selectedScope() === "project"} />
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
