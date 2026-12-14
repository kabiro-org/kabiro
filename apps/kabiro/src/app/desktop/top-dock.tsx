import type { JSX } from "@solidjs/web";
import { createSignal, For, onCleanup, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface";
import { ticketReference } from "../../planning/projects/contracts";
import { getSignOutDestination } from "../../platform/server-functions/platform";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { formatPlural, type TranslationKey, t } from "../i18n/client";
import { Button } from "../ui/button";
import { createClipboardFeedback } from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import { desktopBackgrounds } from "./artworks";
import type { SplitPaneSlot } from "./desktop-space-state";
import { type DesktopContext, useDesktopWorkspace } from "./kabiro-view-models";
import type { KabiroDesktopProps } from "./kabiro-workspace-state";

export type DockDragPayload =
  | { kind: "orchestrator" | "agents" | "system" | "wiki" | "ide" | "preview" }
  | { kind: "ticket"; ticketID: string }
  | { kind: "draft"; tabID: string }
  | { kind: "pane"; slot: SplitPaneSlot };

export interface OpenTicketPill {
  id: string;
  kind?: "ticket" | "draft";
  ticketID: string;
  ref: string;
  title: string;
  active: boolean;
}

export const DOCK_DRAG_MIME = "application/x-kabiro-dock-item";

export function writeDockDragPayload(event: DragEvent, payload: DockDragPayload) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData(DOCK_DRAG_MIME, JSON.stringify(payload));
  event.dataTransfer.setData("text/plain", payload.kind);
}

export function readDockDragPayload(event: DragEvent): DockDragPayload | undefined {
  const raw = event.dataTransfer?.getData(DOCK_DRAG_MIME);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as DockDragPayload;
  } catch {
    return undefined;
  }
}

type DockAppId = "home" | "agents" | "system" | "wiki" | "ide" | "preview";

const PROJECT_OPTION_SELECTOR = "button[data-popover-option]:not(:disabled)";
const ACCOUNT_ITEM_CLASS =
  "dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted";
const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; icon: IconName; label: () => string }> = [
  { id: "system", icon: "monitor", label: () => t("common.system") },
  { id: "light", icon: "sun", label: () => t("common.light") },
  { id: "dark", icon: "moon", label: () => t("common.dark") },
];

function userInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return parts.length === 1
    ? (parts[0] ?? "?").slice(0, 2).toUpperCase()
    : `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
}

function userAvatarUrl(user: KabiroDesktopProps["session"]["user"]): string | undefined {
  const c = user as { image?: unknown; avatarUrl?: unknown };
  const raw =
    typeof c.image === "string"
      ? c.image
      : typeof c.avatarUrl === "string"
        ? c.avatarUrl
        : undefined;
  return raw?.trim() || undefined;
}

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
        } else if (windowState.activeMenu() === props.menu) windowState.closeMenus();
      }}
    >
      {props.children}
    </Popover>
  );
}

function DockProjectMenu(props: { desktop: DesktopContext }) {
  let projectSearchInput: HTMLInputElement | undefined;
  const { bootstrap, derived } = props.desktop;
  const { windowState, signals, board, planning, projectSetup, setError } = props.desktop.core;
  const { workspaceActions } = props.desktop.controllers;
  const otherProjectsWaiting = () => derived.otherProjectsNeedsYouItems().length;
  const waitingFor = (id: string) =>
    derived.allNeedsYouItems().filter((i) => i.projectId === id).length;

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
          <NotificationBadge count={otherProjectsWaiting()} />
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
            onKeyDown={(e) =>
              navigatePopoverList(e.currentTarget, PROJECT_OPTION_SELECTOR, e, {
                allowFromInput: true,
                searchInput: projectSearchInput,
              })
            }
          >
            <div class="menu-heading flex items-center justify-between gap-4 border-b border-line-subtle px-1 pt-0.5 pb-2.5">
              <strong class="font-medium">{t("common.projects")}</strong>
              <Show when={Boolean(bootstrap.session.systemManager && projectSetup)}>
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
                  ref={(el) => {
                    projectSearchInput = el;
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
                    ? t("desktop.noProjectMatches", { query: signals.projectSearchQuery().trim() })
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
                        <NotificationBadge count={waitingFor(project().id)} class="bg-warning/90" />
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
                  disabled={!permissions.canManageProject()}
                  aria-disabled={savingBackground() ? "true" : undefined}
                  onPointerEnter={() => setHoveredBackground(background.key)}
                  onFocus={() => setHoveredBackground(background.key)}
                  onBlur={() => setHoveredBackground(undefined)}
                  onClick={() => void windowState.chooseDesktopBackground(background.key)}
                >
                  <img
                    src={`/art/${background.key}-thumb.jpg`}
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

function DockProfileMenu(props: {
  desktop: DesktopContext;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const { bootstrap, userProfile, derived } = props.desktop;
  const { windowState, setError } = props.desktop.core;
  const { workspaceActions } = props.desktop.controllers;
  const [signingOut, setSigningOut] = createSignal(false);
  const mcpCopy = createClipboardFeedback(() => "dock-mcp-url");
  const currentUser = () => userProfile() ?? bootstrap.session.user;
  const mcpURL = () =>
    typeof window !== "undefined" ? `${window.location.origin}/api/mcp` : "/api/mcp";
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  const [avatarFailed, setAvatarFailed] = createSignal(() => {
    rawAvatarSrc();
    return false;
  });
  const avatarSrc = () => (avatarFailed() ? undefined : rawAvatarSrc());

  async function signOut() {
    if (signingOut()) return;
    setSigningOut(true);
    try {
      const destination = await getSignOutDestination({ data: [] });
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
                onClick={() => void mcpCopy.copy(mcpURL())}
              >
                {mcpCopy.state() === "success" ? t("common.copied") : t("common.copyUrl")}
              </Button>
            </div>
          </div>
          <div class="dock-account-links grid gap-0.5 border-t border-line-subtle pt-2">
            <button
              type="button"
              class={ACCOUNT_ITEM_CLASS}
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

function createDockApps(getDesktop: () => DesktopContext): ReadonlyArray<{
  id: DockAppId;
  label: TranslationKey;
  tooltip: TranslationKey;
  kbd: string;
  icon: IconName;
  active: () => boolean;
  disabled: () => boolean;
  drag?: DockDragPayload;
  onClick: (beside: boolean) => void;
}> {
  const noProject = () => !getDesktop().core.board.selectedProject();
  return [
    {
      id: "home",
      label: "desktop.home",
      tooltip: "desktop.homeBoard",
      kbd: "G,H",
      icon: "home",
      active: () => getDesktop().core.windowState.desktopSpace() === "board",
      disabled: () => false,
      onClick: () => getDesktop().commands.spaceActions.openHome(),
    },
    {
      id: "agents",
      label: "desktop.agents",
      tooltip: "desktop.dockAgentsTooltip",
      kbd: "G,A",
      icon: "agents",
      active: () => getDesktop().core.windowState.desktopSpace() === "agents",
      disabled: noProject,
      drag: { kind: "agents" },
      onClick: (beside) => getDesktop().derived.openAgentsSpace(beside),
    },
    {
      id: "system",
      label: "common.system",
      tooltip: "desktop.dockSystemTooltip",
      kbd: "G,S",
      icon: "system",
      active: () => getDesktop().core.windowState.desktopSpace() === "system",
      disabled: () =>
        noProject() ||
        (!getDesktop().core.permissions.canDevelopProject() &&
          !getDesktop().core.permissions.canManageProject()),
      drag: { kind: "system" },
      onClick: (beside) => getDesktop().derived.openSystemSpace(beside),
    },
    {
      id: "wiki",
      label: "common.wiki",
      tooltip: "desktop.dockWikiTooltip",
      kbd: "G,W",
      icon: "knowledge",
      active: () => getDesktop().core.windowState.desktopSpace() === "wiki",
      disabled: noProject,
      drag: { kind: "wiki" },
      onClick: (beside) => void getDesktop().commands.openWikiSpace(beside),
    },
    {
      id: "ide",
      label: "desktop.ide",
      tooltip: "desktop.dockIdeTooltip",
      kbd: "G,I",
      icon: "ide",
      active: () => getDesktop().derived.activeSlots().includes("ide"),
      disabled: () => noProject() || !getDesktop().core.permissions.canDevelopProject(),
      drag: { kind: "ide" },
      onClick: (beside) => void getDesktop().commands.spaceActions.openPersonalIDE(beside),
    },
    {
      id: "preview",
      label: "common.preview",
      tooltip: "desktop.dockPreviewTooltip",
      kbd: "G,P",
      icon: "preview",
      active: () => getDesktop().derived.activeSlots().includes("preview"),
      disabled: () => noProject() || !getDesktop().commands.spaceActions.mainPreviewTarget(),
      drag: { kind: "preview" },
      onClick: (beside) => void getDesktop().commands.spaceActions.openLiveApp(beside),
    },
  ];
}

function ClosePillButton(props: { pill: OpenTicketPill; class?: string; onClose: () => void }) {
  return (
    <Button
      variant="icon"
      size="xs"
      class={`size-5 min-h-0 min-w-0 rounded-full text-ink-faint [&_svg]:size-[11px]${props.class ? ` ${props.class}` : ""}`}
      aria-label={t("desktop.closeTicketPill", {
        ref: props.pill.kind === "draft" ? props.pill.title : props.pill.ref,
      })}
      onClick={(e) => {
        e.stopPropagation();
        props.onClose();
      }}
    >
      <Icon name="close" />
    </Button>
  );
}

function DockTicketPills(props: { desktop: DesktopContext; onPointerEnter: () => void }) {
  const [ticketOverflowOpen, setTicketOverflowOpen] = createSignal(false);
  const visibleTicketPills = () => {
    const all = props.desktop.derived.openTicketPills();
    if (all.length <= 2) return all;
    const active = all.find((p) => p.active);
    const firstDraft = all.find((p) => p.kind === "draft" && p.id !== active?.id);
    if (!active) {
      if (!firstDraft) return all.slice(0, 2);
      const other = all.find((p) => p.id !== firstDraft.id);
      return other ? [firstDraft, other] : [firstDraft];
    }
    if (firstDraft) return [active, firstDraft];
    const next = all.find((p) => p.id !== active.id);
    return next ? [active, next] : [active];
  };
  const overflowTicketPills = () => {
    const shown = new Set(visibleTicketPills().map((p) => p.id));
    return props.desktop.derived.openTicketPills().filter((p) => !shown.has(p.id));
  };
  const pillDisplayLabel = (pill: OpenTicketPill) => {
    if (pill.kind !== "draft") return pill.ref || ticketReference(pill.ticketID);
    const trimmed = pill.title.trim();
    return trimmed && trimmed !== t("common.newTicket") ? trimmed : pill.ref;
  };

  return (
    <Show when={props.desktop.derived.openTicketPills().length > 0}>
      <span
        class="dock-divider relative z-10 mx-1 h-5 w-px flex-none bg-line-default"
        aria-hidden="true"
        onPointerEnter={props.onPointerEnter}
      />
      <div
        class="dock-ticket-pills relative z-10 inline-flex flex-none items-center gap-1"
        onPointerEnter={props.onPointerEnter}
      >
        <For each={visibleTicketPills()} keyed={(pill) => pill.id}>
          {(pill) => {
            const isDraft = () => pill().kind === "draft";
            return (
              <div
                class="dock-ticket-pill group/pill inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] pr-1 pl-2 transition-[background-color,border-color] duration-150 ease-standard data-[draft=true]:border-dashed data-[draft=true]:border-[color-mix(in_srgb,var(--color-warning)_48%,transparent)] data-[draft=true]:bg-[color-mix(in_srgb,var(--color-warning)_9%,transparent)] data-[active=true]:border-solid data-[active=true]:border-line-accent data-[active=true]:bg-accent max-[640px]:h-7"
                data-active={pill().active ? "true" : "false"}
                data-draft={isDraft() ? "true" : undefined}
              >
                <Button
                  class="dock-ticket-pill-open inline-flex h-full min-h-0 items-center gap-1 whitespace-nowrap border-0 bg-transparent pr-1 pl-0 font-mono text-xs font-medium leading-none text-ink shadow-none focus-visible:outline-offset-0 group-data-[active=true]/pill:font-semibold group-data-[active=true]/pill:text-river-deep [&_svg]:size-[13px] [&_svg]:flex-none"
                  draggable="true"
                  onDragStart={(e) =>
                    writeDockDragPayload(
                      e,
                      isDraft()
                        ? { kind: "draft", tabID: pill().id }
                        : { kind: "ticket", ticketID: pill().ticketID },
                    )
                  }
                  data-tip={`${pill().ref} · ${pill().title}`}
                  aria-current={pill().active ? "page" : undefined}
                  onClick={(e) => props.desktop.derived.openTicketPill(pill().ticketID, e.altKey)}
                >
                  <Show
                    when={isDraft()}
                    fallback={<Icon name="ticket" weight={pill().active ? "duotone" : "regular"} />}
                  >
                    <span class="size-1.5 flex-none rounded-full bg-warning" aria-hidden="true" />
                  </Show>
                  <span class="dock-ticket-ref max-w-[116px] truncate">
                    {pillDisplayLabel(pill())}
                  </span>
                </Button>
                <ClosePillButton
                  pill={pill()}
                  class="dock-ticket-pill-close pointer-coarse:size-8 pointer-coarse:min-h-[32px] pointer-coarse:min-w-[32px]"
                  onClose={() => props.desktop.derived.closeTicketPill(pill().ticketID)}
                />
              </div>
            );
          }}
        </For>
        <Show when={overflowTicketPills().length > 0}>
          <Popover open={ticketOverflowOpen()} onOpenChange={setTicketOverflowOpen}>
            <PopoverTrigger
              class="dock-ticket-overflow inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 font-mono text-xs font-medium text-ink-muted hover:bg-accent hover:text-river-deep max-[640px]:h-7"
              aria-label={t("desktop.moreOpenTicketsAria", { count: overflowTicketPills().length })}
            >
              {t("desktop.moreOpenTickets", { count: overflowTicketPills().length })}
            </PopoverTrigger>
            <PopoverContent
              class="floating-menu grid max-h-[calc(100dvh-72px)] w-[min(18rem,calc(100vw-24px))] gap-1"
              align="end"
              sideOffset={8}
              aria-label={t("desktop.moreOpenTicketsAria", { count: overflowTicketPills().length })}
            >
              <For each={overflowTicketPills()} keyed={(pill) => pill.id}>
                {(pill) => (
                  <div class="flex items-center justify-between gap-1 rounded-popover-item px-2 py-1.5 hover:bg-accent">
                    <Button
                      class="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs text-ink shadow-none"
                      onClick={(e) => {
                        setTicketOverflowOpen(false);
                        props.desktop.derived.openTicketPill(pill().ticketID, e.altKey);
                      }}
                    >
                      <Show when={pill().kind === "draft"}>
                        <span
                          class="size-1.5 flex-none rounded-full bg-warning"
                          aria-hidden="true"
                        />
                      </Show>
                      <span
                        class={`font-mono font-medium ${pill().kind === "draft" ? "text-warning" : "text-river-deep"}`}
                      >
                        {pill().ref || ticketReference(pill().ticketID)}
                      </span>
                      <span class="truncate text-ink-muted">{pill().title}</span>
                    </Button>
                    <ClosePillButton
                      pill={pill()}
                      onClose={() => props.desktop.derived.closeTicketPill(pill().ticketID)}
                    />
                  </div>
                )}
              </For>
            </PopoverContent>
          </Popover>
        </Show>
      </div>
    </Show>
  );
}

export function TopDock(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const desktop = useDesktopWorkspace();
  const [hoverLens, setHoverLens] = createSignal({ left: 0, width: 0, visible: false });
  let lensTimer: ReturnType<typeof setTimeout> | undefined;
  const clearLensTimer = () => {
    clearTimeout(lensTimer);
    lensTimer = undefined;
  };
  onCleanup(clearLensTimer);
  const moveHoverLens = (button: HTMLButtonElement) => {
    clearLensTimer();
    if (button.disabled) setHoverLens((p) => (p.visible ? { ...p, visible: false } : p));
    else setHoverLens({ left: button.offsetLeft, width: button.offsetWidth, visible: true });
  };
  const hideHoverLens = () => {
    clearLensTimer();
    lensTimer = setTimeout(() => {
      lensTimer = undefined;
      setHoverLens((p) => (p.visible ? { ...p, visible: false } : p));
    }, 75);
  };
  const dockApps = createDockApps(() => desktop);
  const needsYouCount = () => desktop.derived.allNeedsYouItems().length;
  const agentActive = () => desktop.core.windowState.agentOpen();

  return (
    <header class="top-dock-bar relative z-[var(--layer-topbar)] grid h-[var(--top-dock-height,44px)] min-h-[var(--top-dock-height,44px)] flex-none grid-cols-[minmax(196px,1fr)_minmax(0,auto)_minmax(196px,1fr)] items-center gap-2 px-0.5 has-[.floating-menu]:z-[calc(var(--layer-modal)+1)] max-[1024px]:grid-cols-[auto_minmax(0,1fr)_auto] max-[640px]:h-10 max-[640px]:min-h-10 max-[640px]:gap-1">
      <div class="top-dock-left relative flex min-w-0 items-center gap-1.5 max-[640px]:gap-1">
        <Button
          class={`dock-icon-pill dock-orchestrator-button group relative inline-grid size-9 min-h-0 min-w-0 flex-none place-items-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover disabled:opacity-45 data-[active=true]:border-line-accent data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,var(--material-chrome-hover))] data-[active=true]:text-river-deep data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] data-[active=true]:hover:not-disabled:bg-[color-mix(in_srgb,var(--color-river-deep)_22%,var(--material-chrome-hover))] [&_svg]:size-[15px] [&_svg]:flex-none${needsYouCount() > 0 ? " has-attention" : ""}`}
          aria-label={
            needsYouCount() > 0
              ? formatPlural(needsYouCount(), {
                  one: "desktop.assistantNeedsAttentionOne",
                  other: "desktop.assistantNeedsAttentionOther",
                })
              : t("desktop.kabiroAssistant")
          }
          aria-pressed={agentActive() ? "true" : "false"}
          data-active={agentActive() ? "true" : "false"}
          data-tip={
            needsYouCount() > 0
              ? t("desktop.orchestratorWaiting", { count: needsYouCount() })
              : t(agentActive() ? "desktop.hideOrchestrator" : "desktop.openOrchestrator")
          }
          data-tip-kbd="⌘J"
          data-tip-speed={needsYouCount() > 0 ? "quick" : "normal"}
          disabled={!desktop.core.board.selectedProject()}
          draggable="false"
          onClick={() =>
            void desktop.commands.spaceActions.openOrchestrator(true, { toggle: true })
          }
        >
          <Icon
            name={agentActive() ? "agent-panel" : "agent"}
            weight={agentActive() ? "duotone" : "regular"}
          />
          <Show
            when={needsYouCount() > 0}
            fallback={
              <Show when={desktop.derived.runningBuildCount() > 0}>
                <span
                  class="dock-orchestrator-live absolute top-[7px] right-[7px] size-[7px] rounded-full bg-river shadow-[0_0_0_2px_var(--material-window)]"
                  aria-hidden="true"
                />
              </Show>
            }
          >
            <span
              class="dock-orchestrator-badge pointer-events-none absolute -top-[3px] -right-1 inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-pill border-2 border-window bg-warning px-1 font-mono text-[10px] font-semibold leading-none tracking-normal text-ink-inverse shadow-control"
              aria-hidden="true"
            >
              {needsYouCount() > 99 ? "99+" : needsYouCount()}
            </span>
          </Show>
        </Button>
      </div>
      <nav
        class="top-dock-center flex max-w-full min-w-0 justify-center"
        aria-label={t("desktop.workspaceDockAria")}
      >
        <div
          class="top-dock-pill relative inline-flex h-10 max-w-full items-center gap-0.5 overflow-x-auto rounded-pill border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] p-1 shadow-float [backdrop-filter:var(--backdrop-chrome)] [scrollbar-width:none] max-[640px]:h-10 max-[640px]:p-0.5 [&::-webkit-scrollbar]:hidden"
          onPointerLeave={hideHoverLens}
        >
          <span
            class="dock-hover-lens pointer-events-none absolute top-1 left-0 z-0 h-8 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_7%,var(--material-chrome-hover))] opacity-0 shadow-[inset_0_1px_0_var(--glass-specular-top),inset_0_0_0_0.5px_var(--glass-border)] transition-[transform,width,opacity] duration-200 ease-glass-spring will-change-[transform,width,opacity] data-[visible=true]:opacity-72 motion-reduce:hidden pointer-coarse:hidden [@media(hover:none)]:hidden"
            aria-hidden="true"
            data-visible={hoverLens().visible ? "true" : "false"}
            style={{
              width: `${hoverLens().width}px`,
              transform: `translate3d(${hoverLens().left}px, 0, 0)`,
            }}
          />
          <For each={dockApps}>
            {(app) => (
              <Button
                class="dock-app-item relative z-10 inline-flex h-8 min-h-0 flex-none items-center justify-center gap-1.5 whitespace-nowrap rounded-pill border-0 bg-transparent px-3 text-sm font-medium text-ink-muted shadow-none transition-[background-color,color,scale] duration-150 ease-standard hover:not-disabled:text-ink focus-visible:outline-offset-0 active:not-disabled:scale-[var(--glass-press-scale)] disabled:opacity-38 data-[active=true]:bg-accent-strong data-[active=true]:font-semibold data-[active=true]:text-river-deep data-[active=true]:shadow-[inset_0_1px_0_var(--glass-specular-inner)] max-[820px]:w-[34px] max-[820px]:px-0 max-[640px]:size-9 motion-reduce:hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] [&_svg]:size-[15px] [&_svg]:flex-none"
                aria-label={t(app.label)}
                aria-current={app.active() ? "page" : undefined}
                data-active={app.active() ? "true" : "false"}
                disabled={app.disabled()}
                data-tip={t(app.tooltip)}
                data-tip-kbd={app.kbd}
                draggable={app.drag && !app.disabled() ? "true" : "false"}
                onPointerEnter={(e) => {
                  if (e.pointerType !== "touch") moveHoverLens(e.currentTarget);
                }}
                onDragStart={(e) => {
                  if (app.drag) writeDockDragPayload(e, app.drag);
                }}
                onClick={(e) => app.onClick(e.altKey)}
              >
                <Icon name={app.icon} weight={app.active() ? "duotone" : "regular"} />
                <span class="dock-app-label max-[820px]:hidden">{t(app.label)}</span>
              </Button>
            )}
          </For>
          <DockTicketPills desktop={desktop} onPointerEnter={hideHoverLens} />
        </div>
      </nav>
      <div class="top-dock-right relative flex min-w-0 items-center justify-self-end gap-1.5 max-[640px]:gap-1">
        <DockProjectMenu desktop={desktop} />
        <DockProfileMenu desktop={desktop} onOpenShortcuts={props.onOpenShortcuts} />
      </div>
    </header>
  );
}
