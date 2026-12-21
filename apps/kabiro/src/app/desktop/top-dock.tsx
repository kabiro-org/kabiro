import type { JSX } from "@solidjs/web";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { formatPlural, t } from "../i18n/client";
import { Button } from "../ui/button";
import { createClipboardFeedback, signOutSession } from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, IconBox } from "../ui/icon";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import {
  DESKTOP_SPACES,
  DESKTOP_THEME_OPTIONS,
  isRunningProjectChange,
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
export const hasDockDragType = (e: DragEvent): boolean =>
  Boolean(
    e.dataTransfer?.types &&
      Array.from(e.dataTransfer.types).some((v) => v.toLowerCase() === DOCK_DRAG_MIME),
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
const DOCK_GLASS_BTN =
  "glass-lift relative border border-glass-border bg-chrome [background-image:var(--glass-sheen)] shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover";

const userInitials = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return !parts.length
    ? "?"
    : parts.length === 1
      ? (parts[0] ?? "?").slice(0, 2).toUpperCase()
      : `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
};
const userAvatarUrl = (user: KabiroDesktopProps["session"]["user"]) => {
  const c = user as { image?: unknown; avatarUrl?: unknown };
  const raw =
    typeof c.image === "string" ? c.image : typeof c.avatarUrl === "string" ? c.avatarUrl : "";
  return raw.trim() || undefined;
};

const DockControlledPopover = (props: {
  menu: "project-menu" | "profile-menu";
  children: JSX.Element;
}) => {
  const { windowState } = useDesktopShell();
  return (
    <Popover
      open={windowState.activeMenu() === props.menu}
      onOpenChange={(next) => {
        if (next && windowState.activeMenu() !== props.menu) windowState.toggleMenu(props.menu);
        else if (!next && windowState.activeMenu() === props.menu) windowState.closeMenus();
      }}
    >
      {props.children}
    </Popover>
  );
};

function DockProjectMenu() {
  const shell = useDesktopShell();
  const {
    bootstrap,
    setStore,
    board,
    planning,
    projectSetup,
    windowState,
    setError,
    nav,
    inbox,
    selectedProjectID,
  } = shell;
  const otherWaiting = () => {
    const pid = selectedProjectID();
    return pid ? inbox.allNeedsYou().filter((i) => i.projectId !== pid).length : 0;
  };
  const waitingFor = (id: string) => inbox.allNeedsYou().filter((i) => i.projectId === id).length;
  const projects = () => planning.projects() ?? [];

  return (
    <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
      <DockControlledPopover menu="project-menu">
        <PopoverTrigger
          class={`dock-project-trigger ${DOCK_GLASS_BTN} group inline-flex h-9 min-h-0 max-w-[min(210px,100%)] items-center gap-1.5 rounded-pill px-2.5 text-sm font-semibold text-ink data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] max-[1024px]:max-w-[164px] max-[820px]:max-w-[136px] max-[640px]:h-8 max-[640px]:max-w-[min(104px,28vw)] max-[640px]:gap-1 max-[640px]:px-2 max-[640px]:text-xs [&_svg]:size-3 [&_svg]:flex-none [&_svg]:text-ink-muted [&_svg]:transition-transform [&_svg]:duration-150 [&_svg]:ease-spring aria-expanded:[&_svg]:rotate-180`}
          aria-label={t("desktop.openProjectMenu", {
            project: board.selectedProject()?.name ?? t("common.desktopEmptyChooseProject"),
          })}
          data-active={windowState.activeMenu() === "project-menu" ? "true" : "false"}
          data-tip={
            otherWaiting() > 0
              ? `${t("desktop.switchProject")} · ${t("desktop.unreadAttentionCount", { count: otherWaiting() })}`
              : t("desktop.switchProject")
          }
        >
          <span class="dock-project-name min-w-0 truncate">
            {board.selectedProject()?.name ?? t("common.desktopEmptyChooseProject")}
          </span>
          <NotificationBadge count={otherWaiting()} />
          <Icon name="chevron" />
        </PopoverTrigger>
        <PopoverContent
          class="floating-menu dock-project-menu grid max-h-[calc(100dvh-72px)] w-[min(22rem,calc(100vw-24px))] gap-2"
          id="project-popover"
          align="end"
          sideOffset={8}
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
            <Show when={Boolean(bootstrap.session.systemManager && projectSetup)}>
              <Button
                class="quiet-button"
                onClick={() => {
                  windowState.closeMenus();
                  setError("");
                  projectSetup?.open();
                }}
              >
                {t("common.createProject")}
              </Button>
            </Show>
          </div>
          <div class="project-list grid gap-1">
            <Show when={!projects().length}>
              <p class="project-list-empty m-0 p-2 text-sm text-ink-muted" role="status">
                {t("desktop.noProjectsYet")}
              </p>
            </Show>
            <For each={projects()} keyed={(p) => p.id}>
              {(project) => (
                <button
                  type="button"
                  class={
                    shell.selectedProjectID() === project().id
                      ? "project-row selected project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] px-2 py-1.5 text-left text-river-deep hover:bg-accent-strong"
                      : "project-row project-choice flex w-full items-center justify-between gap-2 rounded-menu-item bg-transparent px-2 py-1.5 text-left hover:bg-accent"
                  }
                  data-popover-option
                  aria-current={shell.selectedProjectID() === project().id ? "true" : undefined}
                  onClick={() => {
                    windowState.closeMenus();
                    setStore((s) => {
                      s.crossProjectReturn = undefined;
                    });
                    nav.selectProject(project().id);
                  }}
                >
                  <span class="grid min-w-0 gap-0.5">
                    <strong class="text-sm font-medium text-ink">{project().name}</strong>
                    <small class="truncate text-xs font-normal text-ink-faint normal-case">
                      {project().slug}
                    </small>
                  </span>
                  <span class="inline-flex flex-none items-center gap-1.5">
                    <NotificationBadge count={waitingFor(project().id)} class="bg-warning/90" />
                    <Show when={shell.selectedProjectID() === project().id}>
                      <IconBox name="check" class="size-3.5 text-river-deep [&_svg]:size-[13px]" />
                    </Show>
                  </span>
                </button>
              )}
            </For>
          </div>
        </PopoverContent>
      </DockControlledPopover>
    </div>
  );
}

function DockWallpaperSection() {
  const { permissions, board, windowState } = useDesktopShell();
  const activeBg = () =>
    desktopBackgrounds.find((item) => item.key === windowState.desktopBackgroundKey()) ??
    desktopBackgrounds[0];
  const saving = () => windowState.savingBackground();

  return (
    <Show when={board.selectedProject()}>
      <fieldset
        class="dock-wallpaper-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 py-2.5"
        aria-label={t("desktop.projectBackground")}
        aria-busy={saving() ? "true" : "false"}
      >
        <div class="dock-wallpaper-header flex items-center justify-between gap-2">
          <legend class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
            {t("desktop.wallpaper")}
          </legend>
          <Show when={saving() || !permissions.canManageProject()}>
            <small
              class="dock-wallpaper-lock text-[11px] text-ink-muted"
              role={saving() ? "status" : undefined}
            >
              {t(saving() ? "common.saving" : "desktop.managersOnly")}
            </small>
          </Show>
        </div>
        <div class="dock-wallpaper-grid grid grid-cols-3 gap-1.5">
          <For each={desktopBackgrounds}>
            {(bg) => {
              const selected = () => windowState.desktopBackgroundKey() === bg.key;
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
                  data-tip={t("desktop.wallpaperTitleWithDate", {
                    title: bg.title,
                    artist: bg.artist,
                    date: bg.date,
                  })}
                  disabled={!permissions.canManageProject()}
                  onClick={() => void windowState.chooseDesktopBackground(bg.key)}
                >
                  <img
                    src={`/art/${bg.key}-thumb.webp`}
                    alt=""
                    loading="lazy"
                    class="pointer-events-none block size-full object-cover"
                  />
                  <Show when={selected()}>
                    <span
                      class="dock-wallpaper-check absolute right-1 bottom-1 grid size-4 place-items-center rounded-full bg-river-deep text-[10px] font-semibold leading-none text-ink-inverse"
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
        <Show when={activeBg()}>
          {(bg) => (
            <p class="dock-wallpaper-caption m-0 truncate text-[11px] text-ink-muted">
              <strong class="font-medium text-ink">{bg().title}</strong> · {bg().artist}
            </p>
          )}
        </Show>
      </fieldset>
    </Show>
  );
}

function DockProfileMenu(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const { bootstrap, userProfile, windowState, setError, nav, inbox } = useDesktopShell();
  const [signingOut, setSigningOut] = createSignal(false);
  const currentUser = () => userProfile() ?? bootstrap.session.user;
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  const [avatarFailed, setAvatarFailed] = createSignal(() => {
    rawAvatarSrc();
    return false;
  });
  const settingsAlertCount = createMemo(
    () =>
      (inbox.client.view()?.items ?? []).filter(
        (i) => i.target === "inputs" && (i.needsAction || (i.unread && !i.archived)),
      ).length,
  );
  const mcpURL = () => `${window.location.origin}/api/mcp`;
  const mcpClipboard = createClipboardFeedback(() => windowState.activeMenu() === "profile-menu");

  return (
    <div class="dock-profile-control relative inline-flex items-center">
      <DockControlledPopover menu="profile-menu">
        <PopoverTrigger
          class={`dock-avatar-trigger ${DOCK_GLASS_BTN} inline-flex size-9 min-h-0 min-w-0 flex-none items-center justify-center rounded-full p-0 text-sm font-medium text-ink data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)]`}
          aria-label={
            settingsAlertCount() > 0
              ? t("desktop.accountMenuForWithAlerts", {
                  name: currentUser().name,
                  count: settingsAlertCount(),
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
            <Show
              when={!avatarFailed() ? rawAvatarSrc() : undefined}
              fallback={userInitials(currentUser().name)}
            >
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
          <Show when={settingsAlertCount() > 0}>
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
                windowState.closeMenus();
                nav.openSettings(
                  settingsAlertCount() > 0
                    ? { scope: "project", category: "monitoring" }
                    : undefined,
                );
              }}
            >
              <Icon name="settings" />
              <span class="dock-account-label flex-1">{t("common.settings")}</span>
              <Show
                when={settingsAlertCount() > 0}
                fallback={
                  <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                    {formatShortcut("mod+,")}
                  </kbd>
                }
              >
                <NotificationBadge count={settingsAlertCount()} tone="accent" />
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
                  <Icon name="info" />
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
            <span class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
              {t("common.appearance")}
            </span>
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
                {(option) => (
                  <Toggle
                    value={option.id}
                    aria-label={t(option.label)}
                    data-tip={t(option.label)}
                    data-tip-speed="quick"
                    class="dock-appearance-option inline-flex h-7 min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-2 text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-150 ease-standard hover:not-aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-aria-pressed:text-ink aria-pressed:bg-segment-active aria-pressed:text-ink aria-pressed:shadow-segment-active [&_svg]:size-3.5"
                  >
                    <Icon name={option.icon} />
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
          </div>
          <DockWallpaperSection />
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
                setError(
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
      </DockControlledPopover>
    </div>
  );
}

function DockTicketPills() {
  const {
    panes,
    recentTickets,
    removeRecentTicket,
    selectedProjectID,
    selectedTicketID,
    windowState,
    nav,
  } = useDesktopShell();
  const openPills = createMemo<OpenTicketPill[]>(() => {
    const pid = selectedProjectID();
    const active = windowState.activeEphemeral();
    return selectOpenTicketPills({
      drafts: panes.drafts(),
      recentTickets: pid ? recentTickets().filter((r) => r.projectID === pid) : [],
      desktopSpace: windowState.desktopSpace(),
      activeDraftID: active?.view === "ticket-draft" ? active.id : undefined,
      selectedTicketID: selectedTicketID(),
    });
  });
  const openPill = (ticketID: string, beside = false) => {
    const draft = panes.drafts().find((d) => d.id === ticketID);
    if (draft)
      windowState.openDocumentPane(
        () => nav.openEphemeral({ view: "ticket-draft", id: draft.id, label: draft.label }),
        { beside },
      );
    else if (beside)
      windowState.openDocumentPane(() => nav.selectTicket(ticketID), { beside: true });
    else nav.selectTicket(ticketID);
  };
  const closePill = (ticketID: string) => {
    if (panes.drafts().some((d) => d.id === ticketID)) return nav.closeEphemeral(ticketID);
    const pid = selectedProjectID();
    if (pid) removeRecentTicket(pid, ticketID);
    if (selectedTicketID() === ticketID && windowState.workspaceView() === "ticket")
      nav.openBoard();
  };
  const pillLabel = (pill: OpenTicketPill) => {
    if (pill.kind !== "draft") return pill.ref || ticketReference(pill.ticketID);
    const trimmed = pill.title.trim();
    return trimmed && trimmed !== t("common.newTicket") ? trimmed : pill.ref;
  };
  return (
    <Show when={openPills().length > 0}>
      <span
        class="dock-divider relative z-10 mx-1 h-5 w-px flex-none bg-line-default"
        aria-hidden="true"
      />
      <div class="dock-ticket-pills relative z-10 inline-flex flex-none items-center gap-1">
        <For each={openPills()} keyed={(p) => p.id}>
          {(pill) => {
            const isDraft = () => pill().kind === "draft";
            return (
              <div
                class="dock-ticket-pill glass-lift group/pill inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] pr-1 pl-2 transition-[background-color,border-color] duration-150 ease-standard data-[draft=true]:border-dashed data-[draft=true]:border-[color-mix(in_srgb,var(--color-warning)_48%,transparent)] data-[draft=true]:bg-[color-mix(in_srgb,var(--color-warning)_9%,transparent)] data-[active=true]:border-solid data-[active=true]:border-line-accent data-[active=true]:bg-accent max-[640px]:h-7"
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
                  onClick={(e) => openPill(pill().ticketID, e.altKey)}
                >
                  <Show
                    when={isDraft()}
                    fallback={<Icon name="ticket" weight={pill().active ? "duotone" : "regular"} />}
                  >
                    <span class="size-1.5 flex-none rounded-full bg-warning" aria-hidden="true" />
                  </Show>
                  <span class="dock-ticket-ref max-w-[116px] truncate">{pillLabel(pill())}</span>
                </Button>
                <Button
                  variant="icon"
                  size="xs"
                  class="dock-ticket-pill-close size-5 min-h-0 min-w-0 rounded-full text-ink-faint pointer-coarse:size-11 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)] [&_svg]:size-[11px]"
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
    </Show>
  );
}

export function TopDock(props: {
  onOpenShortcuts?: (() => void) | undefined;
  onOpenCommandPalette?: (() => void) | undefined;
}) {
  const shell = useDesktopShell();
  const { board, windowState, commands, inbox, changes, selectedProjectID } = shell;
  const needsYouCount = () => inbox.allNeedsYou().length;
  const runningBuildCount = createMemo(() => {
    const pid = selectedProjectID();
    return pid ? changes().filter((c) => isRunningProjectChange(c, pid)).length : 0;
  });
  const agentActive = () => windowState.agentOpen();

  return (
    <header class="top-dock-bar relative z-[var(--layer-topbar)] grid h-[var(--top-dock-height,44px)] min-h-[var(--top-dock-height,44px)] flex-none grid-cols-[minmax(196px,1fr)_minmax(0,auto)_minmax(196px,1fr)] items-center gap-2 px-0.5 max-[1024px]:grid-cols-[auto_minmax(0,1fr)_auto] max-[640px]:h-10 max-[640px]:min-h-10 max-[640px]:gap-1">
      <div class="top-dock-left relative flex min-w-0 items-center gap-1.5 max-[640px]:gap-1">
        <Button
          class={`dock-icon-pill dock-orchestrator-button ${DOCK_GLASS_BTN} group inline-grid size-9 min-h-0 min-w-0 flex-none place-items-center rounded-full p-0 text-ink disabled:opacity-45 data-[active=true]:border-line-accent data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,var(--material-chrome-hover))] data-[active=true]:text-river-deep data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] [&_svg]:size-[15px] [&_svg]:flex-none${needsYouCount() > 0 ? " has-attention" : ""}`}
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
          data-tip-kbd={formatShortcut("mod+j")}
          data-tip-speed={needsYouCount() > 0 ? "quick" : "normal"}
          disabled={!board.selectedProject()}
          draggable="false"
          onClick={() => void commands.space.openOrchestrator(true, { toggle: true })}
        >
          <Icon
            name={agentActive() ? "agent-panel" : "agent"}
            weight={agentActive() ? "duotone" : "regular"}
          />
          <Show
            when={needsYouCount() > 0}
            fallback={
              <Show when={runningBuildCount() > 0}>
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
        <Show when={props.onOpenCommandPalette}>
          {(openPalette) => (
            <Button
              class={`dock-command-button ${DOCK_GLASS_BTN} inline-flex h-9 min-h-0 min-w-0 flex-none items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-ink-muted hover:not-disabled:text-ink max-[1024px]:size-9 max-[1024px]:justify-center max-[1024px]:px-0 [&_svg]:size-[14px] [&_svg]:flex-none`}
              aria-label={t("desktop.commandPaletteAria")}
              data-tip={t("desktop.commandPaletteAria")}
              data-tip-kbd={formatShortcut("mod+k")}
              onClick={() => openPalette()()}
            >
              <Icon name="search" />
              <kbd class="font-mono text-[10.5px] font-medium tracking-normal text-ink-faint max-[1024px]:hidden">
                {formatShortcut("mod+k")}
              </kbd>
            </Button>
          )}
        </Show>
      </div>
      <nav
        class="top-dock-center flex max-w-full min-w-0 justify-center"
        aria-label={t("desktop.workspaceDockAria")}
      >
        <div class="top-dock-pill relative inline-flex h-10 max-w-full items-center gap-0.5 overflow-x-auto rounded-pill border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] p-1 shadow-float [backdrop-filter:var(--backdrop-chrome)] [scrollbar-width:none] max-[640px]:h-10 max-[640px]:p-0.5 [&::-webkit-scrollbar]:hidden">
          <For
            each={DESKTOP_SPACES.filter((app) => app.isVisible?.(shell) !== false)}
            keyed={(app) => app.id}
          >
            {(app) => {
              const active = () => app().isActive(shell);
              const disabled = () => !app().isAvailable(shell);
              return (
                <Button
                  class="dock-app-item relative z-10 inline-flex h-8 min-h-0 flex-none items-center justify-center gap-1.5 whitespace-nowrap rounded-pill border-0 bg-transparent px-3 text-sm font-medium text-ink-muted shadow-none transition-[background-color,color,box-shadow,scale] duration-150 ease-standard hover:not-disabled:not-data-[active=true]:bg-[color-mix(in_srgb,var(--color-ink)_7%,var(--material-chrome-hover))] hover:not-disabled:not-data-[active=true]:text-ink focus-visible:outline-offset-0 active:not-disabled:scale-[var(--glass-press-scale)] disabled:opacity-38 data-[active=true]:bg-accent-strong data-[active=true]:font-semibold data-[active=true]:text-river-deep max-[820px]:w-[34px] max-[820px]:px-0 max-[640px]:size-9 [&_svg]:size-[15px] [&_svg]:flex-none"
                  aria-label={t(app().label)}
                  aria-current={active() ? "page" : undefined}
                  data-active={active() ? "true" : "false"}
                  disabled={disabled()}
                  data-tip={t(app().tooltip)}
                  data-tip-kbd={app().kbd}
                  draggable={app().drag && !disabled() ? "true" : "false"}
                  onDragStart={(e) => {
                    const drag = app().drag;
                    if (drag) writeDockDragPayload(e, drag);
                  }}
                  onClick={(e) => app().open(shell, e.altKey)}
                >
                  <Icon name={app().icon} weight={active() ? "duotone" : "regular"} />
                  <span class="dock-app-label max-[820px]:hidden">{t(app().label)}</span>
                </Button>
              );
            }}
          </For>
          <DockTicketPills />
        </div>
      </nav>
      <div class="top-dock-right relative flex min-w-0 items-center justify-self-end gap-1.5 max-[640px]:gap-1">
        <DockProjectMenu />
        <DockProfileMenu onOpenShortcuts={props.onOpenShortcuts} />
      </div>
    </header>
  );
}
