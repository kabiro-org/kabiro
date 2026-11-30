import { Show } from "solid-js";
import { t } from "../i18n/client";
import { SettingsDialog } from "../ui/settings-dialog";
import type { EnvImportState } from "./settings-state";

type OpenImportState = Extract<EnvImportState, { kind: "open" }>;

export function EnvironmentImportPanel(props: {
  id: string;
  open: boolean;
  state: OpenImportState | undefined;
  canEditDraft: boolean;
  onTextChange(text: string): void;
  onShownChange(shown: boolean): void;
  onPreview(): void;
  onApply(entries: Array<{ name: string; value: string }>): void;
  onClose(): void;
}) {
  const previewEntries = () =>
    props.state?.result.kind === "preview" ? props.state.result.entries : [];
  const errorMessage = () =>
    props.state?.result.kind === "error" ? props.state.result.message : "";
  return (
    <SettingsDialog
      open={props.open && Boolean(props.state)}
      title={t("settingsCore.envImportButton")}
      subtitle={t("settingsCore.envImportSubtitle")}
      onClose={props.onClose}
    >
      <Show when={props.state}>
        {(current) => (
          <fieldset
            id={props.id}
            class="environment-import-dialog grid gap-3 border-0 p-0 m-0 min-w-0"
            aria-label={t("settingsCore.envImportFieldsetAria")}
            disabled={!props.canEditDraft}
          >
            <label class="control-field grid gap-2 text-xs min-w-0">
              {t("settingsCore.envImportPasteLabel")}
              <textarea
                ref={(element) =>
                  queueMicrotask(() => {
                    if (element.isConnected) element.focus();
                  })
                }
                aria-label={t("settingsCore.envImportPasteAria")}
                rows="5"
                class="environment-protected-value h-auto min-h-[var(--editor-format-control-height)] data-[masked=true]:[-webkit-text-security:disc]"
                data-masked={current().shown ? "false" : "true"}
                autocomplete="off"
                spellcheck={false}
                value={current().text}
                onInput={(event) => props.onTextChange(event.currentTarget.value)}
              />
            </label>
            <label class="control-check environment-check flex items-center gap-2 text-xs min-w-0 max-[600px]:min-h-11 pointer-coarse:min-h-11">
              <input
                type="checkbox"
                class="w-auto min-h-0 h-auto"
                checked={current().shown}
                onChange={(event) => props.onShownChange(event.currentTarget.checked)}
              />
              {t("settingsCore.envImportShowText")}
            </label>
            <Show when={previewEntries().length > 0}>
              <p class="model-settings-note my-2!">
                {t("settingsCore.envImportPreviewNote", {
                  names: previewEntries()
                    .map((item) => item.name)
                    .join(", "),
                })}
              </p>
            </Show>
            <Show when={errorMessage()}>
              <p role="alert" class="model-settings-error">
                {errorMessage()}
              </p>
            </Show>
            <div class="control-actions environment-inline-actions flex flex-wrap gap-2">
              <button
                type="button"
                class="quiet-button justify-self-start max-[600px]:min-h-11"
                onClick={props.onClose}
              >
                {t("settingsCore.envImportCancel")}
              </button>
              <button
                type="button"
                class="quiet-button justify-self-start max-[600px]:min-h-11"
                disabled={!current().text.trim()}
                onClick={props.onPreview}
              >
                {t("settingsCore.envImportPreview")}
              </button>
              <Show when={previewEntries().length > 0}>
                <button
                  type="button"
                  class="primary-button justify-self-start max-[600px]:min-h-11"
                  onClick={() => props.onApply(previewEntries())}
                >
                  {t("settingsCore.applyToDraft")}
                </button>
              </Show>
            </div>
          </fieldset>
        )}
      </Show>
    </SettingsDialog>
  );
}
