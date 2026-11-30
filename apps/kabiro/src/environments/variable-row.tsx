import { createSignal, For, Show } from "solid-js";
import type { EnvironmentSettingsView, ProjectEnvironment } from "#project-domain/environment";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { SettingsDialog } from "../ui/settings-dialog";
import {
  type ActionMenuState,
  type EnvironmentGrant,
  type EnvironmentVariable,
  grants,
  isVariableChanged,
  type VariableEditorState,
} from "./settings-state";

function grantLabel(grant: EnvironmentGrant): string {
  return grant === "runtime"
    ? t("settingsCore.envGrantRuntime")
    : t("settingsCore.envGrantVerification");
}

function ProtectedValueField(props: {
  label: string;
  name: string;
  placeholder: string;
  value: string;
  onInput(value: string): void;
}) {
  const [shown, setShown] = createSignal(false);
  return (
    <div class="environment-value-field grid gap-2 min-w-0">
      <label class="control-field grid gap-2 text-xs min-w-0">
        {props.label}
        <textarea
          rows="2"
          class="environment-protected-value h-auto min-h-[var(--editor-format-control-height)] data-[masked=true]:[-webkit-text-security:disc]"
          data-masked={shown() ? "false" : "true"}
          aria-label={t("settingsCore.envValueForAria", { name: props.name })}
          autocomplete="off"
          spellcheck={false}
          placeholder={props.placeholder}
          value={props.value}
          onInput={(event) => props.onInput(event.currentTarget.value)}
        />
      </label>
      <label class="control-check environment-check flex items-center gap-2 text-xs min-w-0 max-[600px]:min-h-11 pointer-coarse:min-h-11">
        <input
          type="checkbox"
          class="w-auto min-h-0 h-auto"
          checked={shown()}
          onChange={(event) => setShown(event.currentTarget.checked)}
        />
        {t("settingsCore.envShowValue")}
      </label>
    </div>
  );
}

function EnvironmentVariableRow(props: {
  variable: EnvironmentVariable;
  changed: boolean;
  editing: boolean;
  menuExpanded: boolean;
  canManage: boolean;
  canEditDraft: boolean;
  onOpenMenu(opener: HTMLButtonElement): void;
  onOpenEdit(): void;
}) {
  return (
    <article
      class="environment-variable data-[editing=true]:bg-document"
      aria-label={props.variable.name || t("settingsCore.envNewVariable")}
      data-editing={props.editing ? "true" : undefined}
    >
      <div class="environment-variable-summary grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.5fr)_var(--space-8)] items-center gap-y-2 gap-x-3 min-h-10 py-2 px-4 text-sm max-[1100px]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_var(--space-8)] max-[600px]:grid-cols-[minmax(0,1fr)_var(--touch-target)] max-[600px]:gap-y-1 max-[600px]:gap-x-2 max-[600px]:py-4">
        <div class="environment-variable-identity flex items-baseline flex-wrap gap-y-1 gap-x-3 min-w-0 max-[600px]:col-[1] max-[600px]:row-[1]">
          <Show
            when={props.canManage}
            fallback={
              <span class="environment-variable-name min-w-0 font-mono wrap-anywhere">
                {props.variable.name || t("settingsCore.envNewVariable")}
              </span>
            }
          >
            <button
              type="button"
              class="environment-variable-name min-w-0 font-mono wrap-anywhere justify-self-start"
              disabled={!props.canEditDraft}
              onClick={props.onOpenEdit}
            >
              {props.variable.name || t("settingsCore.envNewVariable")}
            </button>
          </Show>
          <Show when={props.changed}>
            <span class="environment-variable-state text-ink-muted text-xs">
              {t("settingsCore.envVariableUnsaved")}
            </span>
          </Show>
        </div>
        <span
          class="environment-masked-value text-ink-muted max-[600px]:col-[1] max-[600px]:row-[2]"
          role="img"
          aria-label={t("settingsCore.envValueHiddenAria")}
        >
          <span aria-hidden="true">••••••••••••</span>
        </span>
        <span class="environment-variable-uses text-ink-muted wrap-anywhere leading-[var(--leading-body)] max-[1100px]:col-[1/3] max-[1100px]:row-[2] max-[1100px]:text-xs max-[600px]:col-[1] max-[600px]:row-[3]">
          {grants
            .filter((grant) => props.variable[grant])
            .map((grant) => grantLabel(grant))
            .join(" · ") || t("settingsCore.envNoAccess")}
        </span>
        <Show when={props.canManage}>
          <button
            type="button"
            class="bare-icon environment-actions-trigger justify-self-end hover:not-disabled:bg-chrome-hover max-[1100px]:col-[3] max-[1100px]:row-[1/3] max-[600px]:col-[2] max-[600px]:row-[1/4] max-[600px]:w-[var(--touch-target)]! max-[600px]:h-[var(--touch-target)]!"
            aria-label={t("settingsCore.envActionsForAria", {
              name: props.variable.name || t("settingsCore.envNewVariableLower"),
            })}
            aria-haspopup="menu"
            aria-expanded={props.menuExpanded ? "true" : "false"}
            disabled={!props.canEditDraft}
            onClick={(event) => props.onOpenMenu(event.currentTarget)}
          >
            <Icon name="more" />
          </button>
        </Show>
      </div>
    </article>
  );
}

