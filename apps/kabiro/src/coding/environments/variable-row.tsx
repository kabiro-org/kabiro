import { createSignal, For, Show } from "solid-js";
import {
  type EnvironmentSettingsView,
  type ProjectEnvironment,
  parseEnvironmentPaste,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { type EnvironmentVariable, grantLabel, grants, isVariableChanged } from "./settings-state";

const ENV_PROTECTED_TEXTAREA =
  "environment-protected-value h-auto min-h-[var(--editor-format-control-height)] data-[masked=true]:[-webkit-text-security:disc]";
const ENV_CHECK_LABEL =
  "control-check environment-check flex items-center gap-2 text-xs min-w-0 max-[600px]:min-h-11 pointer-coarse:min-h-11";
const ENV_EMPTY =
  "environment-empty grid justify-items-start gap-2 px-5 py-6 text-sm max-[600px]:px-4";
const LIST_FRAME =
  "environment-variable-list p-0 m-0 min-w-0 border-y border-line-subtle bg-transparent [&>.environment-variable+.environment-variable]:border-t [&>.environment-variable+.environment-variable]:border-line-subtle";
const SECRET_RE = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE)(?:_|$)/i;

const focusOnMount = (el: HTMLElement) =>
  queueMicrotask(() => {
    if (el.isConnected) el.focus();
  });

function QuickAddBar(props: {
  disabled: boolean;
  onQuickAdd(name: string, value: string): void;
  onPasteEnv(text: string): boolean;
}) {
  const [name, setName] = createSignal("");
  const [value, setValue] = createSignal("");
  const submit = () => {
    const trimmed = name().trim();
    if (!trimmed || props.disabled) return;
    props.onQuickAdd(trimmed, value());
    setName("");
    setValue("");
  };
  const onEnter = (e: KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    submit();
  };
  return (
    <div class="environment-quick-add grid gap-1.5 border-b border-line-subtle bg-subpane px-3 py-3">
      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-center gap-2 max-[640px]:grid-cols-[minmax(0,1fr)]">
        <Input
          type="text"
          autocomplete="off"
          spellcheck={false}
          disabled={props.disabled}
          aria-label={t("common.name")}
          placeholder={t("settingsCore.envQuickAddKeyPlaceholder")}
          value={name()}
          onValueChange={setName}
          onPaste={(e) => {
            const pasted = e.clipboardData?.getData("text") ?? "";
            if ((pasted.includes("\n") || pasted.includes("=")) && props.onPasteEnv(pasted)) {
              e.preventDefault();
              setName("");
              setValue("");
            }
          }}
          onKeyDown={onEnter}
        />
        <Input
          type="password"
          autocomplete="new-password"
          spellcheck={false}
          disabled={props.disabled}
          aria-label={t("settingsCore.envValueLabel")}
          placeholder={t("settingsCore.envValueLabel")}
          value={value()}
          onValueChange={setValue}
          onKeyDown={onEnter}
        />
        <button
          type="button"
          class="quiet-button"
          disabled={props.disabled || !name().trim()}
          onClick={submit}
        >
          {t("common.add")}
        </button>
      </div>
      <small class="text-xs text-ink-muted">{t("settingsCore.envQuickAddHint")}</small>
    </div>
  );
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
    <div class="environment-value-field grid min-w-0 gap-2">
      <label class="control-field grid min-w-0 gap-2 text-xs">
        {props.label}
        <Textarea
          rows={2}
          class={ENV_PROTECTED_TEXTAREA}
          data-masked={shown() ? "false" : "true"}
          aria-label={t("settingsCore.envValueForAria", { name: props.name })}
          autocomplete="off"
          spellcheck={false}
          placeholder={props.placeholder}
          value={props.value}
          onValueChange={props.onInput}
        />
      </label>
      <label class={ENV_CHECK_LABEL}>
        <Checkbox checked={shown()} onCheckedChange={(c) => setShown(c === true)} />
        {t("settingsCore.envShowValue")}
      </label>
    </div>
  );
}

export type SetupEnvEntry = { name: string; defaultValue: string; secretLike: boolean };

export type EnvironmentEditorProps =
  | {
      mode: "settings";
      environment: ProjectEnvironment;
      current: EnvironmentSettingsView;
      totalCount: number;
      visibleVariables: Array<{ variable: EnvironmentVariable; index: number }>;
      editingIndex: number | undefined;
      canEditDraft: boolean;
      variableAccessID: string;
      onQuickAdd(name: string, value: string): void;
      onPasteEnv(text: string): boolean;
      onOpenEdit(index: number): void;
      onRemove(index: number): void;
      onChangeVariable(index: number, patch: Partial<EnvironmentVariable>): void;
      onDoneEditing(): void;
      onClearSearch(): void;
    }
  | {
      mode: "setup";
      hints: readonly SetupEnvEntry[];
      values: Readonly<Record<string, string>>;
      disabled?: boolean | undefined;
      onChange(name: string, value: string): void;
      onMergeEntries(entries: readonly { name: string; value: string }[]): void;
    };

