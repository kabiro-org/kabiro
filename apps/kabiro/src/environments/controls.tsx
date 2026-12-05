import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import type { EnvironmentSettingsView, ProjectEnvironment } from "#domain/project/environment";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Menu, MenuContent, MenuItem } from "../ui/menu";
import { ChoiceSelect } from "../ui/select";
import { SettingsAuthorityBadge, SettingsScopeTabs } from "../ui/settings-controls";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import {
  activeFilterCount,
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
          <button
            ref={props.addButtonRef}
            type="button"
            class="workspace-action justify-self-start max-[600px]:min-h-11"
            data-primary="true"
            disabled={!props.canEditDraft}
            onClick={props.onAddVariable}
          >
            {t("settingsCore.envAddVariable")}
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
        <input
          type="search"
          class="h-auto pl-10 max-[600px]:min-h-11"
          aria-label={t("settingsCore.envSearchAria")}
          placeholder={t("settingsCore.envSearchPlaceholder")}
          value={props.filters.search}
          onInput={(event) =>
            props.onFiltersChange((f) => ({ ...f, search: event.currentTarget.value }))
          }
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
