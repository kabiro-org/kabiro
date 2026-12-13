import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface";
import { getSignOutDestination } from "../../platform/server-functions/platform";
import { serverCall } from "../../platform/server-functions/result";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import { desktopBackgrounds } from "./artworks";
import type { KabiroDesktopProps } from "./contracts";
import type { DesktopContext } from "./kabiro-view-models";

const PROJECT_OPTION_SELECTOR = "button[data-popover-option]:not(:disabled)";

function DockControlledPopover(props: {
  desktop: DesktopContext;
  menu: "project-menu" | "profile-menu";
  children: JSX.Element;
}) {
  const { windowState } = props.desktop.core;
  return (
    <Popover
      open={windowState.activeMenu() === props.menu}
      onOpenChange={(next) => {
        if (next) {
          if (windowState.activeMenu() !== props.menu) windowState.toggleMenu(props.menu);
        } else if (windowState.activeMenu() === props.menu) {
          windowState.closeMenus();
        }
      }}
    >
      {props.children}
    </Popover>
  );
}

export function DockProjectMenu(props: { desktop: DesktopContext }) {
  let projectSearchInput: HTMLInputElement | undefined;
  const { bootstrap, derived } = props.desktop;
  const { windowState, signals, board, planning, projectSetup, setError } = props.desktop.core;
  const { workspaceActions } = props.desktop.controllers;
  const canCreateProject = () => Boolean(bootstrap.session.systemManager && projectSetup);
  const otherProjectsWaiting = () => derived.otherProjectsNeedsYouItems().length;
  const waitingCountForProject = (projectID: string) =>
    derived.allNeedsYouItems().filter((item) => item.projectId === projectID).length;

  return (
    <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
      <DockControlledPopover desktop={props.desktop} menu="project-menu">
        <PopoverTrigger
          class="dock-project-trigger group inline-flex h-9 min-h-0 max-w-[min(210px,100%)] items-center gap-1.5 rounded-pill border border-glass-border bg-chrome [background-image:var(--glass-sheen)] px-2.5 text-sm font-semibold text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] max-[1024px]:max-w-[164px] max-[820px]:max-w-[136px] max-[640px]:h-8 max-[640px]:max-w-[min(104px,28vw)] max-[640px]:gap-1 max-[640px]:px-2 max-[640px]:text-xs [&_svg]:size-3 [&_svg]:flex-none [&_svg]:text-ink-muted [&_svg]:transition-transform [&_svg]:duration-150 [&_svg]:ease-spring aria-expanded:[&_svg]:rotate-180"
          aria-label={t("desktop.openProjectMenu", {
            project: board.selectedProject()?.name ?? t("common.desktopEmptyChooseProject"),
          })}
          data-active={windowState.activeMenu() === "project-menu" ? "true" : "false"}
          data-tip={
            otherProjectsWaiting() > 0
              ? `${t("desktop.switchProject")} · ${t("desktop.unreadAttentionCount", { count: otherProjectsWaiting() })}`
              : t("desktop.switchProject")
          }
        >
          <span class="dock-project-name min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {board.selectedProject()?.name ?? t("common.desktopEmptyChooseProject")}
          </span>
          <Show when={otherProjectsWaiting() > 0}>
            <span
              class="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-pill bg-warning px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse"
              aria-hidden="true"
            >
              {otherProjectsWaiting() > 99 ? "99+" : otherProjectsWaiting()}
            </span>
          </Show>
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
            onKeyDown={(event) => {
              if (event.target === projectSearchInput && event.key === "ArrowUp") return;
              if (
                event.key === "ArrowUp" &&
                projectSearchInput?.isConnected &&
                event.target === event.currentTarget.querySelector(PROJECT_OPTION_SELECTOR)
              ) {
                event.preventDefault();
                projectSearchInput.focus({ preventScroll: true });
                return;
              }
              navigatePopoverList(event.currentTarget, PROJECT_OPTION_SELECTOR, event, {
                allowFromInput: true,
              });
            }}
          >
            <div class="menu-heading flex items-center justify-between gap-4 border-b border-line-subtle px-1 pt-0.5 pb-2.5">
              <strong class="font-medium">{t("common.projects")}</strong>
              <Show when={canCreateProject()}>
                <Button
                  class="quiet-button"
                  onClick={() => {
                    windowState.closeMenus();
                    setError("");
                    void projectSetup?.open();
                  }}
                >
                  {t("common.createProject")}
                </Button>
              </Show>
            </div>
            <Show when={(planning.projects.data()?.length ?? 0) > 6}>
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
                  value={signals.projectSearchQuery()}
                  onValueChange={(value) => signals.setProjectSearchQuery(value)}
                />
              </div>
            </Show>
            <div class="project-list grid gap-1">
              <Show when={!board.filteredProjects().length}>
                <p
                  class="project-list-empty m-0 p-2 text-sm text-ink-muted [overflow-wrap:anywhere]"
                  role="status"
                >
                  {signals.projectSearchQuery().trim()
                    ? t("desktop.noProjectMatches", {
                        query: signals.projectSearchQuery().trim(),
                      })
                    : t("desktop.noProjectsYet")}
                </p>
              </Show>
              <For each={board.filteredProjects()} keyed={(project) => project.id}>
                {(project) => (
                  <article
                    class={
                      signals.selectedProjectID() === project().id
                        ? "project-row selected rounded-menu-item bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] px-2 py-1.5 text-river-deep transition-colors duration-150 ease-standard hover:bg-accent-strong"
                        : "project-row rounded-menu-item px-2 py-1.5 transition-colors duration-150 ease-standard hover:bg-accent"
                    }
                  >
                    <button
                      type="button"
                      class="project-choice flex w-full items-center justify-between gap-2 bg-transparent text-left hover:bg-transparent"
                      data-popover-option
                      aria-current={
                        signals.selectedProjectID() === project().id ? "true" : undefined
                      }
                      onPointerEnter={() => planning.setPreloadProjectID(project().id)}
                      onFocus={() => planning.setPreloadProjectID(project().id)}
                      onClick={() => {
                        windowState.closeMenus();
                        signals.setCrossProjectReturn(undefined);
                        workspaceActions.selectProject(project().id);
                      }}
                    >
                      <span class="grid min-w-0 gap-0.5">
                        <strong class="text-sm font-medium text-ink">{project().name}</strong>
                        <small class="overflow-hidden text-ellipsis whitespace-nowrap text-xs font-normal text-ink-faint normal-case">
                          {project().slug}
                        </small>
                      </span>
                      <span class="inline-flex flex-none items-center gap-1.5">
                        <Show when={waitingCountForProject(project().id) > 0}>
                          <span class="inline-flex h-4 min-w-4 items-center justify-center rounded-pill bg-warning/90 px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse">
                            {waitingCountForProject(project().id)}
                          </span>
                        </Show>
                        <Show when={signals.selectedProjectID() === project().id}>
                          <span
                            class="inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                            aria-hidden="true"
                          >
                            <Icon name="check" />
                          </span>
                        </Show>
                      </span>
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

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; icon: IconName; label: () => string }> = [
  { id: "system", icon: "monitor", label: () => t("common.system") },
  { id: "light", icon: "sun", label: () => t("common.light") },
  { id: "dark", icon: "moon", label: () => t("common.dark") },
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

function prefetchSettingsChunk(category: "models" | "monitoring" = "models") {
  void import("./settings-workspace")
    .then((mod) => mod.prefetchDefaultSettingsPanel(category))
    .catch(() => {});
  if (category === "models") {
    void import("../../agents/models/settings").catch(() => {});
  }
}

function DockWallpaperSection(props: { desktop: DesktopContext }) {
  const { windowState, signals, board, permissions } = props.desktop.core;
  const [hoveredBackground, setHoveredBackground] = createSignal<DesktopBackgroundKey>();
  const activeBackground = () => {
    const key =
      hoveredBackground() ?? windowState.desktopBackgroundKey() ?? desktopBackgrounds[0]?.key;
    return desktopBackgrounds.find((item) => item.key === key) ?? desktopBackgrounds[0];
  };
  const savingBackground = () =>
    Boolean(windowState.backgroundSaves()[signals.selectedProjectID() ?? ""]);

  return (
    <Show when={board.selectedProject()}>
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
              <Show when={!permissions.canManageProject()}>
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
              const selected = () => windowState.desktopBackgroundKey() === background.key;
              const canManage = () => permissions.canManageProject();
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
                  onClick={() => void windowState.chooseDesktopBackground(background.key)}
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
  desktop: DesktopContext;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const { bootstrap, userProfile, derived } = props.desktop;
  const { windowState, setError } = props.desktop.core;
  const { workspaceActions } = props.desktop.controllers;
  const [signingOut, setSigningOut] = createSignal(false);
  const [avatarFailed, setAvatarFailed] = createSignal(false);
  const [mcpCopied, setMcpCopied] = createSignal(false);
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
  const clearCopyResetTimer = () => {
    if (copyResetTimer !== undefined) {
      clearTimeout(copyResetTimer);
      copyResetTimer = undefined;
    }
  };
  onCleanup(clearCopyResetTimer);
  const currentUser = () => userProfile() ?? bootstrap.session.user;
  const mcpURL = () =>
    typeof window !== "undefined" ? `${window.location.origin}/api/mcp` : "/api/mcp";
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  createEffect(rawAvatarSrc, () => {
    setAvatarFailed(false);
  });
  const avatarSrc = () => (avatarFailed() ? undefined : rawAvatarSrc());
  const prefetchSettings = () =>
    prefetchSettingsChunk(derived.settingsAlertCount() > 0 ? "monitoring" : "models");
  createEffect(
    () => windowState.activeMenu() === "profile-menu",
    (open) => {
      if (open) prefetchSettings();
    },
  );

  async function copyMcpURL() {
    const value = mcpURL();
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    await navigator.clipboard.writeText(value).catch(() => {});
    clearCopyResetTimer();
    setMcpCopied(true);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = undefined;
      setMcpCopied(false);
    }, 1800);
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
      setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.signOutFailed"),
      );
      setSigningOut(false);
    }
  }

  return (
    <div class="dock-profile-control relative inline-flex items-center">
      <DockControlledPopover desktop={props.desktop} menu="profile-menu">
        <PopoverTrigger
          class="dock-avatar-trigger relative inline-flex size-9 min-h-0 min-w-0 flex-none items-center justify-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-sm font-medium text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)]"
          aria-label={
            derived.settingsAlertCount() > 0
              ? t("desktop.accountMenuForWithAlerts", {
                  name: currentUser().name,
                  count: derived.settingsAlertCount(),
                })
              : t("desktop.accountMenuFor", { name: currentUser().name })
          }
          data-active={
            windowState.activeMenu() === "profile-menu" || windowState.desktopSpace() === "settings"
              ? "true"
              : "false"
          }
          data-tip={currentUser().name}
          onPointerEnter={prefetchSettings}
          onFocus={prefetchSettings}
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
          <Show when={derived.settingsAlertCount() > 0}>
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
          <div class="settings-identity grid gap-1 px-1.5 pt-0.5 pb-0.5">
            <small class="font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink-muted uppercase">
              {t("desktop.signedInAs")}
            </small>
            <strong class="font-medium [overflow-wrap:anywhere]">{currentUser().name}</strong>
            <span class="text-xs leading-[1.35] text-ink-muted [overflow-wrap:anywhere]">
              {currentUser().email}
            </span>
          </div>
          <div class="dock-mcp-section grid min-w-0 gap-1.5 border-t border-line-subtle pt-2.5">
            <span class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
              {t("workspace.localAgentMcpUrlLabel")}
            </span>
            <div class="flex min-w-0 items-center gap-1.5 rounded-md border border-line-subtle bg-metadata/60 px-2 py-1">
              <code class="min-w-0 flex-1 truncate font-mono text-[11px] text-ink" title={mcpURL()}>
                {mcpURL()}
              </code>
              <Button
                class="h-6 min-h-0 flex-none rounded-pill border border-line-default bg-card px-2 py-0 text-[11px] font-medium text-ink shadow-none transition-colors hover:bg-card-hover"
                onClick={() => void copyMcpURL()}
              >
                {mcpCopied() ? t("common.copied") : t("common.copyUrl")}
              </Button>
            </div>
          </div>
          <div class="dock-account-links grid gap-0.5 border-t border-line-subtle pt-2">
            <button
              type="button"
              class={ACCOUNT_ITEM_CLASS}
              onPointerEnter={prefetchSettings}
              onFocus={prefetchSettings}
              onClick={() => {
                windowState.closeMenus();
                workspaceActions.openSettings(
                  derived.settingsAlertCount() > 0
                    ? { scope: "project", category: "monitoring" }
                    : undefined,
                );
              }}
            >
              <Icon name="settings" />
              <span class="dock-account-label flex-1">{t("common.settings")}</span>
              <Show
                when={derived.settingsAlertCount() > 0}
                fallback={
                  <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                    ⌘,
                  </kbd>
                }
              >
                <span class="dock-attention-badge inline-grid h-[18px] min-w-[18px] place-items-center rounded-pill bg-river-deep px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse">
                  {derived.settingsAlertCount()}
                </span>
              </Show>
            </button>
            <Show when={props.onOpenShortcuts}>
              {(openShortcuts) => (
                <button
                  type="button"
                  class={ACCOUNT_ITEM_CLASS}
                  onClick={() => {
                    windowState.closeMenus();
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
                    aria-label={option.label()}
                    data-tip={option.label()}
                    data-tip-speed="quick"
                    class="dock-appearance-option inline-flex h-7 min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-2 text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-150 ease-standard hover:not-aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-aria-pressed:text-ink aria-pressed:bg-segment-active aria-pressed:text-ink aria-pressed:shadow-segment-active [&_svg]:size-3.5"
                  >
                    <Icon name={option.icon} />
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
          </div>
          <DockWallpaperSection desktop={props.desktop} />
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
