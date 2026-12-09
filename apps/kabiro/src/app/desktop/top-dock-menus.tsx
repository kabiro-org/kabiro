import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface";
import { getSignOutDestination } from "../../platform/server-functions/access";
import { serverCall } from "../../platform/server-functions/result";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { isLocalePreference, localePreference, setLocalePreference, t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ChoiceSelect } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import { desktopBackgrounds } from "./artworks";
import type { KabiroDesktopProps } from "./contracts";
import type { TopDockModel } from "./kabiro-view-models";

function DockControlledPopover(props: {
  model: TopDockModel;
  menu: "project-menu" | "profile-menu";
  children: JSX.Element;
}) {
  return (
    <Popover
      open={props.model.activeMenu() === props.menu}
      onOpenChange={(next) => {
        if (next) {
          if (props.model.activeMenu() !== props.menu) props.model.toggleMenu(props.menu);
        } else if (props.model.activeMenu() === props.menu) {
          props.model.closeMenus();
        }
      }}
    >
      {props.children}
    </Popover>
  );
}

function handleProjectMenuKeyDown(
  event: KeyboardEvent & { currentTarget: HTMLElement },
  searchInput: HTMLInputElement | undefined,
): void {
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      "button[data-popover-option]:not(:disabled)",
    ),
  );
  if (!options.length) return;
  if (event.target === searchInput) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      options[0]?.focus({ preventScroll: true });
    }
    return;
  }
  const index = options.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    options[(index + 1) % options.length]?.focus({ preventScroll: true });
    return;
  }
  if (event.key !== "ArrowUp") return;
  event.preventDefault();
  if (index === 0 && searchInput) {
    searchInput.focus({ preventScroll: true });
    return;
  }
  options[(index - 1 + options.length) % options.length]?.focus({ preventScroll: true });
}

