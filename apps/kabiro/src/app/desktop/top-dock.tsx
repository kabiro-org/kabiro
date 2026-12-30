import { useNavigate, useSearch } from "@tanstack/solid-router";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import type { BesidePane } from "../navigation/params";
import { Button } from "../ui/button";
import { createClipboardFeedback, KBD_CLASS, signOutSession } from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, IconBox } from "../ui/icon";
import { Input } from "../ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { canInstallApp, promptInstallApp } from "../ui/pwa";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import {
  DESKTOP_SPACES,
  DESKTOP_THEME_OPTIONS,
  type KabiroDesktopProps,
  resolveEffectiveBeside,
  selectOpenTicketPills,
  useDesktopShell,
} from "./desktop-space-state";
import { desktopBackgrounds } from "./kabiro-window-state";

export type OpenTicketPill = {
  id: string;
  kind?: "ticket" | "draft";
  ticketID: string;
  ref: string;
  title: string;
  active: boolean;
};

export type DockSplitPayload =
  | { readonly kind: "beside"; readonly pane: BesidePane }
  | { readonly kind: "space"; readonly space: "system" | "wiki" }
  | { readonly kind: "ticket"; readonly ticketID: string };

const DOCK_SPLIT_MIME = "application/x-kabiro-dock-split";
const VALID_SPLIT_PANES = new Set<BesidePane>(["board", "ide", "preview"]);
export const hasDockSplitType = (e: DragEvent) =>
  Boolean(
    e.dataTransfer?.types &&
      [...e.dataTransfer.types].some((v) => v.toLowerCase() === DOCK_SPLIT_MIME),
  );
const writeDockSplitPayload = (e: DragEvent, payload: DockSplitPayload) => {
  if (!e.dataTransfer) return;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData(DOCK_SPLIT_MIME, JSON.stringify(payload));
  e.dataTransfer.setData("text/plain", payload.kind);
};
export const readDockSplitPayload = (e: DragEvent): DockSplitPayload | undefined => {
  const raw = e.dataTransfer?.getData(DOCK_SPLIT_MIME)?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed["kind"] === "beside" &&
      typeof parsed["pane"] === "string" &&
      VALID_SPLIT_PANES.has(parsed["pane"] as BesidePane)
    )
      return { kind: "beside", pane: parsed["pane"] as BesidePane };
    if (parsed["kind"] === "space" && (parsed["space"] === "system" || parsed["space"] === "wiki"))
      return { kind: "space", space: parsed["space"] };
    if (parsed["kind"] === "ticket" && typeof parsed["ticketID"] === "string" && parsed["ticketID"])
      return { kind: "ticket", ticketID: parsed["ticketID"] };
  } catch {}
  return undefined;
};

const ACCOUNT_ITEM_CLASS =
  "dock-account-item flex min-h-[var(--control-height)] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-[var(--duration-fast)] ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted";
const DOCK_FLAT_BTN =
  "relative border border-transparent bg-transparent shadow-none transition-[background-color,color,scale,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-row-hover active:not-disabled:scale-[var(--glass-press-scale)]";
const DOCK_ITEM_CLASS = (compact: boolean) =>
  `dock-app-item ${DOCK_FLAT_BTN} relative z-10 inline-grid ${
    compact ? "size-7" : "size-8"
  } min-h-0 flex-none place-items-center rounded-pill p-0 text-ink-muted hover:not-disabled:not-data-[active=true]:text-ink focus-visible:outline-offset-0 disabled:opacity-38 data-[active=true]:bg-segment-active data-[active=true]:text-ink data-[active=true]:shadow-segment-active [&_svg]:size-[15px] [&_svg]:flex-none`;
const DOCK_RAIL_GLASS_CIRCLE =
  "glass-chrome relative transition-[background-color,border-color,color,scale,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-chrome-hover active:not-disabled:scale-[var(--glass-press-scale)]";
const SECTION_LABEL_CLASS =
  "p-0 text-xs font-semibold tracking-[var(--tracking-wide)] text-ink-faint uppercase";

