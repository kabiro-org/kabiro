import type { JSX } from "@solidjs/web";
import { For, Repeat, Show } from "solid-js";
import type { LibraryCapabilities, SkillRole, SkillScope } from "#domain/skills-and-mcp";
import { t } from "../i18n/client";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { Icon } from "./icon";
import { Input } from "./input";
import { ChoiceSelect } from "./select";
import { SettingsAuthorityBadge, SettingsScopeTabs } from "./settings-controls";
import { WorkspaceActionBar } from "./workspace-actions";

type Opt<T> = T | undefined;
const SCROLL =
  "min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";
const GRID = {
  skills:
    "grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4",
  mcp: "grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1",
} as const;
const AUTHORITY_META = {
  system: ["settingsOps.authorityKabiroLabel", "settingsOps.authorityKabiroDetail"],
  project: ["settingsOps.authorityProjectLabel", "settingsOps.authorityProjectDetail"],
  personal: ["settingsOps.authorityPersonalLabel", "settingsOps.authorityPersonalDetail"],
} as const;

export const LIBRARY_GALLERY_CLASS = {
  skills: `skill-gallery ${GRID.skills}`,
  mcp: `skill-gallery mcp-gallery ${GRID.mcp}`,
} as const;
export type LibraryFilterState = {
  query: string;
  owner: "all" | SkillScope;
  role: "all" | SkillRole;
  availability: "all" | "enabled" | "disabled";
};

export const localizedLibraryRole = (r: SkillRole) =>
  t(r === "planning" ? "common.planning" : "common.build");
export const localizedLibraryScope = (s: SkillScope, style: "onlyMe" | "personal" = "onlyMe") =>
  t(
    s === "personal"
      ? style === "personal"
        ? "common.personal"
        : "settingsOps.scopeOnlyMe"
      : s === "project"
        ? "common.project"
        : "common.brandName",
  );
export const libraryAvailabilityHeading = (s: SkillScope, projectName?: string) =>
  s === "personal"
    ? projectName
      ? t("settingsOps.availabilityForYouInProject", { project: projectName })
      : t("settingsOps.availabilityForYou")
    : s === "project"
      ? t("settingsOps.availabilityProjectDefaults", {
          project: projectName ?? t("common.thisProjectLower"),
        })
      : t("settingsOps.availabilityKabiroDefaults");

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

export const LibraryBackButton = (p: {
  disabled?: Opt<boolean>;
  class?: Opt<string>;
  onClick: () => void;
}) => (
  <div class={p.class ? `flex items-center ${p.class}` : "flex items-center"}>
    <button
      type="button"
      class="skill-back inline-flex min-h-7 items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
      disabled={p.disabled}
      onClick={() => p.onClick()}
    >
      <Icon name="chevron-left" />
      <span>{t("settingsOps.backToLibrary")}</span>
    </button>
  </div>
);

export const LibraryFilterSelect = (p: {
  label: string;
  ariaLabel?: Opt<string>;
  value: string;
  disabled?: Opt<boolean>;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  class?: Opt<string>;
  below?: Opt<JSX.Element>;
}) => (
  <div class={p.class ? `grid gap-1 ${p.class}` : "grid gap-1"}>
    <span class="text-sm font-medium">{p.label}</span>
    <ChoiceSelect
      class="w-full"
      aria-label={p.ariaLabel ?? p.label}
      value={p.value}
      disabled={p.disabled}
      options={p.options}
      onChange={p.onChange}
    />
    {p.below}
  </div>
);

export const LibraryRoleFieldset = (p: {
  legend: string;
  roles: readonly SkillRole[];
  disabled?: Opt<boolean>;
  fieldsetClass?: Opt<string>;
  labelClass: string;
  onChange: (roles: SkillRole[]) => void;
}) => (
  <fieldset class={p.fieldsetClass}>
    <legend>{p.legend}</legend>
    <For each={["planning", "build"] as const}>
      {(role) => (
        <label class={p.labelClass}>
          <Checkbox
            checked={p.roles.includes(role)}
            disabled={Boolean(p.disabled)}
            onCheckedChange={(c) =>
              p.onChange(c === true ? [...p.roles, role] : p.roles.filter((v) => v !== role))
            }
          />
          {localizedLibraryRole(role)}
        </label>
      )}
    </For>
  </fieldset>
);

