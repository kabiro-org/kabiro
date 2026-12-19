import { createSignal, For, Show } from "solid-js";
import type { EnvironmentSettingsView, ProjectEnvironment } from "#domain/project";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { ENV_CHECK_LABEL_CLASS, ENV_PROTECTED_TEXTAREA_CLASS, focusOnMount } from "./controls";
import {
  type EnvironmentVariable,
  grantLabel,
  grants,
  isVariableChanged,
  type VariableEditorState,
} from "./settings-state";

const ENV_EMPTY_CLASS =
  "environment-empty grid justify-items-start gap-2 px-5 py-6 text-sm max-[600px]:px-4";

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
        <Textarea
          rows={2}
          class={ENV_PROTECTED_TEXTAREA_CLASS}
          data-masked={shown() ? "false" : "true"}
          aria-label={t("settingsCore.envValueForAria", { name: props.name })}
          autocomplete="off"
          spellcheck={false}
          placeholder={props.placeholder}
          value={props.value}
          onValueChange={props.onInput}
        />
      </label>
      <label class={ENV_CHECK_LABEL_CLASS}>
        <Checkbox checked={shown()} onCheckedChange={(checked) => setShown(checked === true)} />
        {t("settingsCore.envShowValue")}
      </label>
    </div>
  );
}

function EnvironmentVariableRow(props: {
  variable: EnvironmentVariable;
  changed: boolean;
  editing: boolean;
  canManage: boolean;
  canEditDraft: boolean;
  onOpenEdit(): void;
  onRemove(): void;
}) {
  const displayName = () => props.variable.name || t("settingsCore.envNewVariable");
  return (
    <article
      class="environment-variable data-[editing=true]:bg-document"
      aria-label={displayName()}
      data-editing={props.editing ? "true" : undefined}
    >
      <div class="environment-variable-summary grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.5fr)_var(--space-8)] items-center gap-y-2 gap-x-3 min-h-10 py-2 px-4 text-sm max-[1100px]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_var(--space-8)] max-[600px]:grid-cols-[minmax(0,1fr)_var(--touch-target)] max-[600px]:gap-y-1 max-[600px]:gap-x-2 max-[600px]:py-4">
        <div class="environment-variable-identity flex items-baseline flex-wrap gap-y-1 gap-x-3 min-w-0 max-[600px]:col-[1] max-[600px]:row-[1]">
          <Show
            when={props.canManage}
            fallback={
              <span class="environment-variable-name min-w-0 font-mono wrap-anywhere">
                {displayName()}
              </span>
            }
          >
            <button
              type="button"
              class="environment-variable-name min-w-0 font-mono wrap-anywhere justify-self-start"
              disabled={!props.canEditDraft}
              onClick={() => props.onOpenEdit()}
            >
              {displayName()}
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
            .map(grantLabel)
            .join(" · ") || t("settingsCore.envNoAccess")}
        </span>
        <Show when={props.canManage}>
          <Menu>
            <MenuTrigger
              class="bare-icon environment-actions-trigger justify-self-end hover:not-disabled:bg-chrome-hover max-[1100px]:col-[3] max-[1100px]:row-[1/3] max-[600px]:col-[2] max-[600px]:row-[1/4] max-[600px]:w-[var(--touch-target)]! max-[600px]:h-[var(--touch-target)]!"
              aria-label={t("common.actionsForNamed", {
                name: props.variable.name || t("settingsCore.envNewVariableLower"),
              })}
              disabled={!props.canEditDraft}
            >
              <Icon name="more" />
            </MenuTrigger>
            <MenuContent
              class="environment-actions-menu min-w-[11rem] max-w-[calc(100vw-var(--space-4))]"
              align="end"
              sideOffset={8}
              aria-label={t("settingsCore.envVariableActionsAria")}
            >
              <MenuItem
                value="edit"
                class="min-h-[var(--control-height)] px-3 py-1.5 font-normal"
                disabled={!props.canEditDraft}
                onSelect={props.onOpenEdit}
              >
                {t("settingsCore.envEditVariable")}
              </MenuItem>
              <MenuItem
                value="remove"
                class="danger-link min-h-[var(--control-height)] px-3 py-1.5 font-normal"
                destructive={true}
                data-danger="true"
                disabled={!props.canEditDraft}
                onSelect={props.onRemove}
              >
                {t("settingsCore.envRemoveVariable")}
              </MenuItem>
            </MenuContent>
          </Menu>
        </Show>
      </div>
    </article>
  );
}

