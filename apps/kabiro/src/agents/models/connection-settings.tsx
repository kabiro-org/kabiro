import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import {
  codingReasoningInput,
  type ModelConnectionView,
  type ModelConnectionWrite,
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
  getModelConnection,
  getModelConnections,
  saveModelConnection,
  selectModelRole,
} from "../../platform/server-functions/models";
import { serverCall } from "../../platform/server-functions/result";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import {
  availableModelsForRole,
  type Catalogue,
  type ConnectionFormState,
  connectionLabel,
  describeRoleAccessStatus,
  formatConnectionSaveError,
  initialRoleDraft,
  isConnectionFormLocked,
  isFreshAuthRequiredError,
  isProbingRole,
  type ModelRole,
  modelProbeExplanation,
  nextPendingAdoption,
  nextPendingCheck,
  type PendingAdoption,
  type PendingCheck,
  type ProbeActivity,
  type RoleDraftState,
  type RoleSelection,
  startEditingConnection,
  upsertCatalogueConnection,
} from "./connection-state";

type ActiveFormState = Extract<ConnectionFormState, { kind: "editing" | "saving" }>;

async function shouldUnlockFailedSave(
  cause: unknown,
  pending: ModelConnectionWrite,
): Promise<boolean> {
  if (cause instanceof APIRequestError && [400, 403].includes(cause.status)) return true;
  if (!(cause instanceof APIRequestError && cause.status === 409)) return false;
  // Only unlock a rejected form when a read proves this command owns
  // neither a committed version nor the pending external write.
  try {
    const saved = await serverCall(getModelConnection({ data: [pending.connectionID] }));
    return saved.version === pending.version && saved.pendingCommandID !== pending.commandID;
  } catch (readError) {
    return readError instanceof APIRequestError && readError.status === 404;
  }
}

