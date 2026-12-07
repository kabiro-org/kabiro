import { For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Checkbox } from "../ui/checkbox";
import { Input, Textarea } from "../ui/input";
import type { MonitoringSettingsState } from "./settings-state";

export function MonitoringHookEditor(props: {
  state: MonitoringSettingsState;
  onOpenMCP: () => void;
}) {
  const sourcesHelpId = `input-sources-${crypto.randomUUID()}`;
  const current = () => props.state.editState();
  const draft = () => current()?.draft;

  return (
    <Show when={draft()}>
      {(activeDraft) => (
        <form
          class="input-editor grid gap-4 max-w-[680px]"
          aria-label={t("settingsOps.monitoringConfigAria")}
          onSubmit={(event) => props.state.save(event)}
        >
          <Show when={!props.state.draftHere()}>
            <p role="alert" class="m-0 wrap-anywhere max-w-[70ch]">
              {t("settingsOps.monitoringDraftWrongProject", { project: activeDraft().projectName })}
            </p>
          </Show>
          <fieldset class="grid gap-4 min-w-0 border-0 p-0 m-0" disabled={!props.state.editable()}>
            <label class="control-field">
              {t("settingsOps.fieldName")}
              <Input
                required
                maxlength={100}
                value={activeDraft().input.name}
                placeholder={t("settingsOps.monitoringNamePlaceholder")}
                onValueChange={(name) => props.state.change({ name })}
              />
            </label>
            <label class="control-field">
              {t("settingsOps.monitoringFieldTask")}
              <Textarea
                required
                class="min-h-[156px]"
                rows={4}
                maxlength={6000}
                value={activeDraft().input.instructions}
                onValueChange={(instructions) => props.state.change({ instructions })}
              />
            </label>
            <fieldset
              class="input-sources grid gap-2 min-w-0 border-x-0 border-b-0 border-t border-line-subtle pt-3 pb-0 px-0 m-0"
              aria-describedby={sourcesHelpId}
            >
              <legend class="font-medium mb-2">
                {t("settingsOps.monitoringConnectedSources")}
              </legend>
              <div class="input-chips flex flex-wrap items-center gap-2">
                <For each={props.state.selectedIds()}>
                  {(id) => (
                    <button
                      type="button"
                      class="input-chip inline-flex items-center gap-2 min-h-[var(--control-height)] max-w-full bg-accent border-0 rounded-pill py-1 px-2 text-sm wrap-anywhere text-left shadow-none transition-[background] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-accent-strong"
                      aria-label={t("settingsOps.monitoringRemoveSourceAria", {
                        name: props.state.sourceName(id),
                      })}
                      onClick={() => props.state.toggleSource(id)}
                    >
                      {props.state.sourceName(id)}
                      <Icon name="close" />
                    </button>
                  )}
                </For>
                <button
                  type="button"
                  class="workspace-action"
                  aria-expanded={current()?.sourcePickerOpen ? "true" : "false"}
                  onClick={() => props.state.setSourcePickerOpen(!current()?.sourcePickerOpen)}
                >
                  {t("settingsOps.monitoringAddSourceBtn")}
                </button>
              </div>
              <Show when={current()?.sourcePickerOpen}>
                <fieldset
                  class="input-source-picker grid gap-0 min-w-0 border-0 m-0 py-1 px-3 bg-input rounded-sm"
                  aria-label={t("settingsOps.monitoringAvailableSourcesAria")}
                >
                  <For each={props.state.available()}>
                    {(source) => (
                      <label class="flex items-start gap-3 min-h-11 py-2 border-b border-line-subtle font-normal pointer-coarse:min-h-11">
                        <Checkbox
                          checked={props.state.selectedIds().includes(source.id)}
                          onCheckedChange={() => props.state.toggleSource(source.id)}
                        />
                        <span>
                          {props.state.sourceName(source.id)}
                          <small class="block text-ink-muted text-xs">
                            {t("settingsOps.monitoringSourceScopeConnection", {
                              scope:
                                source.scope === "system"
                                  ? t("settingsOps.scopeKabiro")
                                  : t("settingsOps.scopeProject"),
                            })}
                          </small>
                        </span>
                      </label>
                    )}
                  </For>
                  <Show when={!props.state.available().length}>
                    <p class="m-0 wrap-anywhere max-w-[70ch] py-3">
                      {t("settingsOps.monitoringNoSources")}
                    </p>
                  </Show>
                  <button
                    type="button"
                    class="workspace-action justify-self-start my-1"
                    onClick={props.onOpenMCP}
                  >
                    {t("settingsOps.mcpConnectServiceHeading")}
                  </button>
                </fieldset>
              </Show>
              <p
                class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs"
                id={sourcesHelpId}
              >
                {props.state.selectedIds().length
                  ? t("settingsOps.monitoringSourcesSelectedHelp")
                  : props.state.inherited().length
                    ? t("settingsOps.monitoringSourcesInheritedHelp", {
                        sources: props.state
                          .inherited()
                          .map((source) => props.state.sourceName(source.id))
                          .join(", "),
                      })
                    : t("settingsOps.monitoringSourcesDefaultsHelp")}
              </p>
              <Show
                when={props.state
                  .selectedIds()
                  .some((id) => !props.state.available().some((source) => source.id === id))}
              >
                <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger">
                  {t("settingsOps.monitoringSourceUnavailableError")}
                </p>
              </Show>
            </fieldset>
            <section
              class="input-advanced grid gap-2 border-t border-line-subtle pt-3"
              aria-label={t("settingsOps.monitoringOtelAria")}
            >
              <label class="control-check">
                <Checkbox
                  checked={activeDraft().input.captureOtelPayloads}
                  onCheckedChange={(checked) =>
                    props.state.change({ captureOtelPayloads: checked === true })
                  }
                />
                <span>{t("settingsOps.monitoringCaptureOtelPayloads")}</span>
              </label>
              <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                {t("settingsOps.monitoringCaptureOtelPayloadsHelp")}
              </p>
            </section>
            <section
              class="input-advanced grid gap-2 border-t border-line-subtle pt-3"
              aria-label={t("settingsOps.monitoringAutoImplAria")}
            >
              <label class="control-check">
                <Checkbox
                  checked={props.state.automatic()}
                  disabled={!props.state.view()?.canDelegate && !props.state.automatic()}
                  onCheckedChange={(checked) =>
                    props.state.change({
                      delegation:
                        checked === true ? "application-fix-and-delivery" : "prepare-ticket",
                    })
                  }
                />
                <span>{t("settingsOps.monitoringEnableAutofix")}</span>
              </label>
              <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                {t("settingsOps.monitoringAutofixDesc")}
              </p>
              <Show when={props.state.automatic()}>
                <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                  {t("settingsOps.monitoringAutofixEligibility")}
                </p>
                <Show when={!props.state.selected().length}>
                  <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger">
                    {t("settingsOps.monitoringAutofixNeedSource")}
                  </p>
                </Show>
                <label class="control-check">
                  <Checkbox
                    checked={current()?.confirmedBasis === props.state.basis()}
                    onCheckedChange={(checked) =>
                      props.state.setConfirmedBasis(checked === true ? props.state.basis() : "")
                    }
                  />
                  <span>{t("settingsOps.monitoringAutofixAuthorize")}</span>
                </label>
              </Show>
              <Show when={!props.state.view()?.canDelegate}>
                <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                  {t("settingsOps.monitoringAutofixRequiresAccess")}
                </p>
              </Show>
            </section>
          </fieldset>
          <Show when={props.state.error()}>
            <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger" role="alert">
              {props.state.error()}
            </p>
          </Show>
          <footer class="input-form-actions flex items-center justify-end gap-3 border-t border-line-subtle pt-3">
            <button
              type="button"
              class="workspace-action"
              disabled={props.state.blocked()}
              onClick={() => props.state.cancelEdit()}
            >
              {t("common.cancel")}
            </button>
            <button type="submit" class="primary-button" disabled={!props.state.canSave()}>
              {activeDraft().input.expectedVersion
                ? t("settingsOps.monitoringSaveAndEnableBtn")
                : t("settingsOps.monitoringCreateInputBtn")}
            </button>
          </footer>
        </form>
      )}
    </Show>
  );
}