export function EnvironmentQuickAddBar(props: {
  disabled: boolean;
  onQuickAdd(name: string, value: string): void;
  onPasteEnv(text: string): boolean;
}) {
  const [quickName, setQuickName] = createSignal("");
  const [quickValue, setQuickValue] = createSignal("");

  function submitQuickAdd() {
    const trimmed = quickName().trim();
    if (!trimmed || props.disabled) return;
    props.onQuickAdd(trimmed, quickValue());
    setQuickName("");
    setQuickValue("");
  }

  const submitOnEnter = (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submitQuickAdd();
  };

  return (
    <div class="environment-quick-add grid gap-1.5 px-4 py-3 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]">
      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-center gap-2 max-[640px]:grid-cols-[minmax(0,1fr)]">
        <Input
          type="text"
          autocomplete="off"
          spellcheck={false}
          disabled={props.disabled}
          aria-label={t("common.name")}
          placeholder={t("settingsCore.envQuickAddKeyPlaceholder")}
          value={quickName()}
          onValueChange={setQuickName}
          onPaste={(event) => {
            const pasted = event.clipboardData?.getData("text") ?? "";
            if ((pasted.includes("\n") || pasted.includes("=")) && props.onPasteEnv(pasted)) {
              event.preventDefault();
              setQuickName("");
              setQuickValue("");
            }
          }}
          onKeyDown={submitOnEnter}
        />
        <Input
          type="password"
          autocomplete="new-password"
          spellcheck={false}
          disabled={props.disabled}
          aria-label={t("settingsCore.envValueLabel")}
          placeholder={t("settingsCore.envValueLabel")}
          value={quickValue()}
          onValueChange={setQuickValue}
          onKeyDown={submitOnEnter}
        />
        <button
          type="button"
          class="quiet-button"
          disabled={props.disabled || !quickName().trim()}
          onClick={submitQuickAdd}
        >
          {t("common.add")}
        </button>
      </div>
      <small class="text-xs text-ink-muted">{t("settingsCore.envQuickAddHint")}</small>
    </div>
  );
}

