import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type {
  SkillLibraryEntry,
  SkillLibraryView,
  SkillScope,
} from "#domain/conversation/skill-library";
import { formatPlural, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  LibraryFilterPopover,
  SettingsAuthorityBadge,
  SettingsGallerySkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { skillCover, skillSummary } from "./cover";
import { type SkillFilters, skillAvailability } from "./gallery-state";
import { activeSkillFilterCount } from "./library-state";
import { SkillDialogRow, SkillRevisionDetails } from "./revision-details";

function FilterSelectField(props: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <div class="grid gap-1">
      <span class="text-sm font-medium">{props.label}</span>
      <ChoiceSelect
        class="w-full"
        aria-label={props.label}
        value={props.value}
        options={props.options}
        onChange={props.onChange}
      />
    </div>
  );
}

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
            <FilterSelectField
              label={t("settingsOps.filterOwnership")}
              value={props.filters.owner}
              options={[
                { value: "all", label: t("settingsOps.filterAllOwners") },
                ...(!props.managing
                  ? [{ value: "personal", label: t("settingsOps.scopeOnlyMe") }]
                  : []),
                { value: "project", label: t("settingsOps.scopeProject") },
                { value: "system", label: t("settingsOps.scopeKabiro") },
              ]}
              onChange={(value) => props.onUpdateFilters({ owner: value as SkillFilters["owner"] })}
            />
            <FilterSelectField
              label={t("settingsOps.filterWorkType")}
              value={props.filters.role}
              options={[
                { value: "all", label: t("settingsOps.filterAllWorkTypes") },
                { value: "planning", label: t("settingsOps.rolePlanning") },
                { value: "build", label: t("settingsOps.roleBuild") },
              ]}
              onChange={(value) => props.onUpdateFilters({ role: value as SkillFilters["role"] })}
            />
            <FilterSelectField
              label={t("settingsOps.skillsFilterAvailability")}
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
          </LibraryFilterPopover>
        </Show>
      </div>
    </header>
  );
}

