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
  initialRoleDraft,
  isConnectionFormLocked,
  isProbingRole,
  type ModelRole,
  type PendingAdoption,
  type PendingCheck,
  type ProbeActivity,
  type RoleDraftState,
  type RoleSelection,
  startEditingConnection,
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

function nextPendingAdoption(
  catalogue: Catalogue | undefined,
  connectionID: string,
  current: PendingAdoption | undefined,
): PendingAdoption {
  const deployment = catalogue?.deployment.find(
    (entry) => entry.connectionID === connectionID && entry.configured,
  );
  if (!deployment) throw new Error(t("settingsCore.modelsChooseSavedConnectionError"));
  const version =
    catalogue?.connections.find((entry) => entry.connectionID === deployment.connectionID)
      ?.version ?? 0;
  if (current && current.role === deployment.role && current.version === version) return current;
  return { commandID: crypto.randomUUID(), role: deployment.role, version };
}

function nextPendingCheck(
  current: PendingCheck | undefined,
  request: Omit<PendingCheck, "commandID">,
): PendingCheck {
  if (current) {
    const { commandID: _commandID, ...previous } = current;
    if (JSON.stringify(previous) === JSON.stringify(request)) return current;
  }
  return { commandID: crypto.randomUUID(), ...request };
}

function upsertCatalogueConnection(
  previous: Catalogue | undefined,
  saved: ModelConnectionView,
): Catalogue | undefined {
  if (!previous) return previous;
  return {
    ...previous,
    connections: [
      ...previous.connections.filter((entry) => entry.connectionID !== saved.connectionID),
      saved,
    ],
  };
}