export function EnvironmentVariableList(props: {
  environment: ProjectEnvironment;
  current: EnvironmentSettingsView;
  totalCount: number;
  visibleVariables: Array<{ variable: EnvironmentVariable; index: number }>;
  editor: VariableEditorState;
  canEditDraft: boolean;
  variableAccessID: string;
  onQuickAdd(name: string, value: string): void;
  onPasteEnv(text: string): boolean;
  onOpenEdit(index: number): void;
  onRemove(index: number): void;
  onChangeVariable(index: number, patch: Partial<EnvironmentVariable>): void;
  onDoneEditing(): void;
  onClearFilters(): void;
}) {
  const editingIndex = () => (props.editor.kind === "editing" ? props.editor.index : undefined);
  const isSavedVariable = (variable: EnvironmentVariable) =>
    props.current.variables.some((item) => item.name === variable.name);

  return (
    <fieldset
      class="environment-variable-list p-0 m-0 min-w-0 border border-line-subtle rounded-md bg-card shadow-card [&>.environment-variable+.environment-variable]:border-t [&>.environment-variable+.environment-variable]:border-line-subtle"
      aria-label={t("settingsCore.envVariablesListAria")}
    >
      <Show when={props.current.canManage}>
        <EnvironmentQuickAddBar
          disabled={!props.canEditDraft}
          onQuickAdd={props.onQuickAdd}
          onPasteEnv={props.onPasteEnv}
        />
      </Show>

      <For each={props.visibleVariables} keyed={(entry) => entry.index}>
        {(entry) => {
          const isEditing = () => editingIndex() === entry().index && props.current.canManage;
          const saved = () => isSavedVariable(entry().variable);
          return (
            <div class="environment-variable">
              <EnvironmentVariableRow
                variable={entry().variable}
                changed={isVariableChanged(entry().variable, props.current)}
                editing={isEditing()}
                canManage={props.current.canManage}
                canEditDraft={props.canEditDraft}
                onOpenEdit={() =>
                  isEditing() ? props.onDoneEditing() : props.onOpenEdit(entry().index)
                }
                onRemove={() => props.onRemove(entry().index)}
              />
              <Show when={isEditing()}>
                <div class="border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] px-4 py-3.5">
                  <fieldset
                    class="environment-variable-dialog grid gap-3 border-0 p-0 m-0 min-w-0"
                    disabled={!props.canEditDraft}
                    aria-label={t("settingsCore.envEditVariable")}
                  >
                    <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
                      <label class="control-field grid gap-1.5 text-xs min-w-0">
                        {t("common.name")}
                        <Input
                          ref={focusOnMount}
                          class="h-auto max-[600px]:min-h-11"
                          aria-label={t("settingsCore.envVariableNameAria", {
                            index: entry().index + 1,
                          })}
                          autocomplete="off"
                          spellcheck={false}
                          placeholder="API_KEY"
                          value={entry().variable.name}
                          onValueChange={(name) => props.onChangeVariable(entry().index, { name })}
                        />
                      </label>
                      <ProtectedValueField
                        label={t(
                          saved() ? "settingsCore.envReplaceValue" : "settingsCore.envValueLabel",
                        )}
                        name={entry().variable.name || t("settingsCore.envNewVariableLower")}
                        placeholder={t(
                          saved()
                            ? "settingsCore.envReplaceValuePlaceholder"
                            : "settingsCore.envEnterValuePlaceholder",
                        )}
                        value={entry().variable.value ?? ""}
                        onInput={(value) => props.onChangeVariable(entry().index, { value })}
                      />
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-3">
                      <fieldset
                        class="environment-grants flex flex-wrap gap-3 items-center self-center border-0 p-0 m-0 min-w-0"
                        aria-describedby={props.variableAccessID}
                      >
                        <legend class="sr-only">{t("common.availableTo")}</legend>
                        <For each={grants}>
                          {(grant) => (
                            <label class="control-check flex items-center gap-2 text-xs min-w-0">
                              <Checkbox
                                checked={entry().variable[grant]}
                                onCheckedChange={(checked) =>
                                  props.onChangeVariable(entry().index, {
                                    [grant]: checked === true,
                                  })
                                }
                              />
                              {grantLabel(grant)}
                            </label>
                          )}
                        </For>
                      </fieldset>
                      <button
                        type="button"
                        class="quiet-button environment-editor-done"
                        onClick={() => props.onDoneEditing()}
                      >
                        {t("settingsCore.envDoneEditing")}
                      </button>
                    </div>
                    <p
                      id={props.variableAccessID}
                      class="environment-access-note model-settings-note m-0 max-w-[70ch] wrap-anywhere leading-[var(--leading-body)]"
                    >
                      {t("settingsCore.envAccessNote")}
                    </p>
                  </fieldset>
                </div>
              </Show>
            </div>
          );
        }}
      </For>
      <Show when={props.totalCount === 0}>
        <div class={ENV_EMPTY_CLASS}>
          <p class="m-0">
            {t("settingsCore.envEmptyTitle", {
              environment: t(
                props.environment === "development"
                  ? "common.development"
                  : "settingsCore.envMainPreview",
              ),
            })}
          </p>
          <p class="model-settings-note m-0">
            {t(
              props.current.canManage
                ? "settingsCore.envEmptyManagerHint"
                : "settingsCore.envEmptyViewerHint",
            )}
          </p>
        </div>
      </Show>
      <Show when={props.totalCount > 0 && props.visibleVariables.length === 0}>
        <div class={ENV_EMPTY_CLASS}>
          <p class="m-0">{t("settingsCore.envNoFilterMatch")}</p>
          <button
            type="button"
            class="quiet-button justify-self-start"
            onClick={() => props.onClearFilters()}
          >
            {t("common.clearFilters")}
          </button>
        </div>
      </Show>
    </fieldset>
  );
}
