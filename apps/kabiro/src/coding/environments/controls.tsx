import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import type { EnvironmentSettingsView, ProjectEnvironment } from "#domain/project/environment";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Checkbox } from "../../app/ui/checkbox";
import { Input, Textarea } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsAuthorityBadge, SettingsScopeTabs } from "../../app/ui/settings-controls";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import {
  activeFilterCount,
  type EnvImportState,
  type EnvironmentGrant,
  grantLabel,
  grants,
  type VariableFilters,
} from "./settings-state";

export function EnvironmentHeader(props: {
  navigation?: JSX.Element;
  environment: ProjectEnvironment;
  loaded?: boolean;
  canManage: boolean;
  canEditDraft: boolean;
  busy: boolean;
  importID: string;
  importOpen: boolean;
  importButtonRef(button: HTMLButtonElement): void;
  addButtonRef(button: HTMLButtonElement): void;
  onOpenImport(): void;
  onAddVariable(): void;
  onEnvironmentChange(scope: ProjectEnvironment): void;
}) {
  return (
    <header class="environment-heading workspace-heading">
      <div class="workspace-heading-title basis-auto">
        <h2 class="environment-wide-title m-0 text-xl font-semibold tracking-[var(--tracking-tight)] max-[760px]:in-[.environment-heading:has(.settings-navigation-title)]:hidden">
          {t("settingsCore.navEnvironments")}
        </h2>
        <Show when={props.navigation}>
          <div class="workspace-action-leading hidden max-[760px]:flex">{props.navigation}</div>
        </Show>
      </div>
      <WorkspaceActionBar label={t("settingsCore.envActionsAria")}>
        <Show when={props.canManage}>
          <button
            ref={props.importButtonRef}
            type="button"
            class="workspace-action justify-self-start max-[600px]:min-h-11"
            aria-controls={props.importID}
            aria-expanded={props.importOpen ? "true" : "false"}
            disabled={!props.canEditDraft}
            onClick={props.onOpenImport}
          >
            {t("settingsCore.envImportButton")}
          </button>
        </Show>
      </WorkspaceActionBar>
      <div class="workspace-heading-meta environment-header-meta flex flex-wrap items-center justify-between gap-y-2 gap-x-4 mt-2 mb-3 pb-3 border-b border-line-subtle">
        <SettingsScopeTabs
          label={t("settingsCore.envScopeLabel")}
          options={[
            { id: "development" as const, label: t("settingsCore.envDevelopment") },
            { id: "main-preview" as const, label: t("settingsCore.envMainPreview") },
          ]}
          value={props.environment}
          disabled={props.busy}
          onChange={(next) => props.onEnvironmentChange(next)}
        />
        <Show when={props.loaded !== false}>
          <SettingsAuthorityBadge
            label={
              props.canManage
                ? t("settingsCore.envAuthorityManager")
                : t("settingsCore.envAuthorityViewOnly")
            }
            tone={props.canManage ? "project" : "readonly"}
            detail={
              props.canManage
                ? t("settingsCore.envAuthorityManagerDetail")
                : t("settingsCore.envAuthorityViewOnlyDetail")
            }
          />
        </Show>
      </div>
    </header>
  );
}

export function EnvironmentStatusNotices(props: {
  current: EnvironmentSettingsView;
  hasRetry: boolean;
  busy: boolean;
  onDiscardPending(): void;
}) {
  return (
    <>
      <Show when={!props.current.canManage}>
        <p class="model-settings-note my-2!">{t("settingsCore.envReadOnlyNotice")}</p>
      </Show>
      <Show when={!props.current.storeConfigured}>
        <p role="status">{t("settingsCore.envStoreNotConfigured")}</p>
      </Show>
      <Show when={props.current.pending || props.hasRetry}>
        <p role="status">{t("settingsCore.envUnconfirmedSaveNotice")}</p>
        <Show when={props.current.canManage}>
          <button
            type="button"
            class="quiet-button justify-self-start"
            disabled={props.busy}
            onClick={props.onDiscardPending}
          >
            {t("settingsCore.envDiscardPendingSave")}
          </button>
        </Show>
      </Show>
    </>
  );
}

