import type { JSX } from "@solidjs/web";
import { For, Repeat, Show } from "solid-js";
import type { SkillRole, SkillScope } from "#domain/skills-and-mcp";
import { t } from "../i18n/client";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { Icon } from "./icon";
import { Input } from "./input";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { ChoiceSelect } from "./select";
import {
  SettingsAuthorityBadge,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "./settings-controls";
import { WorkspaceActionBar } from "./workspace-actions";

const PANE_SCROLL =
  "min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";
const GALLERY_GRID = {
  skills:
    "grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4",
  mcp: "grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1",
} as const;
const AUTHORITY_META = {
  system: ["settingsOps.authorityKabiroLabel", "settingsOps.authorityKabiroDetail"],
  project: ["settingsOps.authorityProjectLabel", "settingsOps.authorityProjectDetail"],
  personal: ["settingsOps.authorityPersonalLabel", "settingsOps.authorityPersonalDetail"],
} as const;

export const LIBRARY_SCREEN_CLASS = `skill-editor-screen ${PANE_SCROLL}`;
export const LIBRARY_GALLERY_CLASS = {
  skills: `skill-gallery ${GALLERY_GRID.skills}`,
  mcp: `skill-gallery mcp-gallery ${GALLERY_GRID.mcp}`,
} as const;

export type LibraryFilterState = {
  query: string;
  owner: "all" | SkillScope;
  role: "all" | SkillRole;
  availability: "all" | "enabled" | "disabled" | "required";
};

export const localizedLibraryRole = (role: SkillRole) =>
  t(role === "planning" ? "common.planning" : "common.build");

export const localizedLibraryScope = (
  scope: SkillScope,
  personalStyle: "onlyMe" | "personal" = "onlyMe",
) =>
  t(
    scope === "personal"
      ? personalStyle === "personal"
        ? "common.personal"
        : "settingsOps.scopeOnlyMe"
      : scope === "project"
        ? "common.project"
        : "common.brandName",
  );

export const libraryAvailabilityHeading = (scope: SkillScope, projectName?: string) =>
  scope === "personal"
    ? projectName
      ? t("settingsOps.availabilityForYouInProject", { project: projectName })
      : t("settingsOps.availabilityForYou")
    : scope === "project"
      ? t("settingsOps.availabilityProjectDefaults", {
          project: projectName ?? t("common.thisProjectLower"),
        })
      : t("settingsOps.availabilityKabiroDefaults");

export const libraryScopeOptions = (opts: {
  canManageProject: boolean;
  canManageSystem: boolean;
  includeProject?: boolean;
  projectName?: string | undefined;
  fallbackProjectLabel: string;
  personalLabel: string;
  personalHint: string;
  systemHint: string;
}): SettingsScopeOption<SkillScope>[] => [
  { id: "personal", label: opts.personalLabel, hint: opts.personalHint },
  ...(opts.canManageProject && opts.includeProject !== false
    ? [
        {
          id: "project" as const,
          label: t("common.projectNamed", { name: opts.projectName ?? opts.fallbackProjectLabel }),
          hint: t("common.projectScopeHint"),
        },
      ]
    : []),
  ...(opts.canManageSystem
    ? [{ id: "system" as const, label: t("common.brandName"), hint: opts.systemHint }]
    : []),
];

const coverImg = (variant: "skill" | "mcp", src: string, lazy?: boolean) => (
  <img
    class={[
      variant === "mcp"
        ? "mcp-cover aspect-[3/2] rounded-sm"
        : "skill-cover aspect-[3/4] rounded-xs",
      "block h-auto w-full object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]",
    ]}
    src={src}
    width={variant === "mcp" ? "768" : "384"}
    height="512"
    alt=""
    loading={lazy ? "lazy" : undefined}
    decoding="async"
  />
);

type SelectProps = {
  label: string;
  ariaLabel?: string | undefined;
  value: string;
  disabled?: boolean | undefined;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  class?: string | undefined;
  below?: JSX.Element | undefined;
};

export const LibraryFilterSelect = (props: SelectProps) => (
  <div class={props.class ? `grid gap-1 ${props.class}` : "grid gap-1"}>
    <span class="text-sm font-medium">{props.label}</span>
    <ChoiceSelect
      class="w-full"
      aria-label={props.ariaLabel ?? props.label}
      value={props.value}
      disabled={props.disabled}
      options={props.options}
      onChange={props.onChange}
    />
    {props.below}
  </div>
);

export const LibraryAvailabilitySelect = (props: SelectProps & { ariaLabel: string }) => (
  <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 [&>small]:text-xs [&>small]:text-ink-muted">
    <LibraryFilterSelect class="col-span-full" {...props} />
  </div>
);

export const LibraryRoleFieldset = (props: {
  legend: string;
  roles: readonly SkillRole[];
  disabled?: boolean | undefined;
  fieldsetClass?: string | undefined;
  labelClass: string;
  onChange: (roles: SkillRole[]) => void;
}) => (
  <fieldset class={props.fieldsetClass}>
    <legend>{props.legend}</legend>
    <For each={["planning", "build"] as const}>
      {(role) => (
        <label class={props.labelClass}>
          <Checkbox
            checked={props.roles.includes(role)}
            disabled={Boolean(props.disabled)}
            onCheckedChange={(checked) =>
              props.onChange(
                checked === true ? [...props.roles, role] : props.roles.filter((v) => v !== role),
              )
            }
          />
          {localizedLibraryRole(role)}
        </label>
      )}
    </For>
  </fieldset>
);

export const LibraryHeader = (props: {
  title: string;
  count: string;
  hidden?: boolean | undefined;
  subtitle?: string | undefined;
  actionsLabel: string;
  navigation?: JSX.Element | undefined;
  actions?: JSX.Element | undefined;
  searchLabel: string;
  searchPlaceholder: string;
  query: string;
  onQuery: (v: string) => void;
  filtersOpen: boolean;
  onFiltersOpen: (open: boolean) => void;
  filterCount: number;
  owner: string;
  onOwner: (v: string) => void;
  includePersonalOwner?: boolean | undefined;
  workType: string;
  onWorkType: (v: string) => void;
  extraFilters?: JSX.Element | undefined;
}) => (
  <header
    class="skill-library-heading workspace-heading relative mb-3 items-center @max-[760px]/skill-library:mb-4 [&[hidden]]:hidden!"
    hidden={props.hidden}
  >
    <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
      <h2 class="leading-[var(--leading-label)] @max-[760px]/skill-library:text-lg">
        {props.title}
      </h2>
      <span
        class="skill-result-count text-xs tabular-nums whitespace-nowrap text-ink-muted"
        aria-live="polite"
      >
        {props.count}
      </span>
    </div>
    <WorkspaceActionBar label={props.actionsLabel} leading={props.navigation}>
      {props.actions}
    </WorkspaceActionBar>
    <Show when={props.subtitle}>
      {(text) => <p class="mcp-library-subtitle workspace-heading-meta text-ink-muted">{text()}</p>}
    </Show>
    <div class="skill-library-tools workspace-heading-meta flex min-w-0 items-center justify-end gap-2 @max-[760px]/skill-library:grid @max-[760px]/skill-library:grid-cols-[minmax(0,1fr)_auto]">
      <label class="skill-search relative w-[clamp(150px,16vw,200px)] shrink @max-[760px]/skill-library:w-full [&_svg]:pointer-events-none [&_svg]:absolute [&_svg]:top-1/2 [&_svg]:left-3 [&_svg]:size-4! [&_svg]:-translate-y-1/2 [&_svg]:text-ink-muted">
        <Icon name="search" />
        <Input
          type="search"
          class="h-[34px] min-h-[34px]! w-full pl-9 font-normal placeholder:text-ink-muted pointer-coarse:min-h-11!"
          aria-label={props.searchLabel}
          placeholder={props.searchPlaceholder}
          value={props.query}
          onValueChange={props.onQuery}
        />
      </label>
      <div class="skill-filter-control">
        <Popover open={props.filtersOpen} onOpenChange={props.onFiltersOpen}>
          <PopoverTrigger class="workspace-action skill-filter-toggle whitespace-nowrap">
            {props.filterCount > 0
              ? t("settingsOps.filterWithCount", { count: props.filterCount })
              : t("settingsOps.filter")}
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={8}
            class="skill-filter-options grid w-[min(280px,calc(100vw-24px))] gap-3 rounded-sm p-3 shadow-float"
          >
            <LibraryFilterSelect
              label={t("settingsOps.filterOwnership")}
              value={props.owner}
              options={[
                { value: "all", label: t("settingsOps.filterAllOwners") },
                ...(props.includePersonalOwner !== false
                  ? [{ value: "personal", label: t("settingsOps.scopeOnlyMe") }]
                  : []),
                { value: "project", label: t("common.project") },
                { value: "system", label: t("common.brandName") },
              ]}
              onChange={props.onOwner}
            />
            <LibraryFilterSelect
              label={t("settingsOps.filterWorkType")}
              value={props.workType}
              options={[
                { value: "all", label: t("settingsOps.filterAllWorkTypes") },
                { value: "planning", label: t("common.planning") },
                { value: "build", label: t("common.build") },
              ]}
              onChange={props.onWorkType}
            />
            {props.extraFilters}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  </header>
);

export const LibraryCoverCard = (props: {
  variant: "skill" | "mcp";
  src: string;
  title: string | undefined;
  subtitle?: string | undefined;
  description: string | undefined;
  pressed?: boolean | undefined;
  disabled?: boolean | undefined;
  onClick: () => void;
  footer?: JSX.Element | undefined;
}) => (
  <article
    class={["skill-gallery-card min-w-0", { "mcp-gallery-card": props.variant === "mcp" }]}
    aria-label={props.title}
  >
    <button
      type="button"
      class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      {coverImg(props.variant, props.src, true)}
      <span class="skill-tile-caption mt-2 block">
        <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
          {props.title}
        </span>
        <Show when={props.subtitle}>
          {(text) => (
            <span class="mcp-service-endpoint mt-1 block text-xs text-ink-muted [overflow-wrap:anywhere]">
              {text()}
            </span>
          )}
        </Show>
        <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
          {props.description}
        </span>
      </span>
    </button>
    {props.footer}
  </article>
);

export const LibraryDetailShell = (props: {
  variant: "skill" | "mcp";
  ariaLabel: string;
  actionsLabel: string;
  coverSrc: string;
  title: string | undefined;
  description: string | undefined;
  origin: string;
  onClose: () => void;
  canEdit?: boolean | undefined;
  editLabel?: string | undefined;
  editDisabled?: boolean | undefined;
  onEdit?: (() => void) | undefined;
  children: JSX.Element;
}) => (
  <section
    class="skill-gallery-detail min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [overflow-wrap:anywhere] [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin]"
    aria-label={props.ariaLabel}
    onKeyDown={(e) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector('[role="listbox"], [role="menu"]')
      ) {
        e.preventDefault();
        props.onClose();
      }
    }}
  >
    <div class="mb-3 flex items-center">
      <button
        type="button"
        class="inline-flex min-h-7 items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
        onClick={() => props.onClose()}
      >
        <Icon name="chevron-left" />
        <span>{t("settingsOps.backToLibrary")}</span>
      </button>
    </div>
    <header
      class={
        props.variant === "mcp"
          ? "skill-detail-heading mcp-detail-heading mb-6 grid grid-cols-[210px_minmax(0,1fr)] items-center gap-5 @max-[540px]/skill-library:grid-cols-1"
          : "skill-detail-heading mb-6 grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6 @max-[440px]/skill-library:grid-cols-[90px_minmax(0,1fr)]"
      }
    >
      {coverImg(props.variant, props.coverSrc)}
      <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md">
        <div class="workspace-heading">
          <h3
            class="workspace-heading-title w-fit max-w-full text-2xl! leading-[var(--leading-label)] tracking-[var(--tracking-tight)]"
            tabindex="-1"
            ref={(el) => el.focus({ preventScroll: true })}
          >
            {props.title}
          </h3>
          <WorkspaceActionBar label={props.actionsLabel}>
            <Show when={props.canEdit && props.editLabel && props.onEdit}>
              <button
                type="button"
                class="workspace-action"
                data-primary="true"
                disabled={props.editDisabled}
                onClick={() => props.onEdit?.()}
              >
                {props.editLabel}
              </button>
            </Show>
          </WorkspaceActionBar>
        </div>
        <p>{props.description}</p>
        <p class="skill-detail-origin mt-4! text-xs! text-ink-muted">{props.origin}</p>
      </div>
    </header>
    {props.children}
  </section>
);

