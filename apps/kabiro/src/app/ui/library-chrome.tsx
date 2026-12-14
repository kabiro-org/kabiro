import type { JSX } from "@solidjs/web";
import { createStore, For, Show } from "solid-js";
import type { SkillRole, SkillScope } from "#domain/skills-and-mcp";
import { t } from "../i18n/client";
import { Checkbox } from "./checkbox";
import { Icon } from "./icon";
import { Input } from "./input";
import { ChoiceSelect } from "./select";
import {
  LibraryFilterPopover,
  SettingsAuthorityBadge,
  SettingsGallerySkeleton,
  SettingsScopeBarSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "./settings-controls";
import { WorkspaceActionBar } from "./workspace-actions";

export const LIBRARY_SCREEN_CLASS =
  "skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";
export const LIBRARY_SCROLL_CLASS =
  "skill-gallery-scroll min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";
export const LIBRARY_GALLERY_CLASS = {
  skills:
    "skill-gallery grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4",
  mcp: "skill-gallery mcp-gallery grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1",
} as const;

export type LibraryFilterState = {
  query: string;
  owner: "all" | SkillScope;
  role: "all" | SkillRole;
  availability: "all" | "enabled" | "disabled" | "required";
};

const emptyFilters = (): LibraryFilterState => ({
  query: "",
  owner: "all",
  role: "all",
  availability: "all",
});

export function createLibraryFilters() {
  const [state, setState] = createStore<LibraryFilterState>(emptyFilters());
  return {
    state,
    activeCount: () =>
      [state.owner, state.role, state.availability].filter((v) => v !== "all").length,
    patch: (partial: Partial<LibraryFilterState>) =>
      setState((draft) => void Object.assign(draft, partial)),
    reset: () => setState((draft) => void Object.assign(draft, emptyFilters())),
  };
}

export const localizedLibraryRole = (role: SkillRole) =>
  role === "planning" ? t("common.planning") : t("common.build");

export const localizedLibraryScope = (
  scope: SkillScope,
  personalStyle: "onlyMe" | "personal" = "onlyMe",
) =>
  scope === "personal"
    ? t(personalStyle === "personal" ? "common.personal" : "settingsOps.scopeOnlyMe")
    : scope === "project"
      ? t("common.project")
      : t("common.brandName");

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

function LibraryCoverImg(props: {
  variant: "skill" | "mcp";
  src: string;
  lazy?: boolean;
  detail?: boolean;
}) {
  const isMcp = () => props.variant === "mcp";
  return (
    <img
      class={
        isMcp()
          ? `mcp-cover block aspect-[3/2] h-auto w-full rounded-sm object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]${props.detail ? " @max-[540px]/skill-library:w-[min(100%,240px)]" : ""}`
          : "skill-cover block aspect-[3/4] h-auto w-full rounded-xs object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
      }
      src={props.src}
      width={isMcp() ? "768" : "384"}
      height="512"
      alt=""
      loading={props.lazy ? "lazy" : undefined}
      decoding="async"
    />
  );
}

export function LibraryFilterSelect(props: {
  label: string;
  value: string;
  disabled?: boolean | undefined;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
}) {
  return (
    <div class="grid gap-1">
      <span class="text-sm font-medium">{props.label}</span>
      <ChoiceSelect
        class="w-full"
        aria-label={props.label}
        value={props.value}
        disabled={props.disabled}
        options={props.options}
        onChange={props.onChange}
      />
    </div>
  );
}

export function LibraryRoleFieldset(props: {
  legend: string;
  roles: readonly SkillRole[];
  disabled?: boolean | undefined;
  fieldsetClass?: string | undefined;
  labelClass: string;
  onChange: (roles: SkillRole[]) => void;
}) {
  return (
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
}

export function LibraryHeader(props: {
  title: string;
  count: string;
  showTools?: boolean | undefined;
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
}) {
  return (
    <header
      class="skill-library-heading workspace-heading relative mb-3 items-center @max-[760px]/skill-library:mb-4 [&[hidden]]:hidden!"
      hidden={props.hidden}
    >
      <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 class="leading-[var(--leading-label)] @max-[760px]/skill-library:text-[24px]">
          {props.title}
        </h2>
        <Show when={props.showTools !== false}>
          <span
            class="skill-result-count text-xs tabular-nums whitespace-nowrap text-ink-muted"
            aria-live="polite"
          >
            {props.count}
          </span>
        </Show>
      </div>
      <WorkspaceActionBar label={props.actionsLabel} leading={props.navigation}>
        {props.actions}
      </WorkspaceActionBar>
      <Show when={props.subtitle}>
        {(text) => (
          <p class="mcp-library-subtitle workspace-heading-meta text-ink-muted">{text()}</p>
        )}
      </Show>
      <div class="skill-library-tools workspace-heading-meta flex min-w-0 items-center justify-end gap-2 @max-[760px]/skill-library:grid @max-[760px]/skill-library:grid-cols-[minmax(0,1fr)_auto] @max-[760px]/skill-library:justify-stretch">
        <Show when={props.showTools !== false}>
          <label class="skill-search relative w-[clamp(150px,16vw,200px)] shrink @max-[760px]/skill-library:w-full [&_svg]:pointer-events-none [&_svg]:absolute [&_svg]:top-1/2 [&_svg]:left-3 [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:-translate-y-1/2 [&_svg]:text-ink-muted">
            <Icon name="search" />
            <Input
              type="search"
              class="h-[34px] min-h-[34px]! w-full pl-9 font-normal placeholder:text-ink-muted @max-[440px]/skill-library:h-[38px] @max-[440px]/skill-library:text-lg pointer-coarse:min-h-11!"
              aria-label={props.searchLabel}
              placeholder={props.searchPlaceholder}
              value={props.query}
              onValueChange={props.onQuery}
            />
          </label>
          <LibraryFilterPopover
            open={props.filtersOpen}
            onOpenChange={props.onFiltersOpen}
            label={
              props.filterCount > 0
                ? t("settingsOps.filterWithCount", { count: props.filterCount })
                : t("settingsOps.filter")
            }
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
          </LibraryFilterPopover>
        </Show>
      </div>
    </header>
  );
}

export function LibraryScopeHeader(props: {
  visible: boolean;
  skeleton?: boolean | undefined;
  label: string;
  options: readonly SettingsScopeOption<SkillScope>[];
  value: SkillScope;
  projectName?: string | undefined;
  onChange: (next: SkillScope) => void;
}) {
  const authority = () =>
    props.value === "system"
      ? {
          label: t("settingsOps.authorityKabiroLabel"),
          tone: "system" as const,
          detail: t("settingsOps.authorityKabiroDetail"),
        }
      : props.value === "project"
        ? {
            label: t("settingsOps.authorityProjectLabel"),
            tone: "project" as const,
            detail: t("settingsOps.authorityProjectDetail", {
              project: props.projectName ?? t("common.thisProjectLower"),
            }),
          }
        : {
            label: t("settingsOps.authorityPersonalLabel"),
            tone: "personal" as const,
            detail: t("settingsOps.authorityPersonalDetail"),
          };
  return (
    <Show
      when={props.visible}
      fallback={
        <Show when={props.skeleton}>
          <SettingsScopeBarSkeleton />
        </Show>
      }
    >
      <Show when={props.options.length > 1}>
        <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3 [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-center [&>label]:gap-2 [&>p]:text-ink-muted [&>p]:[overflow-wrap:anywhere]">
          <SettingsScopeTabs
            label={props.label}
            options={props.options}
            value={props.value}
            onChange={props.onChange}
          />
          <SettingsAuthorityBadge
            label={authority().label}
            tone={authority().tone}
            detail={authority().detail}
          />
        </div>
      </Show>
    </Show>
  );
}

export function LibraryCoverCard(props: {
  variant: "skill" | "mcp";
  id?: string | undefined;
  src: string;
  title: string | undefined;
  subtitle?: string | undefined;
  description: string | undefined;
  pressed?: boolean | undefined;
  disabled?: boolean | undefined;
  onClick: () => void;
  footer?: JSX.Element | undefined;
}) {
  return (
    <article
      class={
        props.variant === "mcp"
          ? "skill-gallery-card mcp-gallery-card min-w-0"
          : "skill-gallery-card min-w-0"
      }
      aria-label={props.title}
    >
      <button
        id={props.id}
        type="button"
        class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
        aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
        disabled={props.disabled}
        onClick={props.onClick}
      >
        <LibraryCoverImg variant={props.variant} src={props.src} lazy />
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
}

export function LibraryGalleryGrid(props: {
  variant: "skills" | "mcp";
  loaded: boolean;
  ariaLabel: string;
  showEmpty: boolean;
  emptyTitle: string;
  emptyBody: string;
  onClearFilters: () => void;
  children: JSX.Element;
  after?: JSX.Element | undefined;
}) {
  return (
    <>
      <Show
        when={props.loaded}
        fallback={
          <SettingsGallerySkeleton
            variant={props.variant}
            count={props.variant === "skills" ? 8 : 6}
          />
        }
      >
        <section class={LIBRARY_GALLERY_CLASS[props.variant]} aria-label={props.ariaLabel}>
          {props.children}
        </section>
      </Show>
      <Show when={props.showEmpty}>
        <div class="skill-library-empty grid justify-items-start gap-3 py-6">
          <h3>{props.emptyTitle}</h3>
          <p>{props.emptyBody}</p>
          <button type="button" class="quiet-button" onClick={props.onClearFilters}>
            {t("common.clearFilters")}
          </button>
        </div>
      </Show>
      {props.after}
    </>
  );
}

export function LibraryDetailShell(props: {
  variant: "skill" | "mcp";
  ariaLabel: string;
  actionsLabel: string;
  coverSrc: string;
  title: string | undefined;
  description: string | undefined;
  origin: string;
  onClose: () => void;
  onHeading: (el: HTMLHeadingElement) => void;
  canEdit?: boolean | undefined;
  editLabel?: string | undefined;
  editDisabled?: boolean | undefined;
  editTitle?: string | undefined;
  onEdit?: (() => void) | undefined;
  headerExtra?: JSX.Element | undefined;
  children: JSX.Element;
}) {
  return (
    <section
      class="skill-gallery-detail min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [overflow-wrap:anywhere] [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] animate-[window-in_var(--duration-normal)_var(--ease-enter)] motion-reduce:animate-none"
      aria-label={props.ariaLabel}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !(event.target instanceof HTMLSelectElement)) {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
        }
      }}
    >
      <header
        class={
          props.variant === "mcp"
            ? "skill-detail-heading mcp-detail-heading mb-6 grid grid-cols-[210px_minmax(0,1fr)] items-center gap-5 @max-[680px]/skill-library:grid-cols-[160px_minmax(0,1fr)] @max-[540px]/skill-library:grid-cols-1"
            : "skill-detail-heading mb-6 grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6 @max-[680px]/skill-library:grid-cols-[110px_minmax(0,1fr)] @max-[440px]/skill-library:grid-cols-[90px_minmax(0,1fr)] @max-[440px]/skill-library:gap-5"
        }
      >
        <LibraryCoverImg variant={props.variant} src={props.coverSrc} detail />
        <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md @max-[440px]/skill-library:[&>p]:text-sm">
          <div class="workspace-heading">
            <h3
              class="workspace-heading-title w-fit max-w-full text-[32px]! leading-[var(--leading-label)] tracking-[var(--tracking-tight)] @max-[440px]/skill-library:text-2xl!"
              tabindex="-1"
              ref={props.onHeading}
            >
              {props.title}
            </h3>
            <WorkspaceActionBar label={props.actionsLabel}>
              <button type="button" class="workspace-action" onClick={props.onClose}>
                {t("settingsOps.backToLibrary")}
              </button>
              <Show when={props.canEdit && props.editLabel && props.onEdit}>
                <button
                  type="button"
                  class="workspace-action"
                  data-primary="true"
                  disabled={props.editDisabled}
                  title={props.editTitle}
                  onClick={props.onEdit}
                >
                  {props.editLabel}
                </button>
              </Show>
            </WorkspaceActionBar>
          </div>
          <p>{props.description}</p>
          {props.headerExtra}
          <p class="skill-detail-origin mt-4! text-xs! text-ink-muted">{props.origin}</p>
        </div>
      </header>
      {props.children}
    </section>
  );
}

export function LibraryAvailabilitySelect(props: {
  label: string;
  ariaLabel: string;
  value: string;
  disabled?: boolean | undefined;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  below?: JSX.Element | undefined;
  trailing?: JSX.Element | undefined;
}) {
  return (
    <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @max-[440px]/skill-library:grid-cols-1 @max-[440px]/skill-library:justify-items-start [&>label]:col-span-full @max-[440px]/skill-library:[&>label]:w-full [&_select]:w-full [&>small]:text-xs [&>small]:text-ink-muted">
      <div class="col-span-full grid gap-1">
        <span class="text-sm font-medium">{props.label}</span>
        <ChoiceSelect
          class="w-full"
          aria-label={props.ariaLabel}
          value={props.value}
          disabled={props.disabled}
          options={props.options}
          onChange={props.onChange}
        />
        {props.below}
      </div>
      {props.trailing}
    </div>
  );
}