export function EnvironmentEditor(props: EnvironmentEditorProps) {
  if (props.mode === "setup") {
    const [extraNames, setExtraNames] = createSignal<string[]>([]);
    const [revealed, setRevealed] = createSignal<Record<string, boolean>>({});
    const rows = () => {
      const map = new Map<string, SetupEnvEntry>();
      for (const h of props.hints) if (!map.has(h.name)) map.set(h.name, h);
      for (const n of extraNames())
        if (!map.has(n)) map.set(n, { name: n, defaultValue: "", secretLike: SECRET_RE.test(n) });
      return [...map.values()];
    };
    const valueFor = (e: SetupEnvEntry) =>
      Object.hasOwn(props.values, e.name) ? (props.values[e.name] ?? "") : e.defaultValue;
    const applyEntries = (entries: readonly { name: string; value: string }[]) => {
      if (!entries.length) return;
      const hintNames = new Set(props.hints.map((h) => h.name));
      const added = entries.map((e) => e.name).filter((n) => !hintNames.has(n));
      if (added.length) setExtraNames((prev) => [...new Set([...prev, ...added])]);
      props.onMergeEntries(entries);
    };
    return (
      <div class="grid gap-2">
        <span class="text-xs text-ink-muted">
          {t("settingsCore.setupAutoProposalEnvHints")} ({rows().length} ·{" "}
          {rows().filter((r) => valueFor(r).trim().length > 0).length} filled)
        </span>
        <fieldset class={LIST_FRAME} aria-label={t("settingsCore.envVariablesListAria")}>
          <QuickAddBar
            disabled={Boolean(props.disabled)}
            onQuickAdd={(name, value) => applyEntries([{ name, value }])}
            onPasteEnv={(text) => {
              try {
                const parsed = parseEnvironmentPaste(text);
                if (!parsed.length) return false;
                applyEntries(parsed);
                return true;
              } catch {
                return false;
              }
            }}
          />
          <Show when={rows().length > 0}>
            <div class="max-h-60 divide-y divide-line-subtle overflow-auto">
              <For each={rows()} keyed={(e) => e.name}>
                {(entry) => {
                  const isShown = () => Boolean(revealed()[entry().name]);
                  return (
                    <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] items-center gap-2 px-4 py-2 text-xs">
                      <span class="truncate font-mono text-ink" title={entry().name}>
                        {entry().name}
                      </span>
                      <Input
                        type={entry().secretLike && !isShown() ? "password" : "text"}
                        autocomplete="off"
                        spellcheck={false}
                        disabled={props.disabled}
                        aria-label={t("settingsCore.envValueForAria", { name: entry().name })}
                        placeholder={
                          entry().secretLike ? "••••••••" : t("settingsCore.envValueLabel")
                        }
                        value={valueFor(entry())}
                        onValueChange={(val) => props.onChange(entry().name, val)}
                      />
                      <Show when={entry().secretLike} fallback={<span class="w-10" />}>
                        <button
                          type="button"
                          class="quiet-button px-2 py-1 text-[11px]"
                          onClick={() =>
                            setRevealed((p) => ({ ...p, [entry().name]: !p[entry().name] }))
                          }
                        >
                          {isShown() ? "Hide" : "Show"}
                        </button>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </fieldset>
      </div>
    );
  }

  return (
    <fieldset class={LIST_FRAME} aria-label={t("settingsCore.envVariablesListAria")}>
      <Show when={props.current.canManage}>
        <QuickAddBar
          disabled={!props.canEditDraft}
          onQuickAdd={props.onQuickAdd}
          onPasteEnv={props.onPasteEnv}
        />
      </Show>
      <For each={props.visibleVariables} keyed={(e) => e.index}>
        {(entry) => {
          const isEditing = () => props.editingIndex === entry().index && props.current.canManage;
          const saved = () => props.current.variables.some((i) => i.name === entry().variable.name);
          const displayName = () => entry().variable.name || t("settingsCore.envNewVariable");
          return (
            <div class="environment-variable">
              <article
                class="environment-variable data-[editing=true]:bg-subpane"
                aria-label={displayName()}
                data-editing={isEditing() ? "true" : undefined}
              >
                <div class="environment-variable-summary grid min-h-10 grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.5fr)_var(--space-8)] items-center gap-x-3 gap-y-2 px-4 py-2 text-sm @max-[900px]/workspace:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_var(--space-8)] @max-[560px]/workspace:grid-cols-[minmax(0,1fr)_var(--touch-target)] @max-[560px]/workspace:gap-x-2 @max-[560px]/workspace:gap-y-1 @max-[560px]/workspace:py-4">
                  <div class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 @max-[560px]/workspace:col-[1] @max-[560px]/workspace:row-[1]">
                    <Show
                      when={props.current.canManage}
                      fallback={
                        <span class="min-w-0 wrap-anywhere font-mono">{displayName()}</span>
                      }
                    >
                      <button
                        type="button"
                        class="environment-variable-name min-w-0 justify-self-start wrap-anywhere font-mono"
                        disabled={!props.canEditDraft}
                        onClick={() =>
                          isEditing() ? props.onDoneEditing() : props.onOpenEdit(entry().index)
                        }
                      >
                        {displayName()}
                      </button>
                    </Show>
                    <Show when={isVariableChanged(entry().variable, props.current)}>
                      <span class="text-xs text-ink-muted">
                        {t("settingsCore.envVariableUnsaved")}
                      </span>
                    </Show>
                  </div>
                  <span
                    class="text-ink-muted max-[600px]:col-[1] max-[600px]:row-[2]"
                    role="img"
                    aria-label={t("settingsCore.envValueHiddenAria")}
                  >
                    <span aria-hidden="true">••••••••••••</span>
                  </span>
                  <span class="wrap-anywhere leading-[var(--leading-body)] text-ink-muted max-[1100px]:col-[1/3] max-[1100px]:row-[2] max-[1100px]:text-xs max-[600px]:col-[1] max-[600px]:row-[3]">
                    {grants
                      .filter((g) => entry().variable[g])
                      .map(grantLabel)
                      .join(" · ") || t("settingsCore.envNoAccess")}
                  </span>
                  <Show when={props.current.canManage}>
                    <Menu>
                      <MenuTrigger
                        class="bare-icon environment-actions-trigger justify-self-end hover:not-disabled:bg-chrome-hover max-[1100px]:col-[3] max-[1100px]:row-[1/3] max-[600px]:col-[2] max-[600px]:row-[1/4]"
                        aria-label={t("common.actionsForNamed", {
                          name: entry().variable.name || t("settingsCore.envNewVariableLower"),
                        })}
                        disabled={!props.canEditDraft}
                      >
                        <Icon name="more" />
                      </MenuTrigger>
                      <MenuContent
                        class="min-w-[11rem] max-w-[calc(100vw-var(--space-4))]"
                        align="end"
                        sideOffset={8}
                        aria-label={t("settingsCore.envVariableActionsAria")}
                      >
                        <MenuItem
                          value="edit"
                          class="min-h-[var(--control-height)] px-3 py-1.5 font-normal"
                          disabled={!props.canEditDraft}
                          onSelect={() => props.onOpenEdit(entry().index)}
                        >
                          {t("settingsCore.envEditVariable")}
                        </MenuItem>
                        <MenuItem
                          value="remove"
                          class="danger-link min-h-[var(--control-height)] px-3 py-1.5 font-normal"
                          destructive
                          data-danger="true"
                          disabled={!props.canEditDraft}
                          onSelect={() => props.onRemove(entry().index)}
                        >
                          {t("settingsCore.envRemoveVariable")}
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </Show>
                </div>
              </article>
              <Show when={isEditing()}>
                <div class="border-t border-line-subtle bg-subpane px-4 py-3.5">
                  <fieldset
                    class="m-0 grid min-w-0 gap-3 border-0 p-0"
                    disabled={!props.canEditDraft}
                    aria-label={t("settingsCore.envEditVariable")}
                  >
                    <div class="grid grid-cols-2 gap-3 @max-[580px]/workspace:grid-cols-1">
                      <label class="control-field grid min-w-0 gap-1.5 text-xs">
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
                        class="m-0 flex min-w-0 flex-wrap items-center gap-3 border-0 p-0"
                        aria-describedby={props.variableAccessID}
                      >
                        <legend class="sr-only">{t("common.availableTo")}</legend>
                        <For each={grants}>
                          {(grant) => (
                            <label class="control-check flex min-w-0 items-center gap-2 text-xs">
                              <Checkbox
                                checked={entry().variable[grant]}
                                onCheckedChange={(c) =>
                                  props.onChangeVariable(entry().index, { [grant]: c === true })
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
                      class="model-settings-note m-0 max-w-[70ch] wrap-anywhere leading-[var(--leading-body)]"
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
        <div class={ENV_EMPTY}>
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
        <div class={ENV_EMPTY}>
          <p class="m-0">{t("settingsCore.envNoFilterMatch")}</p>
          <button
            type="button"
            class="quiet-button justify-self-start"
            onClick={() => props.onClearSearch()}
          >
            {t("common.clearFilters")}
          </button>
        </div>
      </Show>
    </fieldset>
  );
}