function formatProbeError(cause: unknown, aborted: boolean): string {
  if (aborted) return t("settingsCore.modelsCheckStoppedError");
  return cause instanceof Error
    ? plainErrorMessage(cause.message)
    : t("settingsCore.modelsCheckFailed");
}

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
  form: ConnectionFormState;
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
  const locked = () => props.disabled || isConnectionFormLocked(props.form);
  const activeForm = (): ActiveFormState | undefined =>
    props.form.kind === "viewing" ? undefined : props.form;
  const savedNotice = () => props.form.kind === "viewing" && props.form.saved;
  const configuredConnections = () => props.data.connections.filter((entry) => entry.configured);

  return (
    <SettingsCard
      title={t("settingsCore.modelsApiConnectionsTitle")}
      description={t("settingsCore.modelsApiConnectionsDescription")}
      class="model-credentials pt-0"
      ariaLabel={t("settingsCore.modelsApiConnectionsTitle")}
      footerHint={
        <Show when={savedNotice()}>
          <span role="status">{t("settingsCore.modelsConnectionSavedNotice")}</span>
        </Show>
      }
      footer={
        <Show when={!activeForm()}>
          <button type="button" class="quiet-button" disabled={locked()} onClick={props.onAdd}>
            {t("settingsCore.modelsAddConnection")}
          </button>
        </Show>
      }
    >
      <Show
        when={configuredConnections().length}
        fallback={
          <Show when={!activeForm()}>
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

      <Show when={props.active !== false ? activeForm() : undefined}>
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
                  {form().target
                    ? t("settingsCore.modelsUpdateConnectionKeyTitle")
                    : t("settingsCore.modelsAddConnection")}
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
                    placeholder={
                      form().target
                        ? t("settingsCore.modelsReplacementKeyPlaceholder")
                        : t("settingsCore.modelsApiKeyPlaceholder")
                    }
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
              <footer class="model-settings-actions flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line-subtle">
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.form.kind === "saving"}
                  onClick={props.onCancel}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  class="primary-button"
                  disabled={
                    props.disabled || !props.fresh || (!form().apiKey.trim() && !form().pendingSave)
                  }
                >
                  {form().kind === "saving"
                    ? t("common.saving")
                    : form().pendingSave
                      ? t("settingsCore.modelsRetrySameSave")
                      : t("settingsCore.modelsSaveConnection")}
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
  const [form, setForm] = createSignal<ConnectionFormState>({ kind: "viewing", saved: false });
  const [probe, setProbe] = createSignal<ProbeActivity>({ kind: "idle" });
  const [actionError, setActionError] = createSignal("");
  const [fresh, setFresh] = createSignal(true);
  const [reauthKey, setReauthKey] = createSignal(1);
  const [needsFreshAuth, setNeedsFreshAuth] = createSignal(false);
  const [resetDrafts, setResetDrafts] = createSignal(0);
  let disposed = false;

  const error = () => actionError() || connectionsQuery.error();
  const isBusy = () => form().kind === "saving" || probe().kind === "probing";
  const disabled = () => props.disabled || isBusy();

  function updateForm(next: ConnectionFormState) {
    setForm(next);
    props.onBusy(next.kind === "saving" || probe().kind === "probing");
  }
  function updateProbe(next: ProbeActivity) {
    setProbe(next);
    props.onBusy(form().kind === "saving" || next.kind === "probing");
  }
  function patchEditingForm(
    patch: Partial<{ provider: ModelProvider; apiKey: string; endpoint: string }>,
  ) {
    setForm((current) => (current.kind === "editing" ? { ...current, ...patch } : current));
  }

  let wasActive = untrack(() => props.active !== false);
  createEffect(
    () => props.active !== false,
    (active) => {
      const reopened = active && !wasActive;
      wasActive = active;
      if (
        reopened &&
        untrack(() => data() && form().kind === "viewing" && probe().kind === "idle")
      ) {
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
    const currentProbe = probe();
    if (currentProbe.kind === "probing") currentProbe.abort.abort();
    setForm({ kind: "viewing", saved: false });
  });

  function beginEdit(target?: ModelConnectionView) {
    setForm(startEditingConnection(target));
    setFresh(true);
    setNeedsFreshAuth(false);
    setActionError("");
  }

  function handleFresh(nextFresh: boolean) {
    setFresh(nextFresh);
    if (nextFresh && needsFreshAuth()) {
      setNeedsFreshAuth(false);
      setActionError("");
    }
  }

  async function saveConnection(event: SubmitEvent) {
    event.preventDefault();
    const current = form();
    if (disabled() || current.kind !== "editing") return;
    const write: ModelConnectionWrite = current.pendingSave ?? {
      commandID: crypto.randomUUID(),
      connectionID: current.target?.connectionID ?? crypto.randomUUID(),
      version: current.target?.version ?? 0,
      provider: current.provider,
      endpoint: current.endpoint.trim() || null,
      apiKey: current.apiKey,
    };
    setActionError("");
    setNeedsFreshAuth(false);
    updateForm({ ...current, kind: "saving", pendingSave: write });
    try {
      await serverCall(saveModelConnection({ data: [write] }));
      if (disposed) return;
      await connectionsQuery.reload();
      if (disposed) return;
      updateForm({ kind: "viewing", saved: true });
    } catch (cause) {
      if (disposed) return;
      const unlock = await shouldUnlockFailedSave(cause, write);
      if (disposed) return;
      if (isFreshAuthRequiredError(cause)) {
        setFresh(false);
        setNeedsFreshAuth(true);
        setReauthKey((value) => value + 1);
      }
      setActionError(formatConnectionSaveError(cause));
      updateForm({ ...current, kind: "editing", pendingSave: unlock ? undefined : write });
    }
  }

  async function selectRole(
    role: ModelRole,
    selection: RoleSelection,
  ): Promise<ModelProbeResult | undefined> {
    const settings = props.settings;
    if (disabled() || !settings) return undefined;
    setActionError("");
    const abort = new AbortController();
    let pendingAdoption: PendingAdoption | undefined = probe().pendingAdoption;
    let pendingCheck: PendingCheck | undefined = probe().pendingCheck;
    updateProbe({ kind: "probing", role, abort, pendingAdoption, pendingCheck });
    try {
      let selected = data()?.connections.find(
        (entry) => entry.connectionID === selection.connectionID && entry.configured,
      );
      if (!selected) {
        pendingAdoption = nextPendingAdoption(data(), selection.connectionID, pendingAdoption);
        selected = await serverCall(
          adoptDeploymentModelConnection({ signal: abort.signal, data: [pendingAdoption] }),
        );
        pendingAdoption = undefined;
        if (!disposed) connectionsQuery.mutate(upsertCatalogueConnection(untrack(data), selected));
      }
      pendingCheck = nextPendingCheck(pendingCheck, {
        settingsVersion: settings.version,
        connectionID: selected.connectionID,
        version: selected.version,
        role,
        modelId: selection.modelId,
        confirmInference: true as const,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      });
      const result = await serverCall(
        selectModelRole({ signal: abort.signal, data: [pendingCheck] }),
      );
      pendingCheck = undefined;
      if (!disposed) {
        await Promise.all([connectionsQuery.reload(), props.onChange()]);
        return result;
      }
    } catch (cause) {
      if (!disposed) setActionError(formatProbeError(cause, abort.signal.aborted));
    } finally {
      if (!disposed) updateProbe({ kind: "idle", pendingAdoption, pendingCheck });
    }
    return undefined;
  }

  const ready = createMemo(() => {
    const currentData = data();
    const currentSettings = props.settings;
    return currentData && currentSettings
      ? { data: currentData, settings: currentSettings }
      : undefined;
  });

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
                props.settings
                  ? t("settingsCore.modelsLoadingConnections")
                  : t("settingsCore.modelsLoading")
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
                    checking={isProbingRole(probe(), role)}
                    resetDrafts={resetDrafts()}
                    onSave={(selection) => selectRole(role, selection)}
                    onStop={() => {
                      const currentProbe = probe();
                      if (currentProbe.kind === "probing") currentProbe.abort.abort();
                    }}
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
              form={form()}
              fresh={fresh()}
              reauthKey={reauthKey()}
              saveError={form().kind !== "viewing" ? error() : ""}
              disabled={disabled()}
              onFresh={handleFresh}
              onAdd={() => beginEdit()}
              onEdit={(entry) => beginEdit(entry)}
              onCancel={() => {
                setActionError("");
                setNeedsFreshAuth(false);
                setForm({ kind: "viewing", saved: false });
              }}
              onPatch={patchEditingForm}
              onSubmit={(event) => void saveConnection(event)}
            />
          </>
        )}
      </Show>
      <Show when={error() && form().kind === "viewing" && (props.settings || !props.settingsError)}>
        <div class="model-settings-error mt-4 text-sm text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={disabled()}
            onClick={() => {
              setActionError("");
              void Promise.all([connectionsQuery.reload(), props.onChange()]).then(() => {
                if (!disposed && !connectionsQuery.error()) {
                  setResetDrafts((value) => value + 1);
                }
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
  low: "settingsCore.modelsReasoningLow",
  medium: "settingsCore.modelsReasoningMedium",
  high: "settingsCore.modelsReasoningHigh",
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
    props.role === "build"
      ? t("settingsCore.modelsRoleCoding")
      : t("settingsCore.modelsRolePlanningKnowledge");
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

  function updateDraft(patch: Partial<RoleDraftState>) {
    setDraft((current) => ({ ...current, ...patch, dirty: true, result: undefined }));
  }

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

  const isAccessReady = () => !props.checking && active()?.check?.result?.status === "ready";

  const accessStatus = () =>
    describeRoleAccessStatus({
      checking: props.checking,
      active: active(),
      deploymentConfigured: Boolean(deployment()),
      endpoint: connection()?.endpoint,
    });

  return (
    <section
      class="model-default-row grid min-w-0 grid-cols-[minmax(10rem,0.42fr)_minmax(0,1fr)] items-start gap-x-5 gap-y-3 px-4 py-3 max-[720px]:grid-cols-[minmax(0,1fr)] max-[720px]:gap-3"
      aria-label={label()}
    >
      <header class="grid gap-1 pt-0.5">
        <h3 class="m-0 text-sm font-semibold text-ink">{label()}</h3>
        <p class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
          {props.role === "build"
            ? t("settingsCore.modelsRoleCodingDescription")
            : t("settingsCore.modelsRolePlanningDescription")}
        </p>
        <small class={`text-xs ${isAccessReady() ? "font-medium text-success" : "text-ink-muted"}`}>
          {accessStatus()}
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
          <ModelField for={`${props.role}-model`} label={t("settingsCore.modelsModelLabel")}>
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
              {props.checking
                ? t("settingsCore.modelsChecking")
                : needsPrimaryAction()
                  ? t("settingsCore.modelsSaveAndCheck")
                  : t("settingsCore.modelsReCheck")}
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