export function DockProjectMenu(props: { model: TopDockModel }) {
  let projectSearchInput: HTMLInputElement | undefined;

  return (
    <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
      <DockControlledPopover model={props.model} menu="project-menu">
        <PopoverTrigger
          class="dock-project-trigger group inline-flex h-9 min-h-0 max-w-[min(210px,100%)] items-center gap-1.5 rounded-pill border border-glass-border bg-chrome [background-image:var(--glass-sheen)] px-2.5 text-sm font-semibold text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] max-[1024px]:max-w-[164px] max-[820px]:max-w-[136px] max-[640px]:h-8 max-[640px]:max-w-[min(104px,28vw)] max-[640px]:gap-1 max-[640px]:px-2 max-[640px]:text-xs [&_svg]:size-3 [&_svg]:flex-none [&_svg]:text-ink-muted [&_svg]:transition-transform [&_svg]:duration-150 [&_svg]:ease-spring aria-expanded:[&_svg]:rotate-180"
          aria-label={t("desktop.openProjectMenu", {
            project: props.model.selectedProject()?.name ?? t("desktop.chooseProject"),
          })}
          data-active={props.model.activeMenu() === "project-menu" ? "true" : "false"}
          data-tip={t("desktop.switchProject")}
        >
          <span class="dock-project-name min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {props.model.selectedProject()?.name ?? t("desktop.chooseProject")}
          </span>
          <Icon name="chevron" />
        </PopoverTrigger>

        <PopoverContent
          class="floating-menu dock-project-menu grid max-h-[calc(100dvh-72px)] w-[min(22rem,calc(100vw-24px))] gap-2"
          id="project-popover"
          align="end"
          sideOffset={8}
          aria-label={t("common.projects")}
          initialFocus={() => projectSearchInput ?? null}
        >
          <section
            class="grid gap-2"
            aria-label={t("common.projects")}
            onKeyDown={(event) => handleProjectMenuKeyDown(event, projectSearchInput)}
          >
            <div class="menu-heading flex items-center justify-between gap-4 border-b border-line-subtle px-1 pt-0.5 pb-2.5">
              <strong class="font-medium">{t("common.projects")}</strong>
              <Show when={props.model.canCreateProject()}>
                <Button
                  class="quiet-button"
                  onClick={() => {
                    props.model.closeMenus();
                    props.model.openCreateProject();
                  }}
                >
                  {t("desktop.createProject")}
                </Button>
              </Show>
            </div>
            <Show when={props.model.projects().length > 6}>
              <div class="project-search pb-1">
                <Input
                  ref={(element) => {
                    projectSearchInput = element;
                  }}
                  type="search"
                  class="h-[2.3rem] rounded-sm px-3 text-sm"
                  data-popover-search
                  aria-label={t("desktop.searchProjects")}
                  placeholder={t("desktop.findProjectPlaceholder")}
                  value={props.model.projectSearchQuery()}
                  onValueChange={(value) => props.model.setProjectSearchQuery(value)}
                />
              </div>
            </Show>
            <div class="project-list grid gap-1">
              <Show when={!props.model.filteredProjects().length}>
                <p
                  class="project-list-empty m-0 p-2 text-sm text-ink-muted [overflow-wrap:anywhere]"
                  role="status"
                >
                  {props.model.projectSearchQuery().trim()
                    ? t("desktop.noProjectMatches", {
                        query: props.model.projectSearchQuery().trim(),
                      })
                    : t("desktop.noProjectsYet")}
                </p>
              </Show>
              <For each={props.model.filteredProjects()} keyed={(project) => project.id}>
                {(project) => (
                  <article
                    class={
                      props.model.selectedProjectID() === project().id
                        ? "project-row selected rounded-popover-item bg-input px-2.5 py-2 transition-colors duration-150 ease-standard hover:bg-accent"
                        : "project-row rounded-popover-item px-2.5 py-2 transition-colors duration-150 ease-standard hover:bg-accent"
                    }
                  >
                    <button
                      type="button"
                      class="project-choice flex w-full items-center justify-between bg-transparent text-left hover:bg-transparent"
                      data-popover-option
                      aria-current={
                        props.model.selectedProjectID() === project().id ? "true" : undefined
                      }
                      onPointerEnter={() => props.model.setPreloadProjectID(project().id)}
                      onFocus={() => props.model.setPreloadProjectID(project().id)}
                      onClick={() => {
                        props.model.closeMenus();
                        props.model.selectProject(project().id);
                      }}
                    >
                      <span class="grid min-w-0 gap-1">
                        <strong class="font-medium">{project().name}</strong>
                        <small class="overflow-hidden text-ellipsis whitespace-nowrap normal-case">
                          {project().slug}
                        </small>
                      </span>
                      <Show when={props.model.selectedProjectID() === project().id}>
                        <span class="selection-dot block size-[0.35rem] rounded-full bg-river shadow-selection-ring" />
                      </Show>
                    </button>
                  </article>
                )}
              </For>
            </div>
          </section>
        </PopoverContent>
      </DockControlledPopover>
    </div>
  );
}

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; label: () => string }> = [
  { id: "system", label: () => t("common.system") },
  { id: "light", label: () => t("common.light") },
  { id: "dark", label: () => t("common.dark") },
];

const ACCOUNT_ITEM_CLASS =
  "dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted";

function userInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  return `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
}

function userAvatarUrl(user: KabiroDesktopProps["session"]["user"]): string | undefined {
  const candidate = user as { image?: unknown; avatarUrl?: unknown };
  const raw =
    typeof candidate.image === "string"
      ? candidate.image
      : typeof candidate.avatarUrl === "string"
        ? candidate.avatarUrl
        : undefined;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function prefetchSettingsChunk() {
  void import("./settings-workspace").catch(() => {});
}

function DockWallpaperSection(props: { model: TopDockModel }) {
  const [hoveredBackground, setHoveredBackground] = createSignal<DesktopBackgroundKey>();
  const activeBackground = () => {
    const key =
      hoveredBackground() ?? props.model.desktopBackgroundKey?.() ?? desktopBackgrounds[0]?.key;
    return desktopBackgrounds.find((item) => item.key === key) ?? desktopBackgrounds[0];
  };
  const savingBackground = () =>
    Boolean(props.model.backgroundSaves?.()[props.model.selectedProjectID() ?? ""]);

  return (
    <Show when={props.model.selectedProject()}>
      <fieldset
        class="dock-wallpaper-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 py-2.5"
        aria-label={t("desktop.projectBackground")}
        aria-busy={savingBackground() ? "true" : "false"}
        onPointerLeave={() => setHoveredBackground(undefined)}
      >
        <div class="dock-wallpaper-header flex items-center justify-between gap-2">
          <legend class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
            {t("desktop.wallpaper")}
          </legend>
          <Show
            when={savingBackground()}
            fallback={
              <Show when={props.model.canManageProject && !props.model.canManageProject()}>
                <small class="dock-wallpaper-lock text-[11px] text-ink-muted">
                  {t("desktop.managersOnly")}
                </small>
              </Show>
            }
          >
            <small class="dock-wallpaper-lock text-[11px] text-ink-muted" role="status">
              {t("common.saving")}
            </small>
          </Show>
        </div>
        <div class="dock-wallpaper-grid grid grid-cols-3 gap-1.5">
          <For each={desktopBackgrounds}>
            {(background) => {
              const selected = () => props.model.desktopBackgroundKey?.() === background.key;
              const canManage = () => props.model.canManageProject?.() ?? false;
              return (
                <button
                  type="button"
                  class="dock-wallpaper-swatch relative block aspect-[16/10] min-h-0 w-full cursor-pointer overflow-hidden rounded-xs border-[1.5px] border-line-subtle bg-code p-0 shadow-none transition-[transform,border-color,box-shadow] duration-150 ease-standard hover:not-disabled:-translate-y-px hover:not-disabled:border-line-strong hover:not-disabled:shadow-control data-[selected=true]:border-river-deep data-[selected=true]:shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-river-deep)_24%,transparent)]"
                  aria-label={t("desktop.wallpaperByArtist", {
                    title: background.title,
                    artist: background.artist,
                  })}
                  aria-pressed={selected() ? "true" : "false"}
                  data-selected={selected() ? "true" : "false"}
                  title={t("desktop.wallpaperTitleWithDate", {
                    title: background.title,
                    artist: background.artist,
                    date: background.date,
                  })}
                  disabled={!canManage()}
                  aria-disabled={savingBackground() ? "true" : undefined}
                  onPointerEnter={() => setHoveredBackground(background.key)}
                  onFocus={() => setHoveredBackground(background.key)}
                  onBlur={() => setHoveredBackground(undefined)}
                  onClick={() => void props.model.chooseDesktopBackground?.(background.key)}
                >
                  <img
                    src={background.image}
                    alt=""
                    loading="lazy"
                    class="pointer-events-none block size-full object-cover"
                  />
                  <Show when={selected()}>
                    <span
                      class="dock-wallpaper-check absolute right-1 bottom-1 grid size-4 place-items-center rounded-full bg-river-deep text-[10px] font-semibold leading-none text-ink-inverse shadow-[0_1px_3px_rgb(0_0_0/0.25)]"
                      aria-hidden="true"
                    >
                      ✓
                    </span>
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
        <Show when={activeBackground()}>
          {(bg) => (
            <p class="dock-wallpaper-caption m-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-ink-muted">
              <strong class="font-medium text-ink">{bg().title}</strong> · {bg().artist}
            </p>
          )}
        </Show>
      </fieldset>
    </Show>
  );
}

export function DockProfileMenu(props: {
  model: TopDockModel;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const [signingOut, setSigningOut] = createSignal(false);
  const [avatarFailed, setAvatarFailed] = createSignal(false);
  const [mcpCopied, setMcpCopied] = createSignal(false);
  const currentUser = () => props.model.userProfile?.() ?? props.model.bootstrap.session.user;
  const mcpURL = () =>
    typeof window !== "undefined" ? `${window.location.origin}/api/mcp` : "/api/mcp";
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  createEffect(rawAvatarSrc, () => {
    setAvatarFailed(false);
  });
  const avatarSrc = () => (avatarFailed() ? undefined : rawAvatarSrc());

  async function copyMcpURL() {
    const value = mcpURL();
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    await navigator.clipboard.writeText(value).catch(() => {});
    setMcpCopied(true);
    setTimeout(() => setMcpCopied(false), 1800);
  }

  async function signOut() {
    if (signingOut()) return;
    setSigningOut(true);
    try {
      const destination = await serverCall(getSignOutDestination({ data: [] }));
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
      if (destination.forgeLogoutURL) location.assign(destination.forgeLogoutURL);
      else location.reload();
    } catch (cause) {
      props.model.setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.signOutFailed"),
      );
      setSigningOut(false);
    }
  }

  return (
    <div class="dock-profile-control relative inline-flex items-center">
      <DockControlledPopover model={props.model} menu="profile-menu">
        <PopoverTrigger
          class="dock-avatar-trigger relative inline-flex size-9 min-h-0 min-w-0 flex-none items-center justify-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-sm font-medium text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)]"
          aria-label={
            props.model.settingsAlertCount() > 0
              ? t("desktop.accountMenuForWithAlerts", {
                  name: currentUser().name,
                  count: props.model.settingsAlertCount(),
                })
              : t("desktop.accountMenuFor", { name: currentUser().name })
          }
          data-active={
            props.model.activeMenu() === "profile-menu" || props.model.space() === "settings"
              ? "true"
              : "false"
          }
          data-tip={currentUser().name}
        >
          <span
            class="dock-avatar-circle inline-grid size-[26px] place-items-center overflow-hidden rounded-full bg-accent-strong font-mono text-[10px] font-semibold leading-none text-river-deep max-[640px]:size-6"
            aria-hidden="true"
          >
            <Show when={avatarSrc()} fallback={userInitials(currentUser().name)}>
              {(src) => (
                <img
                  class="dock-avatar-image block size-full object-cover"
                  src={src()}
                  alt=""
                  referrerpolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                />
              )}
            </Show>
          </span>
          <Show when={props.model.settingsAlertCount() > 0}>
            <span
              class="dock-alert-dot absolute top-1 right-1 size-[7px] rounded-full bg-warning shadow-[0_0_0_2px_var(--color-warning-soft)]"
              aria-hidden="true"
            />
          </Show>
        </PopoverTrigger>

        <PopoverContent
          class="floating-menu dock-account-menu grid max-h-[calc(100dvh-72px)] w-[min(17.5rem,calc(100vw-24px))] gap-2.5"
          id="profile-popover"
          align="end"
          sideOffset={8}
          aria-label={t("common.account")}
        >
          <div class="settings-identity grid gap-1 border-b border-line-subtle px-1.5 pt-0.5 pb-2.5">
            <small class="font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink-muted uppercase">
              {t("desktop.signedInAs")}
            </small>
            <strong class="font-medium [overflow-wrap:anywhere]">{currentUser().name}</strong>
            <span class="text-xs leading-[1.35] text-ink-muted [overflow-wrap:anywhere]">
              {currentUser().email}
            </span>
          </div>
          <div class="dock-account-links grid gap-0.5 border-t border-line-subtle pt-1.5">
            <button
              type="button"
              class={ACCOUNT_ITEM_CLASS}
              onPointerEnter={prefetchSettingsChunk}
              onFocus={prefetchSettingsChunk}
              onClick={() => {
                props.model.closeMenus();
                props.model.openSettings(
                  props.model.settingsAlertCount() > 0
                    ? { scope: "project", category: "monitoring" }
                    : undefined,
                );
              }}
            >
              <Icon name="settings" />
              <span class="dock-account-label flex-1">{t("common.settings")}</span>
              <Show
                when={props.model.settingsAlertCount() > 0}
                fallback={
                  <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                    ⌘,
                  </kbd>
                }
              >
                <span class="dock-attention-badge inline-grid h-[18px] min-w-[18px] place-items-center rounded-pill bg-river-deep px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse">
                  {props.model.settingsAlertCount()}
                </span>
              </Show>
            </button>
            <Show when={props.onOpenShortcuts}>
              {(openShortcuts) => (
                <button
                  type="button"
                  class={ACCOUNT_ITEM_CLASS}
                  onClick={() => {
                    props.model.closeMenus();
                    openShortcuts()();
                  }}
                >
                  <Icon name="search" />
                  <span class="dock-account-label flex-1">{t("desktop.keyboardShortcuts")}</span>
                  <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                    ?
                  </kbd>
                </button>
              )}
            </Show>
          </div>
          <div class="dock-mcp-section grid min-w-0 gap-1.5 border-t border-line-subtle pt-2">
            <span class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
              {t("workspace.localAgentMcpUrlLabel")}
            </span>
            <div class="flex min-w-0 items-center gap-1.5 rounded-md border border-line-subtle bg-metadata/60 px-2 py-1">
              <code class="min-w-0 flex-1 truncate font-mono text-[11px] text-ink" title={mcpURL()}>
                {mcpURL()}
              </code>
              <button
                type="button"
                class="flex-none rounded-pill border border-line-default bg-card px-2 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-card-hover"
                onClick={() => void copyMcpURL()}
              >
                {mcpCopied() ? t("workspace.localAgentCopied") : t("workspace.localAgentCopyUrl")}
              </button>
            </div>
          </div>
          <div class="dock-appearance-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 pt-2 pb-0">
            <span class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
              {t("common.appearance")}
            </span>
            <ToggleGroup
              class="dock-appearance-segmented grid grid-cols-3 gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
              aria-label={t("common.appearance")}
              value={[themePreference()]}
              onValueChange={(values) => {
                const next = values[0] as ThemePreference | undefined;
                if (next && next !== themePreference()) setThemePreference(next);
              }}
            >
              <For each={THEME_OPTIONS}>
                {(option) => (
                  <Toggle
                    value={option.id}
                    class="dock-appearance-option inline-flex min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-150 ease-standard hover:not-aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-aria-pressed:text-ink aria-pressed:bg-segment-active aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-segment-active"
                  >
                    {option.label()}
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
          </div>
          <div class="dock-language-section flex items-center justify-between gap-2 border-t border-line-subtle pt-2">
            <span
              id="dock-language-label"
              class="text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase"
            >
              {t("common.languageLabel")}
            </span>
            <ChoiceSelect
              id="dock-language-select"
              aria-label={t("common.languageLabel")}
              class="dock-language-select h-7! min-h-7! rounded-sm border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] py-0! pl-2! pr-2! text-xs font-medium text-ink shadow-none"
              value={localePreference()}
              options={[
                { value: "system", label: t("common.languageSystem") },
                { value: "en", label: t("common.languageEn") },
                { value: "de", label: t("common.languageDe") },
              ]}
              onChange={(value) => {
                if (isLocalePreference(value)) void setLocalePreference(value);
              }}
            />
          </div>
          <DockWallpaperSection model={props.model} />
          <button
            type="button"
            class="dock-signout-button min-h-[34px] w-full rounded-popover-item border border-line-danger bg-danger-surface px-3 py-1.5 text-sm font-medium text-danger shadow-none transition-[background-color,border-color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-danger)_14%,transparent)]"
            disabled={signingOut()}
            onClick={() => void signOut()}
          >
            {signingOut() ? t("desktop.signingOut") : t("common.signOut")}
          </button>
        </PopoverContent>
      </DockControlledPopover>
    </div>
  );
}