export function EnvironmentFilterToolbar(props: {
  filtersID: string;
  filters: VariableFilters;
  sort: string;
  onFiltersChange(update: (current: VariableFilters) => VariableFilters): void;
  onSortChange(value: string): void;
}) {
  const activeOptions = () => activeFilterCount(props.filters, props.sort);
  return (
    <search
      class="environment-toolbar grid grid-cols-[minmax(0,1fr)_auto] gap-2 mb-3"
      aria-label={t("settingsCore.envFilterSearchAria")}
    >
      <label class="environment-search relative flex items-center gap-2 text-xs min-w-0 [&>svg]:absolute [&>svg]:left-3 [&>svg]:pointer-events-none [&>svg]:text-ink-muted">
        <Icon name="search" />
        <Input
          type="search"
          class="h-auto pl-10 max-[600px]:min-h-11"
          aria-label={t("settingsCore.envSearchAria")}
          placeholder={t("settingsCore.envSearchPlaceholder")}
          value={props.filters.search}
          onValueChange={(search) => props.onFiltersChange((f) => ({ ...f, search }))}
        />
      </label>
      <button
        type="button"
        class="workspace-action justify-self-start max-[600px]:min-h-11"
        aria-controls={props.filtersID}
        aria-expanded={props.filters.open ? "true" : "false"}
        onClick={() => props.onFiltersChange((f) => ({ ...f, open: !f.open }))}
      >
        {t("settingsCore.envFilterAndSort")}
        <Show when={activeOptions() > 0}> · {activeOptions()}</Show>
      </button>
      <fieldset
        id={props.filtersID}
        class="environment-filter-fields grid col-span-full grid-cols-[repeat(3,minmax(0,1fr))] gap-2 border-0 p-0 m-0 min-w-0 max-[600px]:grid-cols-[repeat(2,minmax(0,1fr))] [&[hidden]]:hidden"
        aria-label={t("settingsCore.envFiltersFieldsetAria")}
        hidden={!props.filters.open}
      >
        <ChoiceSelect
          class="w-full min-w-0 text-sm max-[600px]:min-h-11"
          aria-label={t("settingsCore.envFilterUsageAria")}
          value={props.filters.usage}
          options={[
            { value: "all", label: t("settingsCore.envFilterAllUses") },
            ...grants.map((grant) => ({ value: grant, label: grantLabel(grant) })),
          ]}
          onChange={(value) =>
            props.onFiltersChange((f) => ({
              ...f,
              usage: value as "all" | EnvironmentGrant,
            }))
          }
        />
        <ChoiceSelect
          class="w-full min-w-0 text-sm max-[600px]:min-h-11"
          aria-label={t("settingsCore.envFilterStateAria")}
          value={props.filters.state}
          options={[
            { value: "all", label: t("settingsCore.envFilterAllVariables") },
            { value: "saved", label: t("settingsCore.envFilterSavedVariables") },
            { value: "draft", label: t("settingsCore.unsavedChanges") },
          ]}
          onChange={(value) =>
            props.onFiltersChange((f) => ({
              ...f,
              state: value as "all" | "saved" | "draft",
            }))
          }
        />
        <ChoiceSelect
          class="w-full min-w-0 text-sm max-[600px]:min-h-11 max-[600px]:col-span-full"
          aria-label={t("settingsCore.envSortAria")}
          value={props.sort}
          options={[
            { value: "name-asc", label: t("settingsCore.envSortNameAsc") },
            { value: "name-desc", label: t("settingsCore.envSortNameDesc") },
            { value: "draft-first", label: t("settingsCore.envSortDraftFirst") },
          ]}
          onChange={(value) => props.onSortChange(value)}
        />
      </fieldset>
    </search>
  );
}

export function EnvironmentSaveBar(props: {
  visible: boolean;
  unconfirmed: boolean;
  editable: boolean;
  busy: boolean;
  hasRetry: boolean;
}) {
  return (
    <Show when={props.visible}>
      <footer class="environment-savebar flex items-center justify-between flex-wrap gap-2">
        <span class="model-settings-note m-0">
          {props.unconfirmed
            ? t("settingsCore.envSaveUnconfirmed")
            : t("settingsCore.unsavedChanges")}
        </span>
        <button
          type="submit"
          class="primary-button ms-auto justify-self-start"
          disabled={!props.editable}
        >
          {props.busy
            ? t("common.saving")
            : props.hasRetry
              ? t("settingsCore.envRetrySave")
              : t("settingsCore.envSaveButton")}
        </button>
      </footer>
    </Show>
  );
}

export type EnvironmentActionsMenuHandle = {
  open(opener: HTMLButtonElement): void;
  close(): void;
};

export function EnvironmentActionsMenu(props: {
  open: boolean;
  canEditDraft: boolean;
  ref(handle: EnvironmentActionsMenuHandle): void;
  onToggle(open: boolean): void;
  onEdit(): void;
  onRemove(): void;
}) {
  const [opener, setOpener] = createSignal<HTMLButtonElement | undefined>();

  props.ref({
    open(button) {
      setOpener(button);
      props.onToggle(true);
    },
    close() {
      props.onToggle(false);
    },
  });

  return (
    <Menu open={props.open} onOpenChange={(next) => props.onToggle(next)}>
      <MenuContent
        class="environment-actions-menu min-w-[11rem] max-w-[calc(100vw-var(--space-4))]"
        anchor={opener() ?? null}
        align="end"
        sideOffset={8}
        aria-label={t("settingsCore.envVariableActionsAria")}
      >
        <MenuItem
          value="edit"
          class="min-h-[var(--control-height)] px-3 py-1.5 font-normal"
          disabled={!props.canEditDraft}
          onSelect={props.onEdit}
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
  );
}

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