export const LibraryBrowserShell = (props: {
  variant: "skills" | "mcp";
  hidden: boolean;
  detailOpen: boolean;
  scopeVisible: boolean;
  scopeSkeleton?: boolean | undefined;
  scopeLabel: string;
  scopeOptions: SettingsScopeOption<SkillScope>[];
  scopeValue: SkillScope;
  projectName?: string | undefined;
  onScopeChange: (next: SkillScope) => void;
  loaded: boolean;
  galleryAriaLabel: string;
  showEmpty: boolean;
  emptyTitle: string;
  emptyBody: string;
  onClearFilters: () => void;
  afterGallery?: JSX.Element | undefined;
  detail?: JSX.Element | undefined;
  children: JSX.Element;
}) => (
  <div
    class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
    hidden={props.hidden}
  >
    <Show
      when={props.scopeVisible && props.scopeOptions.length > 1}
      fallback={
        <Show when={!props.scopeVisible && props.scopeSkeleton}>
          <div
            class="mb-4 flex min-h-[42px] items-center justify-between border-b border-line-subtle pb-3"
            aria-hidden="true"
          >
            <span class="settings-skeleton-bar h-8 w-56 rounded-pill" />
          </div>
        </Show>
      }
    >
      <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3">
        <SettingsScopeTabs
          label={props.scopeLabel}
          options={props.scopeOptions}
          value={props.scopeValue}
          onChange={props.onScopeChange}
        />
        <SettingsAuthorityBadge
          tone={props.scopeValue}
          label={t(AUTHORITY_META[props.scopeValue][0])}
          detail={t(
            AUTHORITY_META[props.scopeValue][1],
            props.scopeValue === "project"
              ? { project: props.projectName ?? t("common.thisProjectLower") }
              : undefined,
          )}
        />
      </div>
    </Show>
    <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
      <div class={`skill-gallery-scroll ${PANE_SCROLL}`} hidden={props.detailOpen}>
        <Show
          when={props.loaded}
          fallback={
            <div class={GALLERY_GRID[props.variant]} aria-busy="true">
              <Repeat count={props.variant === "skills" ? 8 : 6}>
                {() => (
                  <span
                    class={`settings-skeleton-bar w-full ${props.variant === "skills" ? "aspect-[3/4] rounded-xs" : "aspect-[3/2] rounded-sm"}`}
                    aria-hidden="true"
                  />
                )}
              </Repeat>
            </div>
          }
        >
          <section class={LIBRARY_GALLERY_CLASS[props.variant]} aria-label={props.galleryAriaLabel}>
            {props.children}
          </section>
        </Show>
        <Show when={props.showEmpty}>
          <div class="skill-library-empty grid justify-items-start gap-3 py-6">
            <h3>{props.emptyTitle}</h3>
            <p>{props.emptyBody}</p>
            <Button variant="quiet" size="md" onClick={() => props.onClearFilters()}>
              {t("common.clearFilters")}
            </Button>
          </div>
        </Show>
        {props.afterGallery}
      </div>
      {props.detail}
    </div>
  </div>
);

export const LibraryStatusFooter = (props: {
  statusText: string;
  errorText?: string | undefined;
  actionError?: string | undefined;
  retryLabel: string;
  retryDisabled: boolean;
  onRetry: () => void;
}) => (
  <>
    <Show when={props.errorText || props.actionError}>
      <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
        <p role="alert">{props.errorText || props.actionError}</p>
        <Show when={props.errorText}>
          <Button
            variant="quiet"
            size="md"
            disabled={props.retryDisabled}
            onClick={() => props.onRetry()}
          >
            {props.retryLabel}
          </Button>
        </Show>
      </div>
    </Show>
    <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
      {props.statusText}
    </p>
  </>
);
