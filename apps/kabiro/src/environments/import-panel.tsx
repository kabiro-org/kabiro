import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/input";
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
    <Show when={props.open && props.state}>
      {(current) => (
        <fieldset
          id={props.id}
          class="environment-import-dialog grid gap-3 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 m-0 min-w-0"
          aria-label={t("settingsCore.envImportFieldsetAria")}
          disabled={!props.canEditDraft}
        >
          <div class="grid gap-0.5">
            <strong class="text-sm font-semibold text-ink">
              {t("settingsCore.envImportButton")}
            </strong>
            <small class="text-xs text-ink-muted">{t("settingsCore.envImportSubtitle")}</small>
          </div>
          <label class="control-field grid gap-2 text-xs min-w-0">
            {t("settingsCore.envImportPasteLabel")}
            <Textarea
              ref={(element) =>
                queueMicrotask(() => {
                  if (element.isConnected) element.focus();
                })
              }
              aria-label={t("settingsCore.envImportPasteAria")}
              rows={5}
              class="environment-protected-value h-auto min-h-[var(--editor-format-control-height)] data-[masked=true]:[-webkit-text-security:disc]"
              data-masked={current().shown ? "false" : "true"}
              autocomplete="off"
              spellcheck={false}
              value={current().text}
              onValueChange={props.onTextChange}
            />
          </label>
          <label class="control-check environment-check flex items-center gap-2 text-xs min-w-0 max-[600px]:min-h-11 pointer-coarse:min-h-11">
            <Checkbox
              checked={current().shown}
              onCheckedChange={(checked) => props.onShownChange(checked === true)}
            />
            {t("settingsCore.envImportShowText")}
          </label>
          <Show when={previewEntries().length > 0}>
            <p class="model-settings-note my-1!">
              {t("settingsCore.envImportPreviewNote", {
                names: previewEntries()
                  .map((item) => item.name)
                  .join(", "),
              })}
            </p>
          </Show>
          <Show when={errorMessage()}>
            <p role="alert" class="model-settings-error m-0">
              {errorMessage()}
            </p>
          </Show>
          <div class="control-actions environment-inline-actions flex flex-wrap justify-end gap-2 pt-2 border-t border-line-subtle">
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
  );
}