export const LibraryCoverCard = (p: {
  variant: "skill" | "mcp";
  src: string;
  title: Opt<string>;
  subtitle?: Opt<string>;
  description: Opt<string>;
  pressed?: Opt<boolean>;
  disabled?: Opt<boolean>;
  onClick: () => void;
  footer?: Opt<JSX.Element>;
}) => (
  <article
    class={["skill-gallery-card min-w-0", { "mcp-gallery-card": p.variant === "mcp" }]}
    aria-label={p.title}
  >
    <button
      type="button"
      class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
      aria-pressed={p.pressed === undefined ? undefined : p.pressed ? "true" : "false"}
      disabled={p.disabled}
      onClick={() => p.onClick()}
    >
      {coverImg(p.variant, p.src, true)}
      <span class="skill-tile-caption mt-2 block">
        <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
          {p.title}
        </span>
        {p.subtitle && (
          <span class="mcp-service-endpoint mt-1 block text-xs text-ink-muted [overflow-wrap:anywhere]">
            {p.subtitle}
          </span>
        )}
        <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">{p.description}</span>
      </span>
    </button>
    {p.footer}
  </article>
);

export const LibraryDetailShell = (p: {
  variant: "skill" | "mcp";
  ariaLabel: string;
  actionsLabel: string;
  coverSrc: string;
  title: Opt<string>;
  description: Opt<string>;
  origin: string;
  onClose: () => void;
  canEdit?: Opt<boolean>;
  editLabel?: Opt<string>;
  editDisabled?: Opt<boolean>;
  onEdit?: Opt<() => void>;
  children: JSX.Element;
}) => (
  <section
    class={`skill-gallery-detail [overflow-wrap:anywhere] ${SCROLL}`}
    aria-label={p.ariaLabel}
    onKeyDown={(e) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector('[role="listbox"], [role="menu"]')
      ) {
        e.preventDefault();
        p.onClose();
      }
    }}
  >
    <LibraryBackButton class="mb-3" onClick={p.onClose} />
    <header
      class={
        p.variant === "mcp"
          ? "skill-detail-heading mcp-detail-heading mb-6 grid grid-cols-[210px_minmax(0,1fr)] items-center gap-5 @max-[540px]/skill-library:grid-cols-1"
          : "skill-detail-heading mb-6 grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6 @max-[440px]/skill-library:grid-cols-[90px_minmax(0,1fr)]"
      }
    >
      {coverImg(p.variant, p.coverSrc)}
      <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md">
        <div class="workspace-heading">
          <h3
            class="workspace-heading-title w-fit max-w-full text-2xl! leading-[var(--leading-label)] tracking-[var(--tracking-tight)]"
            tabindex="-1"
            ref={(el) => el.focus({ preventScroll: true })}
          >
            {p.title}
          </h3>
          <WorkspaceActionBar label={p.actionsLabel}>
            {p.canEdit && p.editLabel && p.onEdit && (
              <button
                type="button"
                class="workspace-action"
                data-primary="true"
                disabled={p.editDisabled}
                onClick={() => p.onEdit?.()}
              >
                {p.editLabel}
              </button>
            )}
          </WorkspaceActionBar>
        </div>
        <p>{p.description}</p>
        <p class="skill-detail-origin mt-4! text-xs! text-ink-muted">{p.origin}</p>
      </div>
    </header>
    {p.children}
  </section>
);

