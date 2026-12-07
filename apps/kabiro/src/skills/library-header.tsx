import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import { Input } from "../ui/input";
import { ChoiceSelect } from "../ui/select";
import { LibraryFilterPopover } from "../ui/settings-controls";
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
  onImportButtonRef: (element: HTMLButtonElement) => void;
  onNewButtonRef: (element: HTMLButtonElement) => void;
  onOpenImport: () => void;
  onAddSkill: () => void;
  onUpdateFilters: (patch: Partial<SkillFilters>) => void;
  onFiltersOpenChange: (open: boolean) => void;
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
            <Input
              type="search"
              class="h-[34px] min-h-[34px]! w-full pl-9 font-normal placeholder:text-ink-muted @max-[440px]/skill-library:h-[38px] @max-[440px]/skill-library:text-lg pointer-coarse:min-h-11!"
              aria-label={t("settingsOps.skillsSearchAria")}
              placeholder={t("settingsOps.skillsSearchPlaceholder")}
              value={props.filters.query}
              onValueChange={(query) => props.onUpdateFilters({ query })}
            />
          </label>
          <LibraryFilterPopover
            open={props.filtersOpen}
            onOpenChange={props.onFiltersOpenChange}
            label={
              filterCount() > 0
                ? t("settingsOps.filterWithCount", { count: filterCount() })
                : t("settingsOps.filter")
            }
          >
            <div class="grid gap-1">
              <span class="text-sm font-medium">{t("settingsOps.filterOwnership")}</span>
              <ChoiceSelect
                class="w-full"
                aria-label={t("settingsOps.filterOwnership")}
                value={props.filters.owner}
                options={[
                  { value: "all", label: t("settingsOps.filterAllOwners") },
                  ...(!props.managing
                    ? [{ value: "personal", label: t("settingsOps.scopeOnlyMe") }]
                    : []),
                  { value: "project", label: t("settingsOps.scopeProject") },
                  { value: "system", label: t("settingsOps.scopeKabiro") },
                ]}
                onChange={(value) =>
                  props.onUpdateFilters({
                    owner: value as SkillFilters["owner"],
                  })
                }
              />
            </div>
            <div class="grid gap-1">
              <span class="text-sm font-medium">{t("settingsOps.filterWorkType")}</span>
              <ChoiceSelect
                class="w-full"
                aria-label={t("settingsOps.filterWorkType")}
                value={props.filters.role}
                options={[
                  { value: "all", label: t("settingsOps.filterAllWorkTypes") },
                  { value: "planning", label: t("settingsOps.rolePlanning") },
                  { value: "build", label: t("settingsOps.roleBuild") },
                ]}
                onChange={(value) =>
                  props.onUpdateFilters({
                    role: value as SkillFilters["role"],
                  })
                }
              />
            </div>
            <div class="grid gap-1">
              <span class="text-sm font-medium">{t("settingsOps.skillsFilterAvailability")}</span>
              <ChoiceSelect
                class="w-full"
                aria-label={t("settingsOps.skillsFilterAvailability")}
                value={props.filters.availability}
                options={[
                  { value: "all", label: t("settingsOps.skillsFilterAnyAvailability") },
                  { value: "enabled", label: t("common.enabled") },
                  { value: "disabled", label: t("settingsOps.skillsAvailabilityOff") },
                  { value: "required", label: t("settingsOps.optionRequired") },
                  { value: "updates", label: t("settingsOps.skillsFilterUpdatesAvailable") },
                ]}
                onChange={(value) =>
                  props.onUpdateFilters({
                    availability: value as SkillFilters["availability"],
                  })
                }
              />
            </div>
          </LibraryFilterPopover>
        </Show>
      </div>
    </header>
  );
}
