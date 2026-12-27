import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { createClipboardFeedback, signOutSession } from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, IconBox } from "../ui/icon";
import { notificationSoundEnabled, setNotificationSoundEnabled } from "../ui/notification-sound";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import {
  DESKTOP_SPACES,
  DESKTOP_THEME_OPTIONS,
  type KabiroDesktopProps,
  type SplitPaneSlot,
  selectOpenTicketPills,
  useDesktopShell,
} from "./desktop-space-state";
import { desktopBackgrounds } from "./kabiro-window-state";

export type DockDragPayload =
  | { kind: "orchestrator" | "system" | "wiki" | "ide" | "preview" }
  | { kind: "ticket"; ticketID: string }
  | { kind: "draft"; tabID: string }
  | { kind: "pane"; slot: SplitPaneSlot };
export type OpenTicketPill = {
  id: string;
  kind?: "ticket" | "draft";
  ticketID: string;
  ref: string;
  title: string;
  active: boolean;
};

const DOCK_DRAG_MIME = "application/x-kabiro-dock-item";
export const hasDockDragType = (e: DragEvent) =>
  Boolean(
    e.dataTransfer?.types &&
      [...e.dataTransfer.types].some((v) => v.toLowerCase() === DOCK_DRAG_MIME),
  );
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

const ACCOUNT_ITEM_CLASS =
  "dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted";
const DOCK_FLAT_BTN =
  "relative border border-transparent bg-transparent shadow-none transition-[background-color,color,scale] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] active:not-disabled:scale-[var(--glass-press-scale)]";
const DOCK_ITEM_CLASS = `dock-app-item ${DOCK_FLAT_BTN} relative z-10 inline-grid size-8 min-h-0 flex-none place-items-center rounded-pill p-0 text-ink-muted hover:not-disabled:not-data-[active=true]:text-ink focus-visible:outline-offset-0 disabled:opacity-38 data-[active=true]:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] data-[active=true]:text-ink [&_svg]:size-[15px] [&_svg]:flex-none`;
const SECTION_LABEL_CLASS = "p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase";
const KBD_CLASS =
  "dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted";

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