const userInitials = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (
    parts.length === 1
      ? (parts[0] ?? "?").slice(0, 2)
      : `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`
  ).toUpperCase();
};
const userAvatarUrl = (user: KabiroDesktopProps["session"]["user"]) => {
  const c = user as { image?: unknown; avatarUrl?: unknown };
  const raw =
    typeof c.image === "string" ? c.image : typeof c.avatarUrl === "string" ? c.avatarUrl : "";
  return raw.trim() || undefined;
};
const bindMenuPopover = (menu: "project-menu" | "profile-menu") => {
  const { windowState } = useDesktopShell();
  return {
    open: () => windowState.activeMenu() === menu,
    onOpenChange: (next: boolean) =>
      next
        ? windowState.activeMenu() !== menu && windowState.toggleMenu(menu)
        : windowState.activeMenu() === menu && windowState.closeMenus(),
  };
};

function DockProjectMenu(p: { side: "bottom" | "right"; horizontal: boolean }) {
  const s = useDesktopShell();
  const pop = bindMenuPopover("project-menu");
  const [query, setQuery] = createSignal("");
  let filterRef: HTMLInputElement | undefined;
  const otherWaiting = () =>
    s.selectedProjectID()
      ? s.inbox.allNeedsYou().filter((i) => i.projectId !== s.selectedProjectID()).length
      : 0;
  const projects = () => s.planning.projects() ?? [];
  const filteredProjects = createMemo(() => {
    const needle = query().trim().toLowerCase();
    if (!needle) return projects();
    return projects().filter(
      (project) =>
        project.name.toLowerCase().includes(needle) || project.slug.toLowerCase().includes(needle),
    );
  });
  return (
    <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
      <Popover
        open={pop.open()}
        onOpenChange={(next) => {
          if (!next) setQuery("");
          pop.onOpenChange(next);
        }}
      >
        <PopoverTrigger
          class={[
            "dock-project-trigger group inline-grid min-h-0 min-w-0 flex-none place-items-center rounded-full p-0 text-xs font-semibold text-ink data-[active=true]:border-line-accent data-[active=true]:text-river-deep",
            p.horizontal
              ? "relative size-8 border border-line-default bg-segment-active shadow-xs transition-[background-color,border-color,color,scale] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-accent hover:not-disabled:bg-accent hover:not-disabled:text-river-deep active:not-disabled:scale-[var(--glass-press-scale)] data-[active=true]:bg-accent-strong"
              : `${DOCK_RAIL_GLASS_CIRCLE} size-9 data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control),var(--glass-rim),var(--shadow-selection-ring)]`,
          ]}
          aria-label={t("desktop.openProjectMenu", {
            project: s.board.selectedProject()?.name ?? t("common.desktopEmptyChooseProject"),
          })}
          data-active={pop.open() ? "true" : "false"}
          data-tip={
            otherWaiting() > 0
              ? `${s.board.selectedProject()?.name ?? t("desktop.switchProject")} · ${t("desktop.unreadAttentionCount", { count: otherWaiting() })}`
              : (s.board.selectedProject()?.name ?? t("desktop.switchProject"))
          }
          data-tip-side={p.side}
        >
          <span class="dock-project-name font-mono text-2xs font-bold tracking-tight text-current">
            {userInitials(s.board.selectedProject()?.name ?? "K")}
          </span>
        </PopoverTrigger>
        {otherWaiting() > 0 && (
          <span
            class="pointer-events-none absolute -top-0.5 -right-0.5 z-20 size-2 rounded-full bg-warning ring-2 ring-window"
            aria-hidden="true"
          />
        )}
        <PopoverContent
          class="floating-menu dock-project-menu flex max-h-[calc(100dvh-72px)] w-[min(22rem,calc(100vw-24px))] flex-col overflow-hidden p-0"
          id="project-popover"
          side={p.side}
          align="start"
          sideOffset={10}
          initialFocus="input"
          aria-label={t("common.projects")}
          onKeyDown={(e) =>
            navigatePopoverList(
              e.currentTarget as HTMLElement,
              "button[data-popover-option]:not(:disabled)",
              e,
              {
                allowFromInput: true,
                searchInput: filterRef,
                selectFirstOnEnter: true,
              },
            )
          }
        >
          <div class="menu-heading flex flex-none items-center gap-2 border-b border-line-subtle/80 px-2.5 py-2">
            <IconBox name="search" class="size-3.5 text-ink-faint [&_svg]:size-3.5" />
            <Input
              ref={(el) => {
                filterRef = el;
              }}
              type="search"
              class="h-6 min-h-6 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 text-sm text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
              aria-label={t("desktop.filterProjectsAria")}
              placeholder={t("desktop.filterProjectsPlaceholder")}
              value={query()}
              onValueChange={setQuery}
            />
            {Boolean(s.bootstrap.session.systemManager && s.projectSetup) && (
              <Button
                variant="quiet"
                size="xs"
                onClick={() => {
                  s.windowState.closeMenus();
                  s.setError("");
                  s.projectSetup?.open();
                }}
              >
                {t("common.createProject")}
              </Button>
            )}
          </div>
          <div class="project-list flex min-h-0 max-h-[min(50vh,320px)] flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
            {!projects().length && (
              <p class="project-list-empty m-0 p-2 text-sm text-ink-muted" role="status">
                {t("desktop.noProjectsYet")}
              </p>
            )}
            {projects().length > 0 && !filteredProjects().length && (
              <p class="project-list-empty m-0 p-2 text-sm text-ink-muted" role="status">
                {t("desktop.noMatchingProjects")}
              </p>
            )}
            <For each={filteredProjects()} keyed={(item) => item.id}>
              {(project) => (
                <button
                  type="button"
                  class={
                    s.selectedProjectID() === project().id
                      ? "project-row selected project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] px-2.5 py-1.5 text-left text-river-deep hover:bg-accent-strong"
                      : "project-row project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-transparent px-2.5 py-1.5 text-left text-ink hover:bg-accent"
                  }
                  data-popover-option
                  data-project-slug={project().slug}
                  aria-current={s.selectedProjectID() === project().id ? "true" : undefined}
                  onClick={() => {
                    s.windowState.closeMenus();
                    s.setStore((st) => {
                      st.crossProjectReturn = undefined;
                    });
                    s.nav.selectProject(project().id);
                  }}
                >
                  <span class="min-w-0 flex-1 truncate text-sm font-medium">{project().name}</span>
                  <span class="inline-flex flex-none items-center gap-1.5">
                    <NotificationBadge
                      count={
                        s.inbox.allNeedsYou().filter((i) => i.projectId === project().id).length
                      }
                      class="bg-warning/90"
                    />
                    {s.selectedProjectID() === project().id && (
                      <IconBox name="check" class="size-3.5 text-river-deep [&_svg]:size-[13px]" />
                    )}
                  </span>
                </button>
              )}
            </For>
          </div>
          <Show
            when={
              s.personalSandbox.enabled() &&
              !projects().some((proj) => proj.slug.startsWith("sandbox-"))
            }
          >
            <div class="border-t border-line-subtle p-1.5">
              <button
                type="button"
                class="project-row project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-transparent px-2.5 py-1.5 text-left hover:bg-accent"
                data-popover-option
                disabled={s.personalSandbox.busy()}
                onClick={() => {
                  s.windowState.closeMenus();
                  void s.personalSandbox.open().then((id) => {
                    if (id) s.nav.selectProject(id);
                  });
                }}
              >
                <span class="grid min-w-0 gap-0.5">
                  <strong class="text-sm font-medium text-ink">
                    {s.personalSandbox.busy()
                      ? t("onboarding.sandboxOpening")
                      : t("onboarding.mySandbox")}
                  </strong>
                  <small class="truncate text-xs font-normal text-ink-faint normal-case">
                    {t("onboarding.mySandboxSubtitle")}
                  </small>
                </span>
              </button>
            </div>
          </Show>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function DockProfileMenu(p: {
  side: "bottom" | "right";
  horizontal: boolean;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const s = useDesktopShell();
  const pop = bindMenuPopover("profile-menu");
  const [signingOut, setSigningOut] = createSignal(false);
  const currentUser = () => s.userProfile() ?? s.bootstrap.session.user;
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  const [avatarFailed, setAvatarFailed] = createSignal(() => {
    rawAvatarSrc();
    return false;
  });
  const mcpURL = () => `${window.location.origin}/api/mcp`;
  const mcpClipboard = createClipboardFeedback(pop.open);
  const activeBg = () =>
    desktopBackgrounds.find((i) => i.key === s.windowState.desktopBackgroundKey()) ??
    desktopBackgrounds[0];
  const profileActive = () => pop.open() || s.windowState.desktopSpace() === "settings";

  return (
    <div class="dock-profile-control relative inline-flex items-center">
      <Popover open={pop.open()} onOpenChange={pop.onOpenChange}>
        <PopoverTrigger
          class={[
            "dock-avatar-trigger group inline-flex min-h-0 min-w-0 flex-none items-center justify-center rounded-full p-0 text-sm font-medium text-ink data-[active=true]:border-line-accent",
            p.horizontal
              ? `${DOCK_FLAT_BTN} size-8 data-[active=true]:bg-segment-active data-[active=true]:shadow-segment-active`
              : `${DOCK_RAIL_GLASS_CIRCLE} size-9 data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control),var(--glass-rim),var(--shadow-selection-ring)]`,
          ]}
          aria-label={t("desktop.accountMenuFor", { name: currentUser().name })}
          data-active={profileActive() ? "true" : "false"}
          data-tip={currentUser().name}
          data-tip-side={p.side}
        >
          <span
            class="dock-avatar-circle inline-grid size-[26px] place-items-center overflow-hidden rounded-full bg-accent-strong text-river-deep transition-[background-color,color] duration-[var(--duration-fast)] ease-standard group-data-[active=true]:bg-river-deep group-data-[active=true]:text-ink-inverse [&_svg]:size-3.5 max-[640px]:size-6"
            aria-hidden="true"
          >
            {!avatarFailed() && rawAvatarSrc() ? (
              <img
                class="dock-avatar-image block size-full object-cover"
                src={rawAvatarSrc()}
                alt=""
                referrerpolicy="no-referrer"
                onError={() => setAvatarFailed(true)}
              />
            ) : (
              <Icon name="user" weight={profileActive() ? "duotone" : "regular"} />
            )}
          </span>
        </PopoverTrigger>
        <PopoverContent
          class="floating-menu dock-account-menu grid max-h-[calc(100dvh-72px)] w-[min(17.5rem,calc(100vw-24px))] gap-2 overflow-y-auto"
          id="profile-popover"
          side={p.side}
          align="end"
          sideOffset={10}
          aria-label={t("common.account")}
        >
          <div class="settings-identity grid min-w-0 gap-0.5 px-1.5 py-0.5">
            <strong class="truncate text-sm font-medium text-ink" title={currentUser().name}>
              {currentUser().name}
            </strong>
            <span class="truncate text-xs leading-tight text-ink-muted" title={currentUser().email}>
              {currentUser().email}
            </span>
          </div>
          <div class="dock-account-links grid gap-0.5 border-t border-line-subtle pt-1.5">
            <button
              type="button"
              class={ACCOUNT_ITEM_CLASS}
              onClick={() => {
                s.windowState.closeMenus();
                s.nav.openSettings();
              }}
            >
              <Icon name="settings" />
              <span class="dock-account-label flex-1">{t("common.settings")}</span>
              <kbd class={KBD_CLASS}>{formatShortcut("mod+,")}</kbd>
            </button>
            {p.onOpenShortcuts && (
              <button
                type="button"
                class={ACCOUNT_ITEM_CLASS}
                onClick={() => {
                  s.windowState.closeMenus();
                  p.onOpenShortcuts?.();
                }}
              >
                <Icon name="info" />
                <span class="dock-account-label flex-1">{t("desktop.keyboardShortcuts")}</span>
                <kbd class={KBD_CLASS}>?</kbd>
              </button>
            )}
            <Show when={canInstallApp()}>
              <button
                type="button"
                class={ACCOUNT_ITEM_CLASS}
                onClick={() => {
                  s.windowState.closeMenus();
                  void promptInstallApp();
                }}
              >
                <Icon name="download" />
                <span class="dock-account-label flex-1">{t("desktop.installApp")}</span>
              </button>
            </Show>
          </div>
          <div class="dock-mcp-section grid min-w-0 gap-1 border-t border-line-subtle pt-1.5">
            <span class={SECTION_LABEL_CLASS}>{t("workspace.localAgentMcpUrlLabel")}</span>
            <div class="flex min-w-0 items-center gap-1.5 rounded-md border border-line-subtle bg-subpane px-2 py-1">
              <code class="min-w-0 flex-1 truncate font-mono text-2xs text-ink" title={mcpURL()}>
                {mcpURL()}
              </code>
              <button
                type="button"
                class="min-h-0 flex-none cursor-pointer rounded-pill border border-line-default bg-chrome px-2 py-0.5 text-2xs font-medium text-ink transition-colors hover:bg-chrome-hover"
                onClick={() => void mcpClipboard.copy(mcpURL())}
              >
                {mcpClipboard.state() === "success" ? t("common.copied") : t("common.copyUrl")}
              </button>
            </div>
          </div>
          <div class="dock-appearance-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 pt-1.5 pb-0">
            <div class="flex items-center justify-between gap-2">
              <span class={SECTION_LABEL_CLASS}>{t("common.appearance")}</span>
              {s.board.selectedProject() &&
                (s.windowState.savingBackground() || !s.permissions.canManageProject()) && (
                  <small
                    class="dock-wallpaper-lock text-2xs text-ink-muted"
                    role={s.windowState.savingBackground() ? "status" : undefined}
                  >
                    {t(s.windowState.savingBackground() ? "common.saving" : "desktop.managersOnly")}
                  </small>
                )}
            </div>
            <ToggleGroup
              class="dock-appearance-segmented grid grid-cols-3 gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-0.5"
              aria-label={t("common.appearance")}
              deselectable={false}
              value={[themePreference()]}
              onValueChange={([next]) =>
                next && next !== themePreference() && setThemePreference(next as ThemePreference)
              }
            >
              <For each={DESKTOP_THEME_OPTIONS}>
                {(o) => (
                  <Toggle
                    value={o.id}
                    aria-label={t(o.label)}
                    data-tip={t(o.label)}
                    data-tip-speed="quick"
                    class="dock-appearance-option inline-flex h-6 min-h-6 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-2 text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-aria-pressed:bg-row-hover hover:not-aria-pressed:text-ink aria-pressed:bg-segment-active aria-pressed:text-ink aria-pressed:shadow-segment-active [&_svg]:size-3.5"
                  >
                    <Icon name={o.icon} />
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
            {s.board.selectedProject() && (
              <fieldset
                class="dock-wallpaper-section m-0 grid min-w-0 gap-1 border-0 p-0"
                aria-label={t("desktop.projectBackground")}
                aria-busy={s.windowState.savingBackground() ? "true" : "false"}
              >
                <div class="dock-wallpaper-grid grid grid-cols-3 gap-1.5">
                  <For each={desktopBackgrounds}>
                    {(bg) => {
                      const selected = () => s.windowState.desktopBackgroundKey() === bg.key;
                      return (
                        <button
                          type="button"
                          class="dock-wallpaper-swatch relative block aspect-[16/10] min-h-0 w-full cursor-pointer overflow-hidden rounded-xs border-[1.5px] border-line-subtle bg-code p-0 shadow-none transition-[transform,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:-translate-y-px hover:not-disabled:border-line-strong data-[selected=true]:border-river-deep data-[selected=true]:shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-river-deep)_24%,transparent)]"
                          aria-label={t("desktop.wallpaperByArtist", {
                            title: bg.title,
                            artist: bg.artist,
                          })}
                          aria-pressed={selected() ? "true" : "false"}
                          data-selected={selected() ? "true" : "false"}
                          data-tip={t("desktop.wallpaperTitleWithDate", bg)}
                          disabled={!s.permissions.canManageProject()}
                          onClick={() => void s.windowState.chooseDesktopBackground(bg.key)}
                        >
                          <img
                            src={`/art/${bg.key}-thumb.webp`}
                            alt=""
                            loading="lazy"
                            class="pointer-events-none block size-full object-cover"
                          />
                          {selected() && (
                            <span
                              class="dock-wallpaper-check absolute right-1 bottom-1 grid size-4 place-items-center rounded-full bg-river-deep text-3xs font-semibold leading-none text-ink-inverse"
                              aria-hidden="true"
                            >
                              ✓
                            </span>
                          )}
                        </button>
                      );
                    }}
                  </For>
                </div>
                {activeBg() && (
                  <p class="dock-wallpaper-caption m-0 truncate text-2xs text-ink-muted">
                    <strong class="font-medium text-ink">{activeBg()?.title}</strong> ·{" "}
                    {activeBg()?.artist}
                  </p>
                )}
              </fieldset>
            )}
          </div>
          <button
            type="button"
            class="dock-signout-button min-h-[var(--control-height)] w-full rounded-popover-item border border-line-danger bg-danger-surface px-3 py-1 text-sm font-medium text-danger shadow-none transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-danger)_14%,transparent)]"
            disabled={signingOut()}
            onClick={async () => {
              if (signingOut()) return;
              setSigningOut(true);
              try {
                await signOutSession();
              } catch (cause) {
                s.setError(
                  cause instanceof Error
                    ? plainErrorMessage(cause.message)
                    : t("desktop.signOutFailed"),
                );
                setSigningOut(false);
              }
            }}
          >
            {t(signingOut() ? "desktop.signingOut" : "common.signOut")}
          </button>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function DockOpenTicketsPopover(p: { side: "bottom" | "right"; compact: boolean }) {
  const s = useDesktopShell();
  const [open, setOpen] = createSignal(false);
  const openPills = createMemo<OpenTicketPill[]>(() => {
    const pid = s.selectedProjectID();
    return selectOpenTicketPills({
      drafts: s.panes.drafts(),
      recentTickets: pid ? s.recentTickets().filter((r) => r.projectID === pid) : [],
      desktopSpace: s.windowState.desktopSpace(),
      activeDraftID: s.windowState.activeDraftID(),
      selectedTicketID: s.selectedTicketID(),
    });
  });
  const anyActive = () =>
    s.windowState.desktopSpace() === "ticket" || s.windowState.desktopSpace() === "ticket-draft";
  const openPill = (ticketID: string, split = false) => {
    setOpen(false);
    const draft = s.panes.drafts().find((d) => d.id === ticketID);
    if (draft) return void s.nav.openDraft(draft.id, draft.label);
    if (split && !s.windowState.narrowViewport()) {
      const slot = s.windowState.desktopSpace();
      const keepBeside: BesidePane | undefined =
        slot === "board" || slot === "ide" || slot === "preview" ? slot : undefined;
      const pid = s.selectedProjectID();
      if (pid && keepBeside) {
        s.windowState.showStage();
        return void s.nav.navigate({
          to: "/projects/$projectId/tickets/$ticketId",
          params: { projectId: pid, ticketId: ticketID },
          search: { beside: keepBeside },
        });
      }
    }
    s.nav.selectTicket(ticketID);
  };
  const closePill = (ticketID: string) => {
    if (s.panes.drafts().some((d) => d.id === ticketID)) return s.nav.closeDraft(ticketID);
    const pid = s.selectedProjectID();
    if (pid) s.removeRecentTicket(pid, ticketID);
    if (s.selectedTicketID() === ticketID && s.windowState.desktopSpace() === "ticket")
      s.nav.openBoard();
  };

  return (
    <Show when={openPills().length > 0}>
      <Popover open={open()} onOpenChange={setOpen}>
        <PopoverTrigger
          class={DOCK_ITEM_CLASS(p.compact)}
          aria-label={t("desktop.railOpenTicketsAria")}
          data-active={anyActive() ? "true" : "false"}
          data-tip={t("desktop.railOpenTicketsTip", { count: openPills().length })}
          data-tip-side={p.side}
        >
          <Icon name="ticket" weight={anyActive() ? "duotone" : "regular"} />
          <span
            class={[
              "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full",
              openPills().some((i) => i.kind === "draft") ? "bg-warning" : "bg-river-deep",
            ]}
            aria-hidden="true"
          />
        </PopoverTrigger>
        <PopoverContent
          class="floating-menu glass-menu grid w-[min(20rem,calc(100vw-24px))] gap-1.5 shadow-float"
          side={p.side}
          align="center"
          sideOffset={10}
          aria-label={t("desktop.railOpenTicketsAria")}
          onKeyDown={(e) =>
            navigatePopoverList(e.currentTarget as HTMLElement, "button[data-popover-option]", e)
          }
        >
          <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-2 pb-1.5">
            <span class="font-mono text-2xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint">
              {t("desktop.railOpenTicketsTitle")}
            </span>
            <Button
              variant="ghost"
              size="xs"
              class="h-6 min-h-6 px-1.5 text-xs text-river-deep"
              onClick={() => {
                setOpen(false);
                s.commands.project.openTicketDraft();
              }}
            >
              <Icon name="plus" />
              <span>{t("common.newTicket")}</span>
            </Button>
          </div>
          <div class="grid max-h-[min(50vh,340px)] gap-0.5 overflow-y-auto">
            <For each={openPills()} keyed={(i) => i.id}>
              {(pill) => {
                const isDraft = () => pill().kind === "draft";
                return (
                  <div
                    class="group/trow flex items-center gap-1 rounded-menu-item px-1 transition-colors hover:bg-row-hover data-[active=true]:bg-accent"
                    data-active={pill().active ? "true" : "false"}
                  >
                    <button
                      type="button"
                      data-popover-option
                      draggable={!isDraft() && !s.windowState.narrowViewport() ? "true" : "false"}
                      class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-1.5 py-1.5 text-left text-sm text-ink"
                      onDragStart={(e) => {
                        if (isDraft() || s.windowState.narrowViewport()) return;
                        setOpen(false);
                        const payload: DockSplitPayload = {
                          kind: "ticket",
                          ticketID: pill().ticketID,
                        };
                        s.setDockSplitDrag(payload);
                        writeDockSplitPayload(e, payload);
                      }}
                      onClick={(e) => openPill(pill().ticketID, e.altKey)}
                    >
                      {isDraft() ? (
                        <span class="inline-flex flex-none items-center gap-1 font-mono text-xs font-semibold text-warning">
                          <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
                          {t("common.draft")}
                        </span>
                      ) : (
                        <span class="flex-none font-mono text-xs font-semibold text-river-deep">
                          {pill().ref}
                        </span>
                      )}
                      <span class="min-w-0 flex-1 truncate">{pill().title}</span>
                    </button>
                    <Button
                      variant="icon"
                      size="xs"
                      class="size-6 min-h-0 min-w-0 rounded-full text-ink-faint opacity-0 transition-opacity group-hover/trow:opacity-100 focus-visible:opacity-100 hover:text-ink [&_svg]:size-3"
                      aria-label={t("desktop.closeTicketPill", {
                        ref: isDraft() ? pill().title : pill().ref,
                      })}
                      onClick={(e) => {
                        e.stopPropagation();
                        closePill(pill().ticketID);
                      }}
                    >
                      <Icon name="close" />
                    </Button>
                  </div>
                );
              }}
            </For>
          </div>
        </PopoverContent>
      </Popover>
    </Show>
  );
}

export function TopDock(p: {
  variant?: "rail" | "sidebar-bar" | undefined;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const s = useDesktopShell();
  const rootSearch = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const effectiveBeside = () =>
    resolveEffectiveBeside({
      raw: rootSearch().beside,
      narrow: s.windowState.narrowViewport(),
      chatExpanded: s.windowState.chatExpanded(),
      space: s.windowState.desktopSpace(),
      canDevelop: s.permissions.canDevelopProject(),
    });
  const toggleBeside = (pane: BesidePane | undefined) => {
    const next = pane === undefined || effectiveBeside() === pane ? undefined : pane;
    if (next) s.windowState.showStage();
    void navigate({
      to: ".",
      search: (prev) => ({
        ...prev,
        beside: next,
        ...(next ? {} : { besideSide: undefined }),
      }),
    });
  };
  const openDockSplit = (payload: DockSplitPayload): boolean => {
    if (s.windowState.narrowViewport()) return false;
    if (payload.kind === "beside") {
      toggleBeside(payload.pane);
      return true;
    }
    if (payload.kind !== "space") return false;
    const cur = s.windowState.desktopSpace();
    const keep: BesidePane | undefined =
      cur === "board" || cur === "ide" || cur === "preview" ? cur : undefined;
    const pid = s.selectedProjectID();
    if (!pid || !keep) return false;
    s.windowState.showStage();
    void navigate({
      to: payload.space === "system" ? "/projects/$projectId/system" : "/projects/$projectId/wiki",
      params: { projectId: pid },
      search: { beside: keep },
    });
    return true;
  };
  const h = () => p.variant === "sidebar-bar";
  const side = () => (h() || s.windowState.narrowViewport() ? "bottom" : "right");
  const showRailAssistant = () =>
    !h() &&
    !s.windowState.agentOpen() &&
    ["ide", "settings", "trash"].includes(s.windowState.desktopSpace());
  const needs = () => s.inbox.allNeedsYou().length;
  const endGroupClass = (pos: "left" | "right") =>
    `top-dock-${pos} relative flex items-center ${h() ? "flex-row gap-1" : "flex-col max-[640px]:flex-row"}`;

  return (
    <header
      class={
        h()
          ? "top-dock-bar top-dock-sidebar-bar relative z-[var(--layer-topbar)] flex h-[44px] min-h-[44px] w-full flex-none flex-row items-center justify-between gap-1.5 border-b border-line-subtle/65 px-2.5"
          : "top-dock-bar relative z-[var(--layer-topbar)] flex h-full w-[48px] min-w-[48px] flex-none flex-col items-center justify-between py-1 max-[640px]:h-10 max-[640px]:w-full max-[640px]:min-w-0 max-[640px]:flex-row max-[640px]:px-1 max-[640px]:py-0"
      }
      data-dock-variant={h() ? "sidebar-bar" : "rail"}
      data-orientation={h() ? "horizontal" : "vertical"}
    >
      <div
        class={
          h()
            ? "top-dock-sidebar-inner flex w-full min-w-0 flex-row items-center justify-between gap-1.5"
            : "contents"
        }
      >
        <div class={endGroupClass("left")}>
          <DockProjectMenu side={side()} horizontal={h()} />
        </div>
        <nav
          class={`top-dock-center flex min-h-0 min-w-0 items-center justify-center ${h() ? "" : "max-h-full"}`}
          aria-label={t("desktop.workspaceDockAria")}
        >
          <div
            class={
              h()
                ? "top-dock-nav-track flex flex-row items-center gap-0.5 overflow-x-auto rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                : "top-dock-pill glass-chrome relative flex max-h-full w-[44px] flex-col items-center gap-0.5 overflow-y-auto rounded-pill p-1 [scrollbar-width:none] max-[640px]:h-9 max-[640px]:w-auto max-[640px]:flex-row max-[640px]:overflow-x-auto max-[640px]:overflow-y-hidden [&::-webkit-scrollbar]:hidden"
            }
          >
            <For
              each={DESKTOP_SPACES.filter((app) => app.isVisible?.(s) !== false)}
              keyed={(app) => app.id}
            >
              {(app) => {
                const [active, disabled] = [() => app().isActive(s), () => !app().isAvailable(s)];
                const splitPayloadFor = (): DockSplitPayload | undefined => {
                  const id = app().id;
                  if (id === "home") return { kind: "beside", pane: "board" };
                  if (id === "ide" || id === "preview") return { kind: "beside", pane: id };
                  if (id === "system" || id === "wiki") return { kind: "space", space: id };
                  return undefined;
                };
                const isBesideActive = () => {
                  const p = splitPayloadFor();
                  return Boolean(p?.kind === "beside" && effectiveBeside() === p.pane);
                };
                const draggableSplit = () =>
                  Boolean(splitPayloadFor() && !disabled() && !s.windowState.narrowViewport());
                return (
                  <Button
                    class={DOCK_ITEM_CLASS(h())}
                    aria-label={t(app().label)}
                    aria-current={active() ? "page" : undefined}
                    data-active={active() || isBesideActive() ? "true" : "false"}
                    disabled={disabled()}
                    draggable={draggableSplit() ? "true" : "false"}
                    data-tip={t(app().tooltip)}
                    data-tip-kbd={app().kbd}
                    data-tip-side={h() ? "bottom" : undefined}
                    onDragStart={(e: DragEvent) => {
                      const payload = splitPayloadFor();
                      if (!payload || !draggableSplit()) return;
                      s.setDockSplitDrag(payload);
                      writeDockSplitPayload(e, payload);
                    }}
                    onClick={(e: MouseEvent) => {
                      const payload = splitPayloadFor();
                      if (e.altKey && payload && openDockSplit(payload)) return;
                      app().open(s);
                    }}
                  >
                    <Icon
                      name={app().icon}
                      weight={active() || isBesideActive() ? "duotone" : "regular"}
                    />
                  </Button>
                );
              }}
            </For>
            <DockOpenTicketsPopover side={side()} compact={h()} />
            {showRailAssistant() && (
              <>
                <span
                  class="my-0.5 h-px w-5 flex-none bg-line-subtle/75 max-[640px]:mx-0.5 max-[640px]:my-0 max-[640px]:h-4 max-[640px]:w-px"
                  aria-hidden="true"
                />
                <Button
                  class={`dock-rail-assistant ${DOCK_FLAT_BTN} relative z-10 inline-grid size-8 min-h-0 flex-none place-items-center rounded-pill p-0 ${
                    needs() > 0 ? "text-warning" : "text-ink-muted hover:not-disabled:text-ink"
                  } [&_svg]:size-[15px]`}
                  aria-label={t("desktop.companionSwitcherAria")}
                  data-tip={
                    needs() > 0
                      ? t("desktop.islandWaitingCount", { count: needs() })
                      : t("desktop.companionSwitcherTip")
                  }
                  data-tip-kbd={formatShortcut("mod+j")}
                  onClick={() => void s.commands.space.openOrchestrator(true)}
                >
                  <Icon name="agent" weight={needs() > 0 ? "duotone" : "regular"} />
                  {needs() > 0 && (
                    <span
                      class="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-warning"
                      aria-hidden="true"
                    />
                  )}
                </Button>
              </>
            )}
          </div>
        </nav>
        <div class={endGroupClass("right")}>
          <DockProfileMenu side={side()} horizontal={h()} onOpenShortcuts={p.onOpenShortcuts} />
        </div>
      </div>
    </header>
  );
}
