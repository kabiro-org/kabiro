import type { JSX } from "@solidjs/web";
import { createEffect, For, Show } from "solid-js";
import type { EnvironmentSettingsView, ProjectEnvironment } from "#project-domain/environment";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { bindPopoverKeyboard } from "../popover-keyboard";
import { SettingsAuthorityBadge, SettingsScopeTabs } from "../ui/settings-controls";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import {
  activeFilterCount,
  type EnvironmentGrant,
  grants,
  type VariableFilters,
} from "./settings-state";

function grantLabel(grant: EnvironmentGrant): string {
  return grant === "runtime"
    ? t("settingsCore.envGrantRuntime")
    : t("settingsCore.envGrantVerification");
}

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
        <select
          class="w-full min-w-0 text-sm max-[600px]:min-h-11"
          aria-label={t("settingsCore.envFilterUsageAria")}
          value={props.filters.usage}
          onChange={(event) =>
            props.onFiltersChange((f) => ({
              ...f,
              usage: event.currentTarget.value as "all" | EnvironmentGrant,
            }))
          }
        >
          <option value="all">{t("settingsCore.envFilterAllUses")}</option>
          <For each={grants}>{(grant) => <option value={grant}>{grantLabel(grant)}</option>}</For>
        </select>
        <select
          class="w-full min-w-0 text-sm max-[600px]:min-h-11"
          aria-label={t("settingsCore.envFilterStateAria")}
          value={props.filters.state}
          onChange={(event) =>
            props.onFiltersChange((f) => ({
              ...f,
              state: event.currentTarget.value as "all" | "saved" | "draft",
            }))
          }
        >
          <option value="all">{t("settingsCore.envFilterAllVariables")}</option>
          <option value="saved">{t("settingsCore.envFilterSavedVariables")}</option>
          <option value="draft">{t("settingsCore.unsavedChanges")}</option>
        </select>
        <select
          class="w-full min-w-0 text-sm max-[600px]:min-h-11 max-[600px]:col-span-full"
          aria-label={t("settingsCore.envSortAria")}
          value={props.sort}
          onChange={(event) => props.onSortChange(event.currentTarget.value)}
        >
          <option value="name-asc">{t("settingsCore.envSortNameAsc")}</option>
          <option value="name-desc">{t("settingsCore.envSortNameDesc")}</option>
          <option value="draft-first">{t("settingsCore.envSortDraftFirst")}</option>
        </select>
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
  let menu!: HTMLDivElement;
  let opener: HTMLButtonElement | undefined;

  function positionMenu() {
    if (!opener || !menu) return;
    const anchor = opener.getBoundingClientRect();
    const gap = 8;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    Object.assign(menu.style, {
      left: `${Math.max(gap, Math.min(anchor.right - width, innerWidth - width - gap))}px`,
      top: `${Math.max(gap, anchor.bottom + height + gap > innerHeight ? anchor.top - height - gap : anchor.bottom + gap)}px`,
    });
  }

  props.ref({
    open(button) {
      opener = button;
      menu?.showPopover();
      positionMenu();
    },
    close() {
      menu?.hidePopover();
    },
  });

  createEffect(
    () => props.open,
    (open) => {
      if (!open || !menu) return;
      positionMenu();
      const dispose = bindPopoverKeyboard(menu, opener, () => menu.hidePopover());
      window.addEventListener("resize", positionMenu);
      window.addEventListener("scroll", positionMenu, true);
      return () => {
        dispose();
        window.removeEventListener("resize", positionMenu);
        window.removeEventListener("scroll", positionMenu, true);
      };
    },
  );

  return (
    <div
      ref={menu}
      class="environment-actions-menu glass-menu fixed inset-auto m-0 min-w-[11rem] max-w-[calc(100vw-var(--space-4))]"
      popover="auto"
      role="menu"
      aria-label={t("settingsCore.envVariableActionsAria")}
      onToggle={(event) => props.onToggle(event.newState === "open")}
    >
      <button
        type="button"
        role="menuitem"
        class="block w-full min-h-[var(--control-height)] border-0 py-1.5 px-3 rounded-menu-item bg-transparent shadow-none text-left text-sm justify-self-start hover:not-disabled:bg-chrome-hover pointer-coarse:min-h-11"
        disabled={!props.canEditDraft}
        onClick={() => {
          menu.hidePopover();
          props.onEdit();
        }}
      >
        {t("settingsCore.envEditVariable")}
      </button>
      <button
        type="button"
        role="menuitem"
        class="danger-link block w-full min-h-[var(--control-height)] border-0 py-1.5 px-3 rounded-menu-item bg-transparent shadow-none text-left text-sm justify-self-start hover:not-disabled:bg-chrome-hover pointer-coarse:min-h-11"
        disabled={!props.canEditDraft}
        onClick={props.onRemove}
      >
        {t("settingsCore.envRemoveVariable")}
      </button>
    </div>
  );
}
