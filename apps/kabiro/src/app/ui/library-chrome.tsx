import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, Show } from "solid-js";
import {
  type LibraryCoverKey,
  libraryCoverCatalog,
  libraryCoverURL,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";
import { t } from "../i18n/client";
import { Checkbox } from "./checkbox";
import { Icon } from "./icon";
import { Input } from "./input";
import { ChoiceSelect } from "./select";
import {
  GALLERY_GRID_CLASS,
  LibraryFilterPopover,
  SettingsAuthorityBadge,
  SettingsGallerySkeleton,
  SettingsScopeBarSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "./settings-controls";
import { WorkspaceActionBar } from "./workspace-actions";

const PANE_SCROLL_BASE =
  "min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";
export const LIBRARY_SCREEN_CLASS = `skill-editor-screen ${PANE_SCROLL_BASE}`;
export const LIBRARY_GALLERY_CLASS = {
  skills: `skill-gallery ${GALLERY_GRID_CLASS.skills}`,
  mcp: `skill-gallery mcp-gallery ${GALLERY_GRID_CLASS.mcp}`,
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

const LibraryCoverImg = (props: {
  variant: "skill" | "mcp";
  src: string;
  lazy?: boolean;
  detail?: boolean;
}) => (
  <img
    class={[
      props.variant === "mcp"
        ? `mcp-cover aspect-[3/2] rounded-sm${props.detail ? " @max-[540px]/skill-library:w-[min(100%,240px)]" : ""}`
        : "skill-cover aspect-[3/4] rounded-xs",
      "block h-auto w-full object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]",
    ]}
    src={props.src}
    width={props.variant === "mcp" ? "768" : "384"}
    height="512"
    alt=""
    loading={props.lazy ? "lazy" : undefined}
    decoding="async"
  />
);

function LibraryCoverPicker(props: {
  kind: "skill" | "mcp";
  coverKey?: LibraryCoverKey | null | undefined;
  busy: boolean;
  onSave: (key: LibraryCoverKey) => Promise<boolean>;
}) {
  const [open, setOpen] = createSignal(false);
  const [selected, setSelected] = createSignal<LibraryCoverKey>();
  const [error, setError] = createSignal("");
  const identity = `library-cover-${createUniqueId()}`;
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLElement | undefined;
  const selectedName = () => libraryCoverCatalog.find((c) => c.key === selected())?.name;
  const close = () => {
    setOpen(false);
    setError("");
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  };

  return (
    <section
      class="library-cover-picker -mt-4 mb-6 min-w-0"
      data-kind={props.kind}
      aria-label={t("knowledge.coverAppearance")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open()) {
          e.preventDefault();
          e.stopPropagation();
          if (!props.busy) close();
        }
      }}
    >
      <button
        ref={(el) => {
          trigger = el;
        }}
        type="button"
        class="quiet-button"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={identity}
        disabled={props.busy}
        onClick={() => {
          if (open()) return close();
          setSelected(props.coverKey ?? undefined);
          setError("");
          setOpen(true);
          requestAnimationFrame(() =>
            (
              panel?.querySelector<HTMLInputElement>("input:checked") ??
              panel?.querySelector<HTMLInputElement>("input")
            )?.focus(),
          );
        }}
      >
        {t("knowledge.coverChange")}
      </button>
      <Show when={open()}>
        <section
          id={identity}
          class="library-cover-panel mt-4 grid gap-3 border-y border-line-subtle py-4"
          aria-label={t("knowledge.coverSelection")}
          ref={(el) => {
            panel = el;
          }}
        >
          <fieldset class="m-0 min-w-0 border-0 p-0" disabled={props.busy}>
            <legend class="mb-3 font-medium">{t("knowledge.coverChoose")}</legend>
            <div class="library-cover-options grid max-h-96 grid-cols-[repeat(auto-fill,minmax(100px,1fr))] items-start gap-4 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] @max-[440px]/skill-library:grid-cols-[repeat(3,minmax(0,1fr))] @max-[440px]/skill-library:gap-3">
              <For each={libraryCoverCatalog} keyed={(c) => c.key}>
                {(cover) => (
                  <label class="library-cover-option group grid cursor-pointer gap-2! font-normal! has-[input:disabled]:cursor-default">
                    <img
                      class={[
                        "block h-auto w-full rounded-xs object-cover group-hover:outline-1 group-hover:outline-offset-2 group-hover:outline-ink-muted group-has-[input:checked]:outline-2 group-has-[input:checked]:outline-offset-2 group-has-[input:checked]:outline-river-deep group-has-[input:focus-visible]:outline-2 group-has-[input:focus-visible]:outline-offset-2 group-has-[input:focus-visible]:outline-focus",
                        props.kind === "mcp" ? "aspect-[3/2]" : "aspect-[3/4]",
                      ]}
                      src={libraryCoverURL(cover().key, props.kind)}
                      width={props.kind === "skill" ? 384 : 768}
                      height="512"
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                    <span class="flex items-baseline gap-1 text-xs [overflow-wrap:anywhere]">
                      <input
                        class="m-0 h-[14px] min-h-[14px]! w-[14px] flex-[0_0_14px] accent-river-deep"
                        type="radio"
                        name={identity}
                        value={cover().key}
                        checked={selected() === cover().key}
                        onChange={() => {
                          setSelected(cover().key);
                          setError("");
                        }}
                      />
                      {cover().name}
                    </span>
                  </label>
                )}
              </For>
            </div>
          </fieldset>
          <p class="library-cover-selection text-xs text-ink-muted" aria-live="polite">
            {selectedName()
              ? t("knowledge.coverSelected", { name: selectedName() })
              : t("knowledge.coverSelectHint")}
          </p>
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
          <div class="model-settings-actions flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-4">
            <button type="button" class="quiet-button" disabled={props.busy} onClick={close}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              disabled={props.busy || !selected() || selected() === props.coverKey}
              onClick={async () => {
                const key = selected();
                if (!key || props.busy) return;
                setError("");
                if (await props.onSave(key)) close();
                else setError(t("knowledge.coverSaveFailed"));
              }}
            >
              {props.busy ? t("common.saving") : t("knowledge.coverSave")}
            </button>
          </div>
        </section>
      </Show>
    </section>
  );
}

export const LibraryFilterSelect = (props: {
  label: string;
  ariaLabel?: string | undefined;
  value: string;
  disabled?: boolean | undefined;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  class?: string | undefined;
  below?: JSX.Element | undefined;
}) => (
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
    <div class="skill-library-tools workspace-heading-meta flex min-w-0 items-center justify-end gap-2 @max-[760px]/skill-library:grid @max-[760px]/skill-library:grid-cols-[minmax(0,1fr)_auto] @max-[760px]/skill-library:justify-stretch">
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

export const LibraryDetailShell = (props: {
  variant: "skill" | "mcp";
  ariaLabel: string;
  actionsLabel: string;
  coverSrc: string;
  coverKey?: LibraryCoverKey | null | undefined;
  busy?: boolean | undefined;
  onSaveCover?: ((key: LibraryCoverKey) => Promise<boolean>) | undefined;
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
    class="skill-gallery-detail min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [overflow-wrap:anywhere] [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] animate-[window-in_var(--duration-normal)_var(--ease-enter)] motion-reduce:animate-none"
    aria-label={props.ariaLabel}
    onKeyDown={(e) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !(e.target instanceof HTMLSelectElement) &&
        !document.querySelector('[role="listbox"], [role="menu"]')
      ) {
        e.preventDefault();
        e.stopPropagation();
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
          ? "skill-detail-heading mcp-detail-heading mb-6 grid grid-cols-[210px_minmax(0,1fr)] items-center gap-5 @max-[680px]/skill-library:grid-cols-[160px_minmax(0,1fr)] @max-[540px]/skill-library:grid-cols-1"
          : "skill-detail-heading mb-6 grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6 @max-[680px]/skill-library:grid-cols-[110px_minmax(0,1fr)] @max-[440px]/skill-library:grid-cols-[90px_minmax(0,1fr)] @max-[440px]/skill-library:gap-5"
      }
    >
      <LibraryCoverImg variant={props.variant} src={props.coverSrc} detail />
      <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md @max-[440px]/skill-library:[&>p]:text-sm">
        <div class="workspace-heading">
          <h3
            class="workspace-heading-title w-fit max-w-full text-2xl! leading-[var(--leading-label)] tracking-[var(--tracking-tight)] @max-[440px]/skill-library:text-xl!"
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
    <Show when={props.canEdit && props.onSaveCover}>
      <LibraryCoverPicker
        kind={props.variant}
        coverKey={props.coverKey}
        busy={Boolean(props.busy)}
        onSave={(key) => props.onSaveCover?.(key) ?? Promise.resolve(false)}
      />
    </Show>
    {props.children}
  </section>
);

export const LibraryAvailabilitySelect = (props: {
  label: string;
  ariaLabel: string;
  value: string;
  disabled?: boolean | undefined;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  below?: JSX.Element | undefined;
}) => (
  <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @max-[440px]/skill-library:grid-cols-1 @max-[440px]/skill-library:justify-items-start [&>label]:col-span-full @max-[440px]/skill-library:[&>label]:w-full [&_select]:w-full [&>small]:text-xs [&>small]:text-ink-muted">
    <LibraryFilterSelect class="col-span-full" {...props} />
  </div>
);

export function LibraryBrowserShell(props: {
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
}) {
  const authority = () =>
    props.scopeValue === "system"
      ? {
          label: t("settingsOps.authorityKabiroLabel"),
          tone: "system" as const,
          detail: t("settingsOps.authorityKabiroDetail"),
        }
      : props.scopeValue === "project"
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
    <div
      class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
      hidden={props.hidden}
    >
      <Show
        when={props.scopeVisible}
        fallback={
          <Show when={props.scopeSkeleton}>
            <SettingsScopeBarSkeleton />
          </Show>
        }
      >
        <Show when={props.scopeOptions.length > 1}>
          <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3 [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-center [&>label]:gap-2 [&>p]:text-ink-muted [&>p]:[overflow-wrap:anywhere]">
            <SettingsScopeTabs
              label={props.scopeLabel}
              options={props.scopeOptions}
              value={props.scopeValue}
              onChange={props.onScopeChange}
            />
            <SettingsAuthorityBadge {...authority()} />
          </div>
        </Show>
      </Show>
      <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
        <div class={`skill-gallery-scroll ${PANE_SCROLL_BASE}`} hidden={props.detailOpen}>
          <Show when={props.loaded} fallback={<SettingsGallerySkeleton variant={props.variant} />}>
            <section
              class={LIBRARY_GALLERY_CLASS[props.variant]}
              aria-label={props.galleryAriaLabel}
            >
              {props.children}
            </section>
          </Show>
          <Show when={props.showEmpty}>
            <div class="skill-library-empty grid justify-items-start gap-3 py-6">
              <h3>{props.emptyTitle}</h3>
              <p>{props.emptyBody}</p>
              <button type="button" class="quiet-button" onClick={() => props.onClearFilters()}>
                {t("common.clearFilters")}
              </button>
            </div>
          </Show>
          {props.afterGallery}
        </div>
        {props.detail}
      </div>
    </div>
  );
}

export const LibraryStatusFooter = (props: {
  statusText: string;
  errorText?: string | undefined;
  actionError?: string | undefined;
  retryLabel: string;
  retryDisabled: boolean;
  onRetry: () => void;
}) => (
  <>
    <Show when={props.errorText}>
      <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
        <p role="alert">{props.errorText}</p>
        <button
          type="button"
          class="quiet-button"
          disabled={props.retryDisabled}
          onClick={() => props.onRetry()}
        >
          {props.retryLabel}
        </button>
      </div>
    </Show>
    <Show when={props.actionError}>
      <p
        class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
        role="alert"
      >
        {props.actionError}
      </p>
    </Show>
    <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
      {props.statusText}
    </p>
  </>
);