function ModelConnectionCredentials(props: {
  active?: boolean;
  data: Catalogue;
  form: ConnectionFormState;
  saveError?: string;
  disabled: boolean;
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
          <form
            class="model-credential-form grid grid-cols-[minmax(0,1fr)] gap-3 mt-3 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4"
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
              <div class="model-role grid gap-1.5 border-t-0 py-0">
                <label
                  for="connection-provider"
                  class="grid gap-1 text-xs font-medium text-ink-muted"
                >
                  {t("settingsCore.modelsProviderLabel")}
                </label>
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
              </div>
              <div class="model-role grid gap-1.5 border-t-0 py-0">
                <label for="connection-key" class="grid gap-1 text-xs font-medium text-ink-muted">
                  {t("settingsCore.modelsApiKeyLabel")}
                </label>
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
              </div>
            </div>
            <div class="model-role grid gap-1.5 border-t-0 py-0">
              <label
                for="connection-endpoint"
                class="grid gap-1 text-xs font-medium text-ink-muted"
              >
                {t("settingsCore.modelsEndpointLabel")}
              </label>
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
            </div>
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
                disabled={props.disabled || (!form().apiKey.trim() && !form().pendingSave)}
              >
                {form().kind === "saving"
                  ? t("common.saving")
                  : form().pendingSave
                    ? t("settingsCore.modelsRetrySameSave")
                    : t("settingsCore.modelsSaveConnection")}
              </button>
            </footer>
          </form>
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
    setActionError("");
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
    updateForm({
      kind: "saving",
      target: current.target,
      provider: current.provider,
      apiKey: current.apiKey,
      endpoint: current.endpoint,
      pendingSave: write,
    });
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
      setActionError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.modelsSaveConnectionFailed"),
      );
      updateForm({
        kind: "editing",
        target: current.target,
        provider: current.provider,
        apiKey: current.apiKey,
        endpoint: current.endpoint,
        pendingSave: unlock ? undefined : write,
      });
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
          adoptDeploymentModelConnection({ ...{ signal: abort.signal }, data: [pendingAdoption] }),
        );
        pendingAdoption = undefined;
        const saved = selected;
        if (!disposed) connectionsQuery.mutate(upsertCatalogueConnection(untrack(data), saved));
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
        selectModelRole({ ...{ signal: abort.signal }, data: [pendingCheck] }),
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
              saveError={form().kind !== "viewing" ? error() : ""}
              disabled={disabled()}
              onAdd={() => beginEdit()}
              onEdit={(entry) => beginEdit(entry)}
              onCancel={() => {
                setActionError("");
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

function endpointOrigin(endpoint: string | null | undefined) {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

const probeExplanationKeys: Record<
  Exclude<ModelProbeResult["status"], "unavailable">,
  TranslationKey
> = {
  ready: "settingsCore.modelsProbeReady",
  "invalid-credentials": "settingsCore.modelsProbeInvalidCredentials",
  "model-denied": "settingsCore.modelsProbeModelDenied",
  "rate-limited": "settingsCore.modelsProbeRateLimited",
  unsupported: "settingsCore.modelsProbeUnsupported",
  timeout: "settingsCore.modelsProbeTimeout",
  stopped: "settingsCore.modelsProbeStopped",
  superseded: "settingsCore.modelsProbeSuperseded",
};

function localizedProbeExplanation(
  status: ModelProbeResult["status"],
  endpoint?: string | null,
): string {
  if (status === "unavailable") {
    const custom = endpointOrigin(endpoint);
    return custom
      ? t("settingsCore.modelsProbeUnavailableCustom", { origin: custom })
      : t("settingsCore.modelsProbeUnavailableDefault");
  }
  return t(probeExplanationKeys[status]);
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

  const accessStatus = () => {
    if (props.checking) return t("settingsCore.modelsStatusChecking");
    const check = active()?.check;
    if (check?.state === "probing") return t("settingsCore.modelsStatusProbing");
    if (check?.state === "uncertain") return t("settingsCore.modelsStatusUncertain");
    if (check?.result && check.result.status !== "ready")
      return t("settingsCore.modelsStatusFailed", {
        explanation: localizedProbeExplanation(check.result.status, connection()?.endpoint),
      });
    if (check?.result?.status === "ready") return t("settingsCore.modelsStatusChecked");
    return active()?.active || deployment()
      ? t("settingsCore.modelsStatusNotChecked")
      : t("settingsCore.modelsStatusNotConfigured");
  };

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
        <small class="text-xs text-ink-muted">{accessStatus()}</small>
      </header>
      <form class="grid grid-cols-[minmax(0,1fr)] gap-3" onSubmit={(event) => void save(event)}>
        <div
          class={`model-choice-row grid min-w-0 gap-3 ${
            supportsReasoning()
              ? "with-reasoning grid-cols-[repeat(2,minmax(0,1fr))_minmax(6.5rem,0.6fr)]"
              : "grid-cols-[repeat(2,minmax(0,1fr))]"
          } max-[720px]:grid-cols-[minmax(0,1fr)]`}
        >
          <div class="model-role grid gap-1.5 border-t-0 py-0">
            <label
              for={`${props.role}-connection`}
              class="grid gap-1 text-xs font-medium text-ink-muted"
            >
              {t("settingsCore.modelsConnectionLabel")}
            </label>
            <ChoiceSelect
              id={`${props.role}-connection`}
              class="w-full"
              value={draft().connectionID}
              disabled={props.disabled}
              options={[
                { value: "", label: t("settingsCore.modelsChooseConnection") },
                ...props.data.connections
                  .filter((entry) => entry.configured)
                  .map((entry) => ({
                    value: entry.connectionID,
                    label: connectionLabel(entry),
                  })),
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
                    label: t("settingsCore.modelsDeploymentOption", {
                      connection: connectionLabel(entry),
                    }),
                  })),
              ]}
              onChange={(value) =>
                updateDraft({
                  connectionID: value,
                  model: "",
                  custom: false,
                })
              }
            />
          </div>
          <div class="model-role grid gap-1.5 border-t-0 py-0">
            <label
              for={`${props.role}-model`}
              class="grid gap-1 text-xs font-medium text-ink-muted"
            >
              {t("settingsCore.modelsModelLabel")}
            </label>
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
              onChange={(value) => {
                updateDraft({
                  custom: value === "__custom",
                  model: value === "__custom" ? "" : value,
                });
              }}
            />
          </div>
          <Show when={supportsReasoning()}>
            <div class="model-role grid gap-1.5 border-t-0 py-0">
              <label
                for={`${props.role}-reasoning`}
                class="grid gap-1 text-xs font-medium text-ink-muted"
              >
                {t("settingsCore.modelsReasoningLabel")}
              </label>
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
            </div>
          </Show>
        </div>
        <Show when={draft().custom}>
          <div class="model-role grid gap-1.5 border-t-0 py-0">
            <label
              for={`${props.role}-custom-model`}
              class="grid gap-1 text-xs font-medium text-ink-muted"
            >
              {t("settingsCore.modelsCustomModelLabel")}
            </label>
            <Input
              id={`${props.role}-custom-model`}
              class="w-full"
              value={draft().model}
              disabled={props.disabled}
              required
              placeholder={t("settingsCore.modelsCustomModelPlaceholder")}
              onValueChange={(model) => updateDraft({ model })}
            />
          </div>
        </Show>
        <footer class="model-role-footer flex items-center justify-end gap-3">
          <div class="model-role-actions flex shrink-0 items-center gap-2">
            <Show when={props.checking}>
              <button type="button" class="quiet-button" onClick={props.onStop}>
                {t("settingsCore.modelsStopCheck")}
              </button>
            </Show>
            <Show
              when={needsPrimaryAction()}
              fallback={
                <button
                  type="submit"
                  class="quiet-button text-xs!"
                  disabled={props.disabled || !connection() || !draft().model.trim()}
                >
                  {t("settingsCore.modelsReCheck")}
                </button>
              }
            >
              <button
                type="submit"
                class="primary-button"
                disabled={props.disabled || !connection() || !draft().model.trim()}
              >
                {props.checking
                  ? t("settingsCore.modelsChecking")
                  : t("settingsCore.modelsSaveAndCheck")}
              </button>
            </Show>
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
                    explanation: localizedProbeExplanation(
                      checked().status,
                      connection()?.endpoint,
                    ),
                  })}
            </p>
          )}
        </Show>
      </form>
    </section>
  );
}
