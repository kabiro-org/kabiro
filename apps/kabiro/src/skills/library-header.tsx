import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import type { SkillFilters } from "./gallery-state";
import { activeSkillFilterCount } from "./library-state";

export function SkillLibraryHeader(props: {
  hidden: boolean;
  browsing: boolean;
  editorOpen: boolean;
  importing: boolean;
  hasView: boolean;
  entryCount: number;
  navigation?: JSX.Element;
  busy: boolean;
  hasDraft: boolean;
  managing: boolean;
  filters: SkillFilters;
  filtersOpen: boolean;
  filterID: string;
  onImportButtonRef: (element: HTMLButtonElement) => void;
  onNewButtonRef: (element: HTMLButtonElement) => void;
  onFilterRootRef: (element: HTMLDivElement) => void;
  onFilterButtonRef: (element: HTMLButtonElement) => void;
  onOpenImport: () => void;
  onAddSkill: () => void;
  onUpdateFilters: (patch: Partial<SkillFilters>) => void;
  onToggleFilters: () => void;
  onDismissFilters: () => void;
}) {
  const filterCount = () => activeSkillFilterCount(props.filters);
  return (
    <header
      class="skill-library-heading workspace-heading relative mb-3 items-center @max-[760px]/skill-library:mb-4 [&[hidden]]:hidden!"
      hidden={props.hidden}
    >
      <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 class="leading-[var(--leading-label)] @max-[760px]/skill-library:text-[24px]">
          {t("settingsOps.skillsTitle")}
        </h2>
        <Show when={props.browsing}>
          <span
            class="skill-result-count text-xs tabular-nums whitespace-nowrap text-ink-muted"
            aria-live="polite"
          >
            {props.hasView
              ? formatPlural(props.entryCount, {
                  one: "settingsOps.skillsCountOne",
                  other: "settingsOps.skillsCountOther",
                })
              : ""}
          </span>
        </Show>
      </div>
      <WorkspaceActionBar
        label={t("settingsOps.skillsLibraryActionsAria")}
        leading={props.navigation}
      >
        <Show when={props.browsing}>
          <button
            ref={props.onImportButtonRef}
            type="button"
            class="workspace-action"
            disabled={props.busy || props.hasDraft}
            title={props.hasDraft ? t("settingsOps.skillsImportDraftBlockedTitle") : undefined}
            onClick={props.onOpenImport}
          >
            {t("settingsOps.skillsImportBtn")}
          </button>
        </Show>
        <button
          ref={props.onNewButtonRef}
          type="button"
          class="workspace-action"
          data-primary="true"
          hidden={props.editorOpen}
          disabled={props.busy || props.importing}
          onClick={props.onAddSkill}
        >
          {props.hasDraft ? t("settingsOps.resumeDraft") : t("settingsOps.skillsAddBtn")}
        </button>
      </WorkspaceActionBar>
      <div class="skill-library-tools workspace-heading-meta flex min-w-0 items-center justify-end gap-2 @max-[760px]/skill-library:grid @max-[760px]/skill-library:grid-cols-[minmax(0,1fr)_auto] @max-[760px]/skill-library:justify-stretch">
        <Show when={props.browsing}>
          <label class="skill-search relative w-[clamp(150px,16vw,200px)] shrink @max-[760px]/skill-library:w-full [&_svg]:pointer-events-none [&_svg]:absolute [&_svg]:top-1/2 [&_svg]:left-3 [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:-translate-y-1/2 [&_svg]:text-ink-muted">
            <Icon name="search" />
            <input
              type="search"
              class="h-[34px] min-h-[34px]! w-full pl-9 font-normal placeholder:text-ink-muted @max-[440px]/skill-library:h-[38px] @max-[440px]/skill-library:text-lg pointer-coarse:min-h-11!"
              aria-label={t("settingsOps.skillsSearchAria")}
              placeholder={t("settingsOps.skillsSearchPlaceholder")}
              value={props.filters.query}
              onInput={(event) => props.onUpdateFilters({ query: event.currentTarget.value })}
            />
          </label>
          <div class="skill-filter-control" ref={props.onFilterRootRef}>
            <button
              ref={props.onFilterButtonRef}
              type="button"
              class="workspace-action skill-filter-toggle whitespace-nowrap"
              aria-expanded={props.filtersOpen ? "true" : "false"}
              aria-controls={props.filterID}
              onClick={props.onToggleFilters}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  props.onDismissFilters();
                }
              }}
            >
              {filterCount() > 0
                ? t("settingsOps.filterWithCount", { count: filterCount() })
                : t("settingsOps.filter")}
            </button>
            <div
              class="skill-filter-options glass-document-popover absolute top-[calc(100%+var(--space-2))] right-0 z-[var(--layer-panel)] grid w-[min(280px,100cqw)] gap-3 rounded-sm p-3 shadow-float [&[hidden]]:hidden! [&_select]:w-full"
              id={props.filterID}
              hidden={!props.filtersOpen}
            >
              <label>
                {t("settingsOps.filterOwnership")}
                <select
                  value={props.filters.owner}
                  onChange={(event) =>
                    props.onUpdateFilters({
                      owner: event.currentTarget.value as SkillFilters["owner"],
                    })
                  }
                >
                  <option value="all">{t("settingsOps.filterAllOwners")}</option>
                  <Show when={!props.managing}>
                    <option value="personal">{t("settingsOps.scopeOnlyMe")}</option>
                  </Show>
                  <option value="project">{t("settingsOps.scopeProject")}</option>
                  <option value="system">{t("settingsOps.scopeFactory")}</option>
                </select>
              </label>
              <label>
                {t("settingsOps.filterWorkType")}
                <select
                  value={props.filters.role}
                  onChange={(event) =>
                    props.onUpdateFilters({
                      role: event.currentTarget.value as SkillFilters["role"],
                    })
                  }
                >
                  <option value="all">{t("settingsOps.filterAllWorkTypes")}</option>
                  <option value="planning">{t("settingsOps.rolePlanning")}</option>
                  <option value="build">{t("settingsOps.roleBuild")}</option>
                </select>
              </label>
              <label>
                {t("settingsOps.skillsFilterAvailability")}
                <select
                  value={props.filters.availability}
                  onChange={(event) =>
                    props.onUpdateFilters({
                      availability: event.currentTarget.value as SkillFilters["availability"],
                    })
                  }
                >
                  <option value="all">{t("settingsOps.skillsFilterAnyAvailability")}</option>
                  <option value="enabled">{t("common.enabled")}</option>
                  <option value="disabled">{t("settingsOps.skillsAvailabilityOff")}</option>
                  <option value="required">{t("settingsOps.optionRequired")}</option>
                  <option value="updates">{t("settingsOps.skillsFilterUpdatesAvailable")}</option>
                </select>
              </label>
            </div>
          </div>
        </Show>
      </div>
    </header>
  );
}
