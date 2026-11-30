import { For, Show } from "solid-js";
import {
  type ModelConnectionView,
  type ModelProvider,
  modelProvider,
} from "#conversation-domain/model-connection";
import { t } from "../i18n/client";
import { SettingsCard } from "../ui/settings-controls";
import { SettingsDialog } from "../ui/settings-dialog";
import {
  type Catalogue,
  type ConnectionFormState,
  connectionLabel,
  isConnectionFormLocked,
} from "./connection-state";

type ActiveFormState = Extract<ConnectionFormState, { kind: "editing" | "saving" }>;

export function ModelConnectionCredentials(props: {
  active?: boolean;
  data: Catalogue;
  form: ConnectionFormState;
  saveError?: string;
  disabled: boolean;
  onAdd(): void;
  onEdit(connection: ModelConnectionView): void;
  onCancel(): void;
  onProviderChange(provider: ModelProvider): void;
  onKeyChange(value: string): void;
  onEndpointChange(value: string): void;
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
        <button type="button" class="quiet-button" disabled={locked()} onClick={props.onAdd}>
          {t("settingsCore.modelsAddConnection")}
        </button>
      }
    >
      <Show
        when={configuredConnections().length}
        fallback={
          <p class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
            {t("settingsCore.modelsNoConnections")}
          </p>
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

      <SettingsDialog
        open={props.active !== false && Boolean(activeForm())}
        title={
          activeForm()?.target
            ? t("settingsCore.modelsUpdateConnectionKeyTitle")
            : t("settingsCore.modelsAddConnection")
        }
        subtitle={t("settingsCore.modelsApiConnectionsDescription")}
        closeDisabled={props.form.kind === "saving"}
        onClose={props.onCancel}
      >
        <Show when={activeForm()}>
          {(form) => (
            <form
              class="model-credential-form grid grid-cols-[minmax(0,1fr)] gap-3 [&>details]:col-span-full [&>footer]:col-span-full"
              onSubmit={props.onSubmit}
            >
              <Show when={form().target}>
                {(entry) => (
                  <p class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
                    {t("settingsCore.modelsReplacingKeyNote", {
                      connection: connectionLabel(entry()),
                    })}
                  </p>
                )}
              </Show>
              <div class="model-role grid gap-1.5 border-t-0 py-0">
                <label
                  for="connection-provider"
                  class="grid gap-1 text-xs font-medium text-ink-muted"
                >
                  {t("settingsCore.modelsProviderLabel")}
                </label>
                <select
                  id="connection-provider"
                  class="w-full"
                  value={form().provider}
                  disabled={locked() || Boolean(form().target)}
                  onChange={(event) =>
                    props.onProviderChange(modelProvider.parse(event.currentTarget.value))
                  }
                >
                  <For each={props.data.providers}>
                    {(entry) => <option value={entry.provider}>{entry.label}</option>}
                  </For>
                </select>
              </div>
              <div class="model-role grid gap-1.5 border-t-0 py-0">
                <label for="connection-key" class="grid gap-1 text-xs font-medium text-ink-muted">
                  {t("settingsCore.modelsApiKeyLabel")}
                </label>
                <input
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
                  onInput={(event) => props.onKeyChange(event.currentTarget.value)}
                />
              </div>
              <div class="model-role grid gap-1.5 border-t-0 py-0">
                <label
                  for="connection-endpoint"
                  class="grid gap-1 text-xs font-medium text-ink-muted"
                >
                  {t("settingsCore.modelsEndpointLabel")}
                </label>
                <input
                  id="connection-endpoint"
                  class="w-full"
                  type="url"
                  value={form().endpoint}
                  disabled={locked()}
                  placeholder={t("settingsCore.modelsEndpointPlaceholder")}
                  onInput={(event) => props.onEndpointChange(event.currentTarget.value)}
                />
              </div>
              <Show when={props.saveError}>
                <p role="alert" class="model-settings-error mt-4 text-sm text-danger">
                  {props.saveError}
                </p>
              </Show>
              <footer class="model-settings-actions flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-4">
                <div class="control-actions ms-auto">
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
                </div>
              </footer>
            </form>
          )}
        </Show>
      </SettingsDialog>
    </SettingsCard>
  );
}