export const LibraryShell = (p: {
  variant: "skills" | "mcp";
  class?: Opt<string>;
  title: string;
  count?: Opt<string>;
  subtitle?: Opt<string>;
  actionsLabel: string;
  navigation?: Opt<JSX.Element>;
  addLabel: string;
  addDisabled?: Opt<boolean>;
  onAdd: () => void;
  searchLabel: string;
  searchPlaceholder: string;
  query: string;
  onQuery: (v: string) => void;
  editing: boolean;
  editor?: Opt<JSX.Element>;
  detailOpen: boolean;
  detail?: Opt<JSX.Element>;
  caps: Opt<LibraryCapabilities>;
  canManageHint?: Opt<boolean>;
  includeProject?: Opt<boolean>;
  projectName?: Opt<string>;
  scopeLabel: string;
  scopeValue: SkillScope;
  scopeCopy: {
    personalLabel: string;
    personalHint: string;
    systemHint: string;
    fallbackProject?: string;
  };
  onScopeChange: (next: SkillScope) => void;
  galleryAriaLabel: string;
  showEmpty: boolean;
  emptyTitle: string;
  emptyBody: string;
  afterGallery?: Opt<JSX.Element>;
  statusText: string;
  errorText?: Opt<string>;
  retryLabel: string;
  retryDisabled: boolean;
  onRetry: () => void;
  children: JSX.Element;
}) => {
  const scopeOptions = () => [
    { id: "personal" as const, label: p.scopeCopy.personalLabel, hint: p.scopeCopy.personalHint },
    ...(p.caps?.canManageProject && p.includeProject !== false
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", {
              name: p.projectName ?? p.scopeCopy.fallbackProject ?? t("common.project"),
            }),
            hint: t("common.projectScopeHint"),
          },
        ]
      : []),
    ...(p.caps?.canManageSystem
      ? [{ id: "system" as const, label: t("common.brandName"), hint: p.scopeCopy.systemHint }]
      : []),
  ];
  return (
    <div
      class={
        p.class
          ? `skill-library @container/skill-library ${p.class}`
          : "skill-library @container/skill-library"
      }
      data-detail={p.detailOpen ? "true" : "false"}
    >
      <header
        class="skill-library-heading workspace-heading relative mb-3 items-center @max-[760px]/skill-library:mb-4 [&[hidden]]:hidden!"
        hidden={p.detailOpen || p.editing}
      >
        <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 class="leading-[var(--leading-label)] @max-[760px]/skill-library:text-lg">
            {p.title}
          </h2>
          <Show when={p.count}>
            {(c) => (
              <span
                class="skill-result-count text-xs tabular-nums text-ink-muted"
                aria-live="polite"
              >
                {c()}
              </span>
            )}
          </Show>
        </div>
        <WorkspaceActionBar label={p.actionsLabel} leading={p.navigation}>
          <Input
            type="search"
            class="h-[34px] min-h-[34px]! w-[clamp(150px,18vw,220px)] font-normal"
            aria-label={p.searchLabel}
            placeholder={p.searchPlaceholder}
            value={p.query}
            onValueChange={p.onQuery}
          />
          <button
            type="button"
            class="workspace-action"
            data-primary="true"
            disabled={p.addDisabled}
            onClick={() => p.onAdd()}
          >
            {p.addLabel}
          </button>
        </WorkspaceActionBar>
        {p.subtitle && (
          <p class="mcp-library-subtitle workspace-heading-meta text-ink-muted">{p.subtitle}</p>
        )}
      </header>
      <div class={`skill-editor-screen ${SCROLL}`} hidden={!p.editing}>
        {p.editor}
      </div>
      <div
        class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
        hidden={p.editing}
      >
        {!p.detailOpen && scopeOptions().length > 1 ? (
          <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3">
            <SettingsScopeTabs
              label={p.scopeLabel}
              options={scopeOptions()}
              value={p.scopeValue}
              onChange={p.onScopeChange}
            />
            <SettingsAuthorityBadge
              tone={p.scopeValue}
              label={t(AUTHORITY_META[p.scopeValue][0])}
              detail={t(
                AUTHORITY_META[p.scopeValue][1],
                p.scopeValue === "project"
                  ? { project: p.projectName ?? t("common.thisProjectLower") }
                  : undefined,
              )}
            />
          </div>
        ) : !p.detailOpen && !p.caps && p.canManageHint ? (
          <div
            class="mb-4 flex min-h-[42px] items-center border-b border-line-subtle pb-3"
            aria-hidden="true"
          >
            <span class="settings-skeleton-bar h-8 w-56 rounded-pill" />
          </div>
        ) : null}
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <div class={`skill-gallery-scroll ${SCROLL}`} hidden={p.detailOpen}>
            <Show
              when={Boolean(p.caps)}
              fallback={
                <div class={GRID[p.variant]} aria-busy="true">
                  <Repeat count={p.variant === "skills" ? 8 : 6}>
                    {() => (
                      <span
                        class={`settings-skeleton-bar w-full ${p.variant === "skills" ? "aspect-[3/4] rounded-xs" : "aspect-[3/2] rounded-sm"}`}
                        aria-hidden="true"
                      />
                    )}
                  </Repeat>
                </div>
              }
            >
              <section class={LIBRARY_GALLERY_CLASS[p.variant]} aria-label={p.galleryAriaLabel}>
                {p.children}
              </section>
            </Show>
            {p.showEmpty && (
              <div class="skill-library-empty grid justify-items-start gap-3 py-6">
                <h3>{p.emptyTitle}</h3>
                <p>{p.emptyBody}</p>
                <Button variant="quiet" size="md" onClick={() => p.onQuery("")}>
                  {t("common.clearFilters")}
                </Button>
              </div>
            )}
            {p.afterGallery}
          </div>
          {p.detail}
        </div>
      </div>
      {p.errorText && (
        <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
          <p role="alert">{p.errorText}</p>
          <Button variant="quiet" size="md" disabled={p.retryDisabled} onClick={() => p.onRetry()}>
            {p.retryLabel}
          </Button>
        </div>
      )}
      <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
        {p.statusText}
      </p>
    </div>
  );
};