function DockProjectMenu(p: { side: "bottom" | "right" }) {
  const s = useDesktopShell();
  const pop = bindMenuPopover("project-menu");
  const otherWaiting = () =>
    s.selectedProjectID()
      ? s.inbox.allNeedsYou().filter((i) => i.projectId !== s.selectedProjectID()).length
      : 0;
  const projects = () => s.planning.projects() ?? [];
  return (
    <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
      <Popover open={pop.open()} onOpenChange={pop.onOpenChange}>
        <PopoverTrigger
          class={`dock-project-trigger ${DOCK_FLAT_BTN} group inline-grid size-8 min-h-0 min-w-0 flex-none place-items-center rounded-full bg-accent/80 p-0 text-xs font-semibold text-river-deep hover:not-disabled:bg-accent-strong data-[active=true]:bg-accent-strong`}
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
          <span class="dock-project-name font-mono text-[11px] font-bold tracking-tight text-river-deep">
            {userInitials(s.board.selectedProject()?.name ?? "K")}
          </span>
          {otherWaiting() > 0 && (
            <span
              class="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-warning ring-2 ring-window"
              aria-hidden="true"
            />
          )}
        </PopoverTrigger>
        <PopoverContent
          class="floating-menu dock-project-menu grid max-h-[calc(100dvh-72px)] w-[min(22rem,calc(100vw-24px))] gap-2"
          id="project-popover"
          side={p.side}
          align="start"
          sideOffset={10}
          aria-label={t("common.projects")}
          onKeyDown={(e) =>
            navigatePopoverList(
              e.currentTarget as HTMLElement,
              "button[data-popover-option]:not(:disabled)",
              e,
            )
          }
        >
          <div class="menu-heading flex items-center justify-between gap-4 border-b border-line-subtle px-1 pt-0.5 pb-2.5">
            <strong class="font-medium">{t("common.projects")}</strong>
            {Boolean(s.bootstrap.session.systemManager && s.projectSetup) && (
              <Button
                variant="quiet"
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
          <div class="project-list grid gap-1">
            {!projects().length && (
              <p class="project-list-empty m-0 p-2 text-sm text-ink-muted" role="status">
                {t("desktop.noProjectsYet")}
              </p>
            )}
            <For each={projects()} keyed={(item) => item.id}>
              {(project) => (
                <button
                  type="button"
                  class={
                    s.selectedProjectID() === project().id
                      ? "project-row selected project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] px-2 py-1.5 text-left text-river-deep hover:bg-accent-strong"
                      : "project-row project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-transparent px-2 py-1.5 text-left hover:bg-accent"
                  }
                  data-popover-option
                  aria-current={s.selectedProjectID() === project().id ? "true" : undefined}
                  onClick={() => {
                    s.windowState.closeMenus();
                    s.setStore((st) => {
                      st.crossProjectReturn = undefined;
                    });
                    s.nav.selectProject(project().id);
                  }}
                >
                  <span class="grid min-w-0 gap-0.5">
                    <strong class="text-sm font-medium text-ink">{project().name}</strong>
                    <small class="truncate text-xs font-normal text-ink-faint normal-case">
                      {project().slug}
                    </small>
                  </span>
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
        </PopoverContent>
      </Popover>
    </div>
  );
}

function DockProfileMenu(p: {
  side: "bottom" | "right";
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
  const settingsAlertCount = createMemo(
    () =>
      (s.inbox.client.view()?.items ?? []).filter(
        (i) => i.target === "inputs" && (i.needsAction || (i.unread && !i.archived)),
      ).length,
  );
  const mcpURL = () => `${window.location.origin}/api/mcp`;
  const mcpClipboard = createClipboardFeedback(pop.open);
  const activeBg = () =>
    desktopBackgrounds.find((i) => i.key === s.windowState.desktopBackgroundKey()) ??
    desktopBackgrounds[0];

  return (
    <div class="dock-profile-control relative inline-flex items-center">
      <Popover open={pop.open()} onOpenChange={pop.onOpenChange}>
        <PopoverTrigger
          class={`dock-avatar-trigger ${DOCK_FLAT_BTN} inline-flex size-8 min-h-0 min-w-0 flex-none items-center justify-center rounded-full p-0 text-sm font-medium text-ink data-[active=true]:bg-accent`}
          aria-label={
            settingsAlertCount() > 0
              ? t("desktop.accountMenuForWithAlerts", {
                  name: currentUser().name,
                  count: settingsAlertCount(),
                })
              : t("desktop.accountMenuFor", { name: currentUser().name })
          }
          data-active={pop.open() || s.windowState.desktopSpace() === "settings" ? "true" : "false"}
          data-tip={currentUser().name}
          data-tip-side={p.side}
        >
          <span
            class="dock-avatar-circle inline-grid size-[26px] place-items-center overflow-hidden rounded-full bg-accent-strong font-mono text-[10px] font-semibold leading-none text-river-deep max-[640px]:size-6"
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
              userInitials(currentUser().name)
            )}
          </span>
          {settingsAlertCount() > 0 && (
            <span
              class="dock-alert-dot absolute top-0.5 right-0.5 size-[7px] rounded-full bg-warning shadow-[0_0_0_2px_var(--color-warning-soft)]"
              aria-hidden="true"
            />
          )}
        </PopoverTrigger>
        <PopoverContent
          class="floating-menu dock-account-menu grid max-h-[calc(100dvh-72px)] w-[min(17.5rem,calc(100vw-24px))] gap-2.5"
          id="profile-popover"
          side={p.side}
          align="end"
          sideOffset={10}
          aria-label={t("common.account")}
        >
          <div class="settings-identity grid gap-1 px-1.5 py-0.5">
            <small class="font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink-muted uppercase">
              {t("desktop.signedInAs")}
            </small>
            <strong class="font-medium [overflow-wrap:anywhere]">{currentUser().name}</strong>
            <span class="text-xs leading-[1.35] text-ink-muted [overflow-wrap:anywhere]">
              {currentUser().email}
            </span>
          </div>
          <div class="dock-account-links grid gap-0.5 border-t border-line-subtle pt-2">
            <button
              type="button"
              class={ACCOUNT_ITEM_CLASS}
              onClick={() => {
                s.windowState.closeMenus();
                s.nav.openSettings(
                  settingsAlertCount() > 0
                    ? { scope: "project", category: "monitoring" }
                    : undefined,
                );
              }}
            >
              <Icon name="settings" />
              <span class="dock-account-label flex-1">{t("common.settings")}</span>
              {settingsAlertCount() > 0 ? (
                <NotificationBadge count={settingsAlertCount()} tone="accent" />
              ) : (
                <kbd class={KBD_CLASS}>{formatShortcut("mod+,")}</kbd>
              )}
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
          </div>
          <div class="dock-mcp-section grid min-w-0 gap-1.5 border-t border-line-subtle pt-2">
            <span class={SECTION_LABEL_CLASS}>{t("workspace.localAgentMcpUrlLabel")}</span>
            <div class="flex min-w-0 items-center gap-1.5 rounded-md border border-line-subtle bg-subpane px-2 py-1">
              <code class="min-w-0 flex-1 truncate font-mono text-[11px] text-ink" title={mcpURL()}>
                {mcpURL()}
              </code>
              <button
                type="button"
                class="flex-none cursor-pointer rounded-pill border border-line-default bg-chrome px-2 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-chrome-hover"
                onClick={() => void mcpClipboard.copy(mcpURL())}
              >
                {mcpClipboard.state() === "success" ? t("common.copied") : t("common.copyUrl")}
              </button>
            </div>
          </div>
          <div class="dock-appearance-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 pt-2 pb-0">
            <span class={SECTION_LABEL_CLASS}>{t("common.appearance")}</span>
            <ToggleGroup
              class="dock-appearance-segmented grid grid-cols-3 gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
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
                    class="dock-appearance-option inline-flex h-7 min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-2 text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-150 ease-standard hover:not-aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-aria-pressed:text-ink aria-pressed:bg-segment-active aria-pressed:text-ink aria-pressed:shadow-segment-active [&_svg]:size-3.5"
                  >
                    <Icon name={o.icon} />
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
          </div>
          <div class="flex items-center justify-between gap-2 px-1">
            <span class="text-xs font-medium text-ink-muted">
              {t("desktop.notificationSoundLabel")}
            </span>
            <Button
              variant="quiet"
              size="xs"
              class="h-7 min-h-7 rounded-pill px-2.5 text-xs"
              aria-label={t(
                notificationSoundEnabled() ? "desktop.soundMuteAria" : "desktop.soundUnmuteAria",
              )}
              aria-pressed={notificationSoundEnabled() ? "true" : "false"}
              onClick={() => setNotificationSoundEnabled(!notificationSoundEnabled())}
            >
              <Icon name={notificationSoundEnabled() ? "sound-on" : "sound-off"} />
              <span>{t(notificationSoundEnabled() ? "common.on" : "common.off")}</span>
            </Button>
          </div>
          {s.board.selectedProject() && (
            <fieldset
              class="dock-wallpaper-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 py-2.5"
              aria-label={t("desktop.projectBackground")}
              aria-busy={s.windowState.savingBackground() ? "true" : "false"}
            >
              <div class="dock-wallpaper-header flex items-center justify-between gap-2">
                <legend class={SECTION_LABEL_CLASS}>{t("desktop.wallpaper")}</legend>
                {(s.windowState.savingBackground() || !s.permissions.canManageProject()) && (
                  <small
                    class="dock-wallpaper-lock text-[11px] text-ink-muted"
                    role={s.windowState.savingBackground() ? "status" : undefined}
                  >
                    {t(s.windowState.savingBackground() ? "common.saving" : "desktop.managersOnly")}
                  </small>
                )}
              </div>
              <div class="dock-wallpaper-grid grid grid-cols-3 gap-1.5">
                <For each={desktopBackgrounds}>
                  {(bg) => {
                    const selected = () => s.windowState.desktopBackgroundKey() === bg.key;
                    return (
                      <button
                        type="button"
                        class="dock-wallpaper-swatch relative block aspect-[16/10] min-h-0 w-full cursor-pointer overflow-hidden rounded-xs border-[1.5px] border-line-subtle bg-code p-0 shadow-none transition-[transform,border-color,box-shadow] duration-150 ease-standard hover:not-disabled:-translate-y-px hover:not-disabled:border-line-strong data-[selected=true]:border-river-deep data-[selected=true]:shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-river-deep)_24%,transparent)]"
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
                            class="dock-wallpaper-check absolute right-1 bottom-1 grid size-4 place-items-center rounded-full bg-river-deep text-[10px] font-semibold leading-none text-ink-inverse"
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
                <p class="dock-wallpaper-caption m-0 truncate text-[11px] text-ink-muted">
                  <strong class="font-medium text-ink">{activeBg()?.title}</strong> ·{" "}
                  {activeBg()?.artist}
                </p>
              )}
            </fieldset>
          )}
          <button
            type="button"
            class="dock-signout-button min-h-[34px] w-full rounded-popover-item border border-line-danger bg-danger-surface px-3 py-1.5 text-sm font-medium text-danger shadow-none transition-[background-color,border-color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-danger)_14%,transparent)]"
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

function DockOpenTicketsPopover(p: { side: "bottom" | "right" }) {
  const s = useDesktopShell();
  const [open, setOpen] = createSignal(false);
  const openPills = createMemo<OpenTicketPill[]>(() => {
    const [pid, active] = [s.selectedProjectID(), s.windowState.activeEphemeral()];
    return selectOpenTicketPills({
      drafts: s.panes.drafts(),
      recentTickets: pid ? s.recentTickets().filter((r) => r.projectID === pid) : [],
      desktopSpace: s.windowState.desktopSpace(),
      activeDraftID: active?.view === "ticket-draft" ? active.id : undefined,
      selectedTicketID: s.selectedTicketID(),
    });
  });
  const anyActive = () =>
    s.windowState.desktopSpace() === "ticket" || s.windowState.desktopSpace() === "ticket-draft";
  const openPill = (ticketID: string, beside = false) => {
    setOpen(false);
    const draft = s.panes.drafts().find((d) => d.id === ticketID);
    if (draft)
      s.windowState.openDocumentPane(
        () => s.nav.openEphemeral({ view: "ticket-draft", id: draft.id, label: draft.label }),
        { beside },
      );
    else if (beside)
      s.windowState.openDocumentPane(() => s.nav.selectTicket(ticketID), { beside: true });
    else s.nav.selectTicket(ticketID);
  };
  const closePill = (ticketID: string) => {
    if (s.panes.drafts().some((d) => d.id === ticketID)) return s.nav.closeEphemeral(ticketID);
    const pid = s.selectedProjectID();
    if (pid) s.removeRecentTicket(pid, ticketID);
    if (s.selectedTicketID() === ticketID && s.windowState.desktopSpace() === "ticket")
      s.nav.openBoard();
  };

  return (
    <Show when={openPills().length > 0}>
      <Popover open={open()} onOpenChange={setOpen}>
        <PopoverTrigger
          class={DOCK_ITEM_CLASS}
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
            <span class="font-mono text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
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
                      class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-1.5 py-1.5 text-left text-sm text-ink"
                      draggable="true"
                      onDragStart={(e) => {
                        writeDockDragPayload(
                          e,
                          isDraft()
                            ? { kind: "draft", tabID: pill().id }
                            : { kind: "ticket", ticketID: pill().ticketID },
                        );
                        setOpen(false);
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
            ? "top-dock-pill flex w-full min-w-0 flex-row items-center justify-between gap-1"
            : "contents"
        }
      >
        <div class={endGroupClass("left")}>
          <DockProjectMenu side={side()} />
        </div>
        <nav
          class={`top-dock-center flex min-h-0 min-w-0 items-center justify-center ${h() ? "" : "max-h-full"}`}
          aria-label={t("desktop.workspaceDockAria")}
        >
          <div
            class={
              h()
                ? "flex flex-row items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                : "top-dock-pill relative flex max-h-full w-[44px] flex-col items-center gap-0.5 overflow-y-auto rounded-pill border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] p-1 shadow-float [backdrop-filter:var(--backdrop-popover)] [scrollbar-width:none] max-[640px]:h-9 max-[640px]:w-auto max-[640px]:flex-row max-[640px]:overflow-x-auto max-[640px]:overflow-y-hidden [&::-webkit-scrollbar]:hidden"
            }
          >
            <For
              each={DESKTOP_SPACES.filter(
                (app) => app.showInDock !== false && app.isVisible?.(s) !== false,
              )}
              keyed={(app) => app.id}
            >
              {(app) => {
                const [active, disabled] = [() => app().isActive(s), () => !app().isAvailable(s)];
                return (
                  <Button
                    class={DOCK_ITEM_CLASS}
                    aria-label={t(app().label)}
                    aria-current={active() ? "page" : undefined}
                    data-active={active() ? "true" : "false"}
                    disabled={disabled()}
                    data-tip={t(app().tooltip)}
                    data-tip-kbd={app().kbd}
                    data-tip-side={h() ? "bottom" : undefined}
                    draggable={app().drag && !disabled() ? "true" : "false"}
                    onDragStart={(e) => {
                      const d = app().drag;
                      if (d) writeDockDragPayload(e, d);
                    }}
                    onClick={(e) => app().open(s, e.altKey)}
                  >
                    <Icon name={app().icon} weight={active() ? "duotone" : "regular"} />
                  </Button>
                );
              }}
            </For>
            <DockOpenTicketsPopover side={side()} />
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
          <DockProfileMenu side={side()} onOpenShortcuts={p.onOpenShortcuts} />
        </div>
      </div>
    </header>
  );
}
