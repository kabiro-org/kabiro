import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  type ModelConnectionView,
  type ModelConnectionWrite,
  type ModelProbeResult,
  type ModelProvider,
  modelProvider,
} from "#domain/conversation/model-connection";
import type { ModelSettingsView } from "#domain/conversation/model-settings";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import {
  adoptDeploymentModelConnection,
  getModelConnection,
  getModelConnections,
  saveModelConnection,
  selectModelRole,
} from "../../platform/server-functions/models";
import { serverCall } from "../../platform/server-functions/result";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCard } from "../../app/ui/settings-controls";
import {
  type Catalogue,
  type ConnectionFormState,
  connectionLabel,
  isConnectionFormLocked,
  isProbingRole,
  type ModelRole,
  type PendingAdoption,
  type PendingCheck,
  type ProbeActivity,
  type RoleSelection,
  startEditingConnection,
} from "./connection-state";
import { ModelRoleSettingsCard } from "./role-settings-card";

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
  settings: ModelSettingsView;
  disabled: boolean;
  onChange: () => Promise<void>;
  onBusy: (value: boolean) => void;
}) {
  const [data, setData] = createSignal<Catalogue>();
  const [form, setForm] = createSignal<ConnectionFormState>({ kind: "viewing", saved: false });
  const [probe, setProbe] = createSignal<ProbeActivity>({ kind: "idle" });
  const [error, setError] = createSignal("");
  const [resetDrafts, setResetDrafts] = createSignal(0);
  let disposed = false;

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

  async function load() {
    const value = await serverCall(getModelConnections({ data: [] }));
    if (!disposed) setData(value);
  }

  createEffect(
    () => true,
    () => {
      void load().catch((cause: unknown) => {
        if (!disposed)
          setError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("settingsCore.modelsLoadConnectionsFailed"),
          );
      });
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
    setError("");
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
    setError("");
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
      await load();
      if (disposed) return;
      updateForm({ kind: "viewing", saved: true });
    } catch (cause) {
      if (disposed) return;
      const unlock = await shouldUnlockFailedSave(cause, write);
      if (disposed) return;
      setError(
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
    if (disabled()) return undefined;
    setError("");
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
        if (!disposed) setData((previous) => upsertCatalogueConnection(previous, saved));
      }
      pendingCheck = nextPendingCheck(pendingCheck, {
        settingsVersion: props.settings.version,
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
        await Promise.all([load(), props.onChange()]);
        return result;
      }
    } catch (cause) {
      if (!disposed) setError(formatProbeError(cause, abort.signal.aborted));
    } finally {
      if (!disposed) updateProbe({ kind: "idle", pendingAdoption, pendingCheck });
    }
    return undefined;
  }

  return (
    <section
      class="model-provider-setup mb-0 grid max-w-[var(--settings-canvas-max,52rem)] gap-4 [&_h3]:m-0 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-ink [&_input:not([type='checkbox'])]:w-full"
      aria-label={t("settingsCore.modelsKabiroAria")}
    >
      <Show
        when={data()}
        fallback={<p role="status">{t("settingsCore.modelsLoadingConnections")}</p>}
      >
        {(current) => (
          <>
            <div class="model-defaults grid rounded-md border border-line-subtle bg-card shadow-card [&>.model-default-row+.model-default-row]:border-t [&>.model-default-row+.model-default-row]:border-line-subtle">
              <For each={["planning", "build"] as const}>
                {(role) => (
                  <ModelRoleSettingsCard
                    role={role}
                    data={current()}
                    settings={props.settings}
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
              data={current()}
              form={form()}
              saveError={form().kind !== "viewing" ? error() : ""}
              disabled={disabled()}
              onAdd={() => beginEdit()}
              onEdit={(entry) => beginEdit(entry)}
              onCancel={() => {
                setError("");
                setForm({ kind: "viewing", saved: false });
              }}
              onPatch={patchEditingForm}
              onSubmit={(event) => void saveConnection(event)}
            />
          </>
        )}
      </Show>
      <Show when={error() && form().kind === "viewing"}>
        <div class="model-settings-error mt-4 text-sm text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={disabled()}
            onClick={() => {
              void Promise.all([load(), props.onChange()])
                .then(() => {
                  if (!disposed) {
                    setResetDrafts((value) => value + 1);
                    setError("");
                  }
                })
                .catch(() => {});
            }}
          >
            {t("settingsCore.reloadSettings")}
          </button>
        </div>
      </Show>
    </section>
  );
}