export function SkillManageContextBar(props: {
  managing: boolean;
  managementScope: "project" | "system";
  canManageProject: boolean;
  canManageSystem: boolean;
  projectId: string | undefined;
  projectName: string | undefined;
  onExitManage: () => void;
  onEnterManage: (target: "project" | "system") => void;
  onChangeTarget: (target: "project" | "system") => void;
}) {
  const activeValue = (): SkillScope => (props.managing ? props.managementScope : "personal");
  const options = (): SettingsScopeOption<SkillScope>[] => {
    const items: SettingsScopeOption<SkillScope>[] = [
      {
        id: "personal",
        label: t("settingsOps.skillsScopePersonalLabel"),
        hint: t("settingsOps.skillsScopePersonalHint"),
      },
    ];
    if (props.canManageProject && props.projectId) {
      items.push({
        id: "project",
        label: t("settingsOps.scopeProjectNamed", {
          name: props.projectName ?? t("settingsOps.scopeThisProject"),
        }),
        hint: t("settingsOps.scopeProjectHint"),
      });
    }
    if (props.canManageSystem) {
      items.push({
        id: "system",
        label: t("settingsOps.scopeKabiro"),
        hint: t("settingsOps.skillsScopeSystemHint"),
      });
    }
    return items;
  };
  const authority = () =>
    activeValue() === "system"
      ? {
          label: t("settingsOps.authorityKabiroLabel"),
          tone: "system" as const,
          detail: t("settingsOps.authorityKabiroDetail"),
        }
      : activeValue() === "project"
        ? {
            label: t("settingsOps.authorityProjectLabel"),
            tone: "project" as const,
            detail: t("settingsOps.authorityProjectDetail", {
              project: props.projectName ?? t("settingsOps.scopeThisProjectLower"),
            }),
          }
        : {
            label: t("settingsOps.authorityPersonalLabel"),
            tone: "personal" as const,
            detail: t("settingsOps.authorityPersonalDetail"),
          };

  return (
    <Show when={options().length > 1}>
      <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3 [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-center [&>label]:gap-2 [&>p]:text-ink-muted [&>p]:[overflow-wrap:anywhere]">
        <SettingsScopeTabs
          label={t("settingsOps.skillsScopeAria")}
          options={options()}
          value={activeValue()}
          onChange={(next) => {
            if (next === "personal") props.onExitManage();
            else if (!props.managing) props.onEnterManage(next);
            else props.onChangeTarget(next);
          }}
        />
        <SettingsAuthorityBadge
          label={authority().label}
          tone={authority().tone}
          detail={authority().detail}
        />
      </div>
    </Show>
  );
}

export function SkillLibraryGallery(props: {
  hidden: boolean;
  managing: boolean;
  view: SkillLibraryView | undefined;
  entries: SkillLibraryEntry[];
  scope: SkillScope;
  roleFilter: SkillFilters["role"];
  selectedId: string | undefined;
  onGalleryRef: (element: HTMLDivElement) => void;
  onOpenSkill: (id: string) => void;
  onClearFilters: () => void;
}) {
  return (
    <div
      class="skill-gallery-scroll min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
      hidden={props.hidden}
      ref={props.onGalleryRef}
    >
      <Show when={props.view} fallback={<SettingsGallerySkeleton variant="skills" count={8} />}>
        <section
          class="skill-gallery grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4"
          aria-label={t("settingsOps.skillsGalleryAria")}
        >
          <For each={props.entries}>
            {(entry) => {
              const states = () =>
                (["planning", "build"] as const)
                  .filter((item) => props.roleFilter === "all" || item === props.roleFilter)
                  .map((item) => ({
                    role: item,
                    ...skillAvailability(entry, props.view?.choices ?? [], props.scope, item),
                  }))
                  .filter((item) => item.compatible);
              const revision = () => states()[0]?.revision ?? entry.revisions[0];
              return (
                <article class="skill-gallery-card min-w-0" aria-label={revision()?.content.name}>
                  <button
                    id={`skill-open-${entry.id}`}
                    type="button"
                    class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
                    aria-pressed={props.selectedId === entry.id ? "true" : "false"}
                    onClick={() => props.onOpenSkill(entry.id)}
                  >
                    <img
                      class="skill-cover block aspect-[3/4] h-auto w-full rounded-xs object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
                      src={skillCover(entry.id, entry.cover)}
                      width="384"
                      height="512"
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                    <span class="skill-tile-caption mt-2 block">
                      <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
                        {revision()?.content.name}
                      </span>
                      <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
                        <Show when={revision()}>
                          {(item) => <>{skillSummary(item().content)}</>}
                        </Show>
                      </span>
                    </span>
                  </button>
                </article>
              );
            }}
          </For>
        </section>
      </Show>
      <Show when={props.view && !props.entries.length}>
        <div class="skill-library-empty grid justify-items-start gap-3 py-6">
          <h3>{t("settingsOps.skillsEmptyTitle")}</h3>
          <p>{t("settingsOps.skillsEmptyBody")}</p>
          <button type="button" class="quiet-button" onClick={props.onClearFilters}>
            {t("settingsOps.clearFilters")}
          </button>
        </div>
      </Show>
      <Show when={props.view?.sharedVersions.length && !props.managing}>
        <SkillDialogRow
          class="settings-section skill-shared-history mt-5"
          rowTitle={t("settingsOps.skillsSharedHistoryTitle")}
          rowSubtitle={t("settingsOps.skillsSharedHistoryDesc")}
          buttonLabel={t("settingsOps.skillsViewVersionsBtn", {
            count: props.view?.sharedVersions.length ?? 0,
          })}
          dialogTitle={t("settingsOps.skillsSharedHistoryTitle")}
          dialogSubtitle={t("settingsOps.skillsSharedHistoryDesc")}
        >
          <For each={props.view?.sharedVersions}>
            {(revision) => (
              <section>
                <h4>
                  {revision.content.name} · v{revision.revision}
                </h4>
                <SkillRevisionDetails revision={revision} />
              </section>
            )}
          </For>
        </SkillDialogRow>
      </Show>
    </div>
  );
}