export function EnvironmentVariableList(props: {
  environment: ProjectEnvironment;
  current: EnvironmentSettingsView;
  variables: EnvironmentVariable[];
  totalCount: number;
  visibleVariables: Array<{ variable: EnvironmentVariable; index: number }>;
  editor: VariableEditorState;
  menuState: ActionMenuState;
  canEditDraft: boolean;
  variableAccessID: string;
  onOpenMenu(index: number, button: HTMLButtonElement): void;
  onOpenEdit(index: number): void;
  onChangeVariable(index: number, patch: Partial<EnvironmentVariable>): void;
  onDoneEditing(): void;
  onClearFilters(): void;
}) {
  const editingIndex = () => (props.editor.kind === "editing" ? props.editor.index : undefined);
  const editingVariable = () => {
    const index = editingIndex();
    return index === undefined ? undefined : props.variables[index];
  };
  const editingSaved = () => {
    const variable = editingVariable();
    return variable ? props.current.variables.some((item) => item.name === variable.name) : false;
  };

  return (
    <>
      <fieldset
        class="environment-variable-list p-0 m-0 min-w-0 border border-line-subtle rounded-md bg-card shadow-card [&>.environment-variable+.environment-variable]:border-t [&>.environment-variable+.environment-variable]:border-line-subtle"
        aria-label={t("settingsCore.envVariablesListAria")}
      >
        <For each={props.visibleVariables} keyed={(entry) => entry.index}>
          {(entry) => (
            <EnvironmentVariableRow
              variable={entry().variable}
              changed={isVariableChanged(entry().variable, props.current)}
              editing={editingIndex() === entry().index}
              menuExpanded={props.menuState.open && props.menuState.index === entry().index}
              canManage={props.current.canManage}
              canEditDraft={props.canEditDraft}
              onOpenMenu={(button) => props.onOpenMenu(entry().index, button)}
              onOpenEdit={() => props.onOpenEdit(entry().index)}
            />
          )}
        </For>
        <Show when={props.totalCount === 0}>
          <div class="environment-empty grid justify-items-start gap-2 px-5 py-6 text-sm max-[600px]:px-4">
            <p class="m-0">
              {t("settingsCore.envEmptyTitle", {
                environment:
                  props.environment === "development"
                    ? t("settingsCore.envDevelopment")
                    : t("settingsCore.envMainPreview"),
              })}
            </p>
            <p class="model-settings-note m-0">
              {props.current.canManage
                ? t("settingsCore.envEmptyManagerHint")
                : t("settingsCore.envEmptyViewerHint")}
            </p>
          </div>
        </Show>
        <Show when={props.totalCount > 0 && props.visibleVariables.length === 0}>
          <div class="environment-empty grid justify-items-start gap-2 px-5 py-6 text-sm max-[600px]:px-4">
            <p class="m-0">{t("settingsCore.envNoFilterMatch")}</p>
            <button
              type="button"
              class="quiet-button justify-self-start"
              onClick={props.onClearFilters}
            >
              {t("settingsCore.envClearFilters")}
            </button>
          </div>
        </Show>
      </fieldset>

      <SettingsDialog
        open={Boolean(editingVariable()) && props.current.canManage}
        title={
          editingVariable()?.name
            ? t("settingsCore.envEditVariableTitle", { name: editingVariable()?.name ?? "" })
            : t("settingsCore.envAddVariable")
        }
        subtitle={t("settingsCore.envEditSubtitle")}
        onClose={props.onDoneEditing}
        footer={
          <button
            type="button"
            class="primary-button environment-editor-done col-span-full justify-self-start max-[600px]:min-h-11"
            onClick={props.onDoneEditing}
          >
            {t("settingsCore.envDoneEditing")}
          </button>
        }
      >
        <Show when={editingVariable()}>
          {(variable) => {
            const index = () => editingIndex() ?? 0;
            return (
              <fieldset
                class="environment-variable-dialog grid gap-3 border-0 p-0 m-0 min-w-0"
                disabled={!props.canEditDraft}
                aria-label={t("settingsCore.envEditVariable")}
              >
                <label class="control-field grid gap-2 text-xs min-w-0">
                  {t("settingsCore.envNameLabel")}
                  <input
                    ref={(element) =>
                      queueMicrotask(() => {
                        if (element.isConnected) element.focus();
                      })
                    }
                    class="h-auto max-[600px]:min-h-11"
                    aria-label={t("settingsCore.envVariableNameAria", { index: index() + 1 })}
                    autocomplete="off"
                    spellcheck={false}
                    placeholder="API_KEY"
                    value={variable().name}
                    onInput={(event) =>
                      props.onChangeVariable(index(), { name: event.currentTarget.value })
                    }
                  />
                </label>
                <ProtectedValueField
                  label={
                    editingSaved()
                      ? t("settingsCore.envReplaceValue")
                      : t("settingsCore.envValueLabel")
                  }
                  name={variable().name || t("settingsCore.envNewVariableLower")}
                  placeholder={
                    editingSaved()
                      ? t("settingsCore.envReplaceValuePlaceholder")
                      : t("settingsCore.envEnterValuePlaceholder")
                  }
                  value={variable().value ?? ""}
                  onInput={(value) => props.onChangeVariable(index(), { value })}
                />
                <fieldset
                  class="environment-grants flex flex-wrap gap-3 items-center self-center border-0 p-0 m-0 min-w-0"
                  aria-describedby={props.variableAccessID}
                >
                  <legend class="text-sm font-medium mb-2">
                    {t("settingsCore.envAvailableTo")}
                  </legend>
                  <For each={grants}>
                    {(grant) => (
                      <label class="control-check flex items-center gap-2 text-xs min-w-0 max-[600px]:min-h-11 pointer-coarse:min-h-11">
                        <input
                          type="checkbox"
                          class="w-auto min-h-0 h-auto"
                          checked={variable()[grant]}
                          onChange={(event) =>
                            props.onChangeVariable(index(), {
                              [grant]: event.currentTarget.checked,
                            })
                          }
                        />
                        {grantLabel(grant)}
                      </label>
                    )}
                  </For>
                </fieldset>
                <p
                  id={props.variableAccessID}
                  class="environment-access-note model-settings-note col-span-full m-0 max-w-[70ch] wrap-anywhere leading-[var(--leading-body)]"
                >
                  {t("settingsCore.envAccessNote")}
                </p>
              </fieldset>
            );
          }}
        </Show>
      </SettingsDialog>
    </>
  );
}
