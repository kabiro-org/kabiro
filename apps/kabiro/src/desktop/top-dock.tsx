import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import { emptyResponseSchema, protocolRequest } from "../api-client";
import { desktopBackgrounds } from "../artworks";
import { plainErrorMessage } from "../command-error";
import {
  formatPlural,
  isLocalePreference,
  localePreference,
  setLocalePreference,
  t,
} from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { getSignOutDestination } from "../server-functions/access";
import { serverCall } from "../server-functions/result";
import { setThemePreference, type ThemePreference, themePreference } from "../theme";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ChoiceSelect } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { loadDeveloperIDEWorkspace, loadRuntimeWorkspace } from "../workspace-chunks";
import type { KabiroDesktopProps } from "./contracts";
import type { SplitPaneSlot } from "./desktop-space-state";

export type DockDragPayload =
  | { kind: "orchestrator" }
  | { kind: "agents" }
  | { kind: "system" }
  | { kind: "wiki" }
  | { kind: "ide" }
  | { kind: "preview" }
  | { kind: "ticket"; ticketID: string }
  | { kind: "pane"; slot: SplitPaneSlot };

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

import type { TopDockModel } from "./kabiro-view-models";

export type { TopDockModel };

export interface OpenTicketPill {
  id: string;
  ticketID: string;
  ref: string;
  title: string;
  active: boolean;
}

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

export function TopDock(props: {
  model: TopDockModel;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const model = untrack(() => props.model);
  const [signingOut, setSigningOut] = createSignal(false);
  const [avatarFailed, setAvatarFailed] = createSignal(false);
  const [hoveredBackground, setHoveredBackground] = createSignal<DesktopBackgroundKey>();
  const [hoverLens, setHoverLens] = createSignal<{ left: number; width: number; visible: boolean }>(
    { left: 0, width: 0, visible: false },
  );
  let hideLensTimer: ReturnType<typeof setTimeout> | undefined;
  let projectSearchInput: HTMLInputElement | undefined;
  const clearHideLensTimer = () => {
    if (hideLensTimer !== undefined) {
      clearTimeout(hideLensTimer);
      hideLensTimer = undefined;
    }
  };
  const moveHoverLens = (button: HTMLButtonElement) => {
    clearHideLensTimer();
    if (button.disabled) {
      setHoverLens((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    setHoverLens({ left: button.offsetLeft, width: button.offsetWidth, visible: true });
  };
  const hideHoverLens = () => {
    clearHideLensTimer();
    hideLensTimer = setTimeout(() => {
      hideLensTimer = undefined;
      setHoverLens((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }, 75);
  };
  onCleanup(clearHideLensTimer);
  const prefetchSettingsChunk = () => {
    void import("../settings-workspace").catch(() => {});
  };
  const prefetchDockAppChunk = (id: "home" | "agents" | "system" | "wiki" | "ide" | "preview") => {
    if (id === "ide") void loadDeveloperIDEWorkspace().catch(() => {});
    else if (id === "preview") void loadRuntimeWorkspace().catch(() => {});
    else if (id === "agents") void import("../project-agents/agents-workspace").catch(() => {});
    else if (id === "system")
      void import("../system-topology/system-canvas-workspace").catch(() => {});
  };
  const currentUser = () => model.userProfile?.() ?? model.bootstrap.session.user;
  const activeBackground = () => {
    const key = hoveredBackground() ?? model.desktopBackgroundKey?.() ?? desktopBackgrounds[0]?.key;
    return desktopBackgrounds.find((item) => item.key === key) ?? desktopBackgrounds[0];
  };
  const savingBackground = () =>
    Boolean(model.backgroundSaves?.()[model.selectedProjectID() ?? ""]);
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  createEffect(rawAvatarSrc, () => {
    setAvatarFailed(false);
  });
  const avatarSrc = () => (avatarFailed() ? undefined : rawAvatarSrc());

  async function signOut() {
    if (signingOut()) return;
    setSigningOut(true);
    try {
      const destination = await serverCall(getSignOutDestination({ data: [] }));
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
      if (destination.forgeLogoutURL) location.assign(destination.forgeLogoutURL);
      else location.reload();
    } catch (cause) {
      model.setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.signOutFailed"),
      );
      setSigningOut(false);
    }
  }

  const [ticketOverflowOpen, setTicketOverflowOpen] = createSignal(false);
  const visibleTicketPills = () => {
    const all = model.openTicketPills();
    if (all.length <= 2) return all;
    const active = all.find((pill) => pill.active);
    if (!active) return all.slice(0, 2);
    const others = all.filter((pill) => pill.id !== active.id);
    return [active, ...(others[0] ? [others[0]] : [])];
  };
  const overflowTicketPills = () => {
    const shown = new Set(visibleTicketPills().map((pill) => pill.id));
    return model.openTicketPills().filter((pill) => !shown.has(pill.id));
  };

  const dockApps: ReadonlyArray<{
    id: "home" | "agents" | "system" | "wiki" | "ide" | "preview";
    label: () => string;
    tooltip: () => string;
    kbd: string;
    icon: IconName;
    active: () => boolean;
    disabled: () => boolean;
    drag?: DockDragPayload;
    onClick: (beside: boolean) => void;
  }> = [
    {
      id: "home",
      label: () => t("desktop.home"),
      tooltip: () => t("desktop.homeBoard"),
      kbd: "G,H",
      icon: "home",
      active: () => model.space() === "board",
      disabled: () => false,
      onClick: () => model.openHome(),
    },
    {
      id: "agents",
      label: () => t("desktop.agents"),
      tooltip: () => t("desktop.dockAgentsTooltip"),
      kbd: "G,A",
      icon: "agents",
      active: () => model.space() === "agents",
      disabled: () => !model.selectedProject(),
      drag: { kind: "agents" },
      onClick: (beside) => model.openAgents(beside),
    },
    {
      id: "system",
      label: () => t("desktop.system"),
      tooltip: () => t("desktop.dockSystemTooltip"),
      kbd: "G,S",
      icon: "system",
      active: () => model.space() === "system",
      disabled: () =>
        !model.selectedProject() || (!model.canDevelopProject() && !model.canManageProject()),
      drag: { kind: "system" },
      onClick: (beside) => model.openSystem(beside),
    },
    {
      id: "wiki",
      label: () => t("common.wiki"),
      tooltip: () => t("desktop.dockWikiTooltip"),
      kbd: "G,W",
      icon: "knowledge",
      active: () => model.space() === "wiki",
      disabled: () => !model.selectedProject(),
      drag: { kind: "wiki" },
      onClick: (beside) => model.openWiki(beside),
    },
    {
      id: "ide",
      label: () => t("desktop.ide"),
      tooltip: () => t("desktop.dockIdeTooltip"),
      kbd: "G,I",
      icon: "ide",
      active: () => model.activeSlots().includes("ide"),
      disabled: () => !model.selectedProject() || !model.canDevelopProject(),
      drag: { kind: "ide" },
      onClick: (beside) => model.openIDE(beside),
    },
    {
      id: "preview",
      label: () => t("desktop.preview"),
      tooltip: () => t("desktop.dockPreviewTooltip"),
      kbd: "G,P",
      icon: "preview",
      active: () => model.activeSlots().includes("preview"),
      disabled: () => !model.selectedProject() || !model.hasLiveApp(),
      drag: { kind: "preview" },
      onClick: (beside) => model.openPreview(beside),
    },
  ];

  return (
    <header class="top-dock-bar relative z-[var(--layer-topbar)] grid h-[var(--top-dock-height,44px)] min-h-[var(--top-dock-height,44px)] flex-none grid-cols-[minmax(196px,1fr)_minmax(0,auto)_minmax(196px,1fr)] items-center gap-2 px-0.5 has-[.floating-menu]:z-[calc(var(--layer-modal)+1)] max-[1024px]:grid-cols-[auto_minmax(0,1fr)_auto] max-[640px]:h-10 max-[640px]:min-h-10 max-[640px]:gap-1">
      {/* Left: Personal Orchestrator sparkle icon only */}
      <div class="top-dock-left relative flex min-w-0 items-center gap-1.5 max-[640px]:gap-1">
        <button
          type="button"
          class={`dock-icon-pill dock-orchestrator-button group relative inline-grid size-9 min-h-0 min-w-0 flex-none place-items-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover disabled:opacity-45 data-[active=true]:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] data-[active=true]:bg-river-deep data-[active=true]:[background-image:var(--material-primary-sheen)] data-[active=true]:font-semibold data-[active=true]:text-ink-inverse data-[active=true]:shadow-primary data-[active=true]:hover:not-disabled:border-[color-mix(in_srgb,var(--color-river-deep)_56%,white_44%)] data-[active=true]:hover:not-disabled:bg-river-deep data-[active=true]:hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] [&_svg]:size-[15px] [&_svg]:flex-none${model.needsYouCount() > 0 ? " has-attention" : ""}`}
          aria-label={
            model.needsYouCount() > 0
              ? formatPlural(model.needsYouCount(), {
                  one: "desktop.assistantNeedsAttentionOne",
                  other: "desktop.assistantNeedsAttentionOther",
                })
              : t("desktop.kabiroAssistant")
          }
          aria-pressed={model.orchestratorActive() ? "true" : "false"}
          data-active={model.orchestratorActive() ? "true" : "false"}
          data-tip={
            model.needsYouCount() > 0
              ? t("desktop.orchestratorWaiting", { count: model.needsYouCount() })
              : model.orchestratorActive()
                ? t("desktop.hideOrchestrator")
                : t("desktop.openOrchestrator")
          }
          data-tip-kbd="⌘J"
          data-tip-speed={model.needsYouCount() > 0 ? "quick" : "normal"}
          disabled={!model.selectedProject()}
          draggable="false"
          onClick={() => model.openOrchestrator(true)}
        >
          <Icon name={model.orchestratorActive() ? "agent-panel" : "agent"} />
          <Show
            when={model.needsYouCount() > 0}
            fallback={
              <Show when={(model.runningBuildCount?.() ?? 0) > 0}>
                <span
                  class="dock-orchestrator-live absolute top-[7px] right-[7px] size-[7px] rounded-full bg-river shadow-[0_0_0_2px_var(--material-window)] group-data-[active=true]:bg-ink-inverse group-data-[active=true]:shadow-[0_0_0_2px_var(--color-river-deep)]"
                  aria-hidden="true"
                />
              </Show>
            }
          >
            <span
              class="dock-orchestrator-badge pointer-events-none absolute -top-[3px] -right-1 inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-pill border-2 border-window bg-warning px-1 font-mono text-[10px] font-semibold leading-none tracking-normal text-ink-inverse shadow-control group-data-[active=true]:border-river-deep group-data-[active=true]:bg-ink-inverse group-data-[active=true]:text-river-deep"
              aria-hidden="true"
            >
              {model.needsYouCount() > 99 ? "99+" : model.needsYouCount()}
            </span>
          </Show>
        </button>
      </div>

      {/* Center: Floating Glass macOS-style App Dock + Active Ticket Pills */}
      <nav
        class="top-dock-center flex max-w-full min-w-0 justify-center"
        aria-label={t("desktop.workspaceDockAria")}
      >
        <div
          class="top-dock-pill relative inline-flex h-10 max-w-full items-center gap-0.5 overflow-x-auto rounded-pill border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] p-1 shadow-float [backdrop-filter:var(--backdrop-chrome)] [scrollbar-width:none] max-[640px]:h-9 max-[640px]:p-0.5 [&::-webkit-scrollbar]:hidden"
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
              <button
                type="button"
                class="dock-app-item relative z-10 inline-flex h-8 min-h-0 flex-none items-center justify-center gap-1.5 whitespace-nowrap rounded-pill border-0 bg-transparent px-3 text-sm font-medium text-ink-muted shadow-none transition-[background-color,color,scale] duration-150 ease-standard hover:not-disabled:text-ink focus-visible:outline-offset-0 active:not-disabled:scale-[var(--glass-press-scale)] disabled:opacity-38 data-[active=true]:bg-accent-strong data-[active=true]:font-semibold data-[active=true]:text-river-deep data-[active=true]:shadow-[inset_0_1px_0_var(--glass-specular-inner)] max-[820px]:w-[34px] max-[820px]:px-0 max-[640px]:size-[30px] motion-reduce:hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] [&_svg]:size-[15px] [&_svg]:flex-none"
                aria-label={app.label()}
                aria-current={app.active() ? "page" : undefined}
                data-active={app.active() ? "true" : "false"}
                disabled={app.disabled()}
                data-tip={app.tooltip()}
                data-tip-kbd={app.kbd}
                draggable={app.drag && !app.disabled() ? "true" : "false"}
                onPointerEnter={(event) => {
                  if (event.pointerType !== "touch") moveHoverLens(event.currentTarget);
                  if (!app.disabled()) prefetchDockAppChunk(app.id);
                }}
                onFocus={() => {
                  if (!app.disabled()) prefetchDockAppChunk(app.id);
                }}
                onDragStart={(event) => {
                  if (app.drag) writeDockDragPayload(event, app.drag);
                }}
                onClick={(event) => app.onClick(event.altKey)}
              >
                <Icon name={app.icon} />
                <span class="dock-app-label max-[820px]:hidden">{app.label()}</span>
              </button>
            )}
          </For>

          <Show when={model.openTicketPills().length > 0}>
            <span
              class="dock-divider relative z-10 mx-1 h-5 w-px flex-none bg-line-default"
              aria-hidden="true"
              onPointerEnter={hideHoverLens}
            />
            <div
              class="dock-ticket-pills relative z-10 inline-flex flex-none items-center gap-1"
              onPointerEnter={hideHoverLens}
            >
              <For each={visibleTicketPills()} keyed={(pill) => pill.id}>
                {(pill) => (
                  <div
                    class="dock-ticket-pill group/pill inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] pr-1 pl-2 transition-[background-color,border-color] duration-150 ease-standard data-[active=true]:border-line-accent data-[active=true]:bg-accent max-[640px]:h-7"
                    data-active={pill().active ? "true" : "false"}
                  >
                    <button
                      type="button"
                      class="dock-ticket-pill-open inline-flex h-full min-h-0 items-center gap-1 whitespace-nowrap border-0 bg-transparent pr-1 pl-0 font-mono text-xs font-medium leading-none text-ink shadow-none focus-visible:outline-offset-0 group-data-[active=true]/pill:font-semibold group-data-[active=true]/pill:text-river-deep [&_svg]:size-[13px] [&_svg]:flex-none"
                      draggable="true"
                      onDragStart={(event) =>
                        writeDockDragPayload(event, { kind: "ticket", ticketID: pill().ticketID })
                      }
                      data-tip={`${pill().ref} · ${pill().title}`}
                      aria-current={pill().active ? "page" : undefined}
                      onClick={(event) => model.openTicketPill(pill().ticketID, event.altKey)}
                    >
                      <Icon name="ticket" />
                      <span class="dock-ticket-ref">
                        {pill().ref || ticketReference(pill().ticketID)}
                      </span>
                    </button>
                    <button
                      type="button"
                      class="dock-ticket-pill-close inline-grid size-5 min-h-0 min-w-0 flex-none place-items-center rounded-full border-0 bg-transparent p-0 text-ink-faint shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] hover:text-ink [&_svg]:size-[11px]"
                      aria-label={t("desktop.closeTicketPill", { ref: pill().ref })}
                      onClick={(event) => {
                        event.stopPropagation();
                        model.closeTicketPill(pill().ticketID);
                      }}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                )}
              </For>
              <Show when={overflowTicketPills().length > 0}>
                <Popover open={ticketOverflowOpen()} onOpenChange={setTicketOverflowOpen}>
                  <PopoverTrigger
                    class="dock-ticket-overflow inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 font-mono text-xs font-medium text-ink-muted hover:bg-accent hover:text-river-deep max-[640px]:h-7"
                    aria-label={t("desktop.moreOpenTicketsAria", {
                      count: overflowTicketPills().length,
                    })}
                  >
                    {t("desktop.moreOpenTickets", { count: overflowTicketPills().length })}
                  </PopoverTrigger>
                  <PopoverContent
                    class="floating-menu grid max-h-[calc(100dvh-72px)] w-[min(18rem,calc(100vw-24px))] gap-1"
                    align="end"
                    sideOffset={8}
                    aria-label={t("desktop.moreOpenTicketsAria", {
                      count: overflowTicketPills().length,
                    })}
                  >
                    <For each={overflowTicketPills()} keyed={(pill) => pill.id}>
                      {(pill) => (
                        <div class="flex items-center justify-between gap-1 rounded-popover-item px-2 py-1.5 hover:bg-accent">
                          <button
                            type="button"
                            class="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs text-ink shadow-none"
                            onClick={(event) => {
                              setTicketOverflowOpen(false);
                              model.openTicketPill(pill().ticketID, event.altKey);
                            }}
                          >
                            <span class="font-mono font-medium text-river-deep">
                              {pill().ref || ticketReference(pill().ticketID)}
                            </span>
                            <span class="truncate text-ink-muted">{pill().title}</span>
                          </button>
                          <button
                            type="button"
                            class="inline-grid size-5 flex-none place-items-center rounded-full border-0 bg-transparent p-0 text-ink-faint shadow-none hover:text-ink [&_svg]:size-[11px]"
                            aria-label={t("desktop.closeTicketPill", { ref: pill().ref })}
                            onClick={(event) => {
                              event.stopPropagation();
                              model.closeTicketPill(pill().ticketID);
                            }}
                          >
                            <Icon name="close" />
                          </button>
                        </div>
                      )}
                    </For>
                  </PopoverContent>
                </Popover>
              </Show>
            </div>
          </Show>
        </div>
      </nav>

      {/* Right: Project Switcher + Calm Avatar menu */}
      <div class="top-dock-right relative flex min-w-0 items-center justify-self-end gap-1.5 max-[640px]:gap-1">
        <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
          <Popover
            open={model.activeMenu() === "project-menu"}
            onOpenChange={(next) => {
              if (next) {
                if (model.activeMenu() !== "project-menu") model.toggleMenu("project-menu");
              } else if (model.activeMenu() === "project-menu") {
                model.closeMenus();
              }
            }}
          >
            <PopoverTrigger
              class="dock-project-trigger group inline-flex h-9 min-h-0 max-w-[min(210px,100%)] items-center gap-1.5 rounded-pill border border-glass-border bg-chrome [background-image:var(--glass-sheen)] px-2.5 text-sm font-semibold text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] max-[1024px]:max-w-[164px] max-[820px]:max-w-[136px] max-[640px]:h-8 max-[640px]:max-w-[min(104px,28vw)] max-[640px]:gap-1 max-[640px]:px-2 max-[640px]:text-xs [&_svg]:size-3 [&_svg]:flex-none [&_svg]:text-ink-muted [&_svg]:transition-transform [&_svg]:duration-150 [&_svg]:ease-spring aria-expanded:[&_svg]:rotate-180"
              aria-label={t("desktop.openProjectMenu", {
                project: model.selectedProject()?.name ?? t("desktop.chooseProject"),
              })}
              data-active={model.activeMenu() === "project-menu" ? "true" : "false"}
              data-tip={t("desktop.switchProject")}
            >
              <span class="dock-project-name min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                {model.selectedProject()?.name ?? t("desktop.chooseProject")}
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
                onKeyDown={(event) => {
                  const options = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(
                      "button[data-popover-option]:not(:disabled)",
                    ),
                  );
                  if (!options.length) return;
                  if (event.target === projectSearchInput) {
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
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    if (index === 0 && projectSearchInput)
                      projectSearchInput.focus({ preventScroll: true });
                    else
                      options[(index - 1 + options.length) % options.length]?.focus({
                        preventScroll: true,
                      });
                  }
                }}
              >
                <div class="menu-heading flex items-center justify-between gap-4 border-b border-line-subtle px-1 pt-0.5 pb-2.5">
                  <strong class="font-medium">{t("common.projects")}</strong>
                  <Show when={model.canCreateProject()}>
                    <Button
                      class="quiet-button"
                      onClick={() => {
                        model.closeMenus();
                        model.openCreateProject();
                      }}
                    >
                      {t("desktop.createProject")}
                    </Button>
                  </Show>
                </div>
                <Show when={model.projects().length > 6}>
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
                      value={model.projectSearchQuery()}
                      onValueChange={(value) => model.setProjectSearchQuery(value)}
                    />
                  </div>
                </Show>
                <div class="project-list grid gap-1">
                  <Show when={!model.filteredProjects().length}>
                    <p
                      class="project-list-empty m-0 p-2 text-sm text-ink-muted [overflow-wrap:anywhere]"
                      role="status"
                    >
                      {model.projectSearchQuery().trim()
                        ? t("desktop.noProjectMatches", {
                            query: model.projectSearchQuery().trim(),
                          })
                        : t("desktop.noProjectsYet")}
                    </p>
                  </Show>
                  <For each={model.filteredProjects()} keyed={(project) => project.id}>
                    {(project) => (
                      <article
                        class={
                          model.selectedProjectID() === project().id
                            ? "project-row selected rounded-popover-item bg-input px-2.5 py-2 transition-colors duration-150 ease-standard hover:bg-accent"
                            : "project-row rounded-popover-item px-2.5 py-2 transition-colors duration-150 ease-standard hover:bg-accent"
                        }
                      >
                        <button
                          type="button"
                          class="project-choice flex w-full items-center justify-between bg-transparent text-left hover:bg-transparent"
                          data-popover-option
                          aria-current={
                            model.selectedProjectID() === project().id ? "true" : undefined
                          }
                          onPointerEnter={() => model.setPreloadProjectID(project().id)}
                          onFocus={() => model.setPreloadProjectID(project().id)}
                          onClick={() => {
                            model.closeMenus();
                            model.selectProject(project().id);
                          }}
                        >
                          <span class="grid min-w-0 gap-1">
                            <strong class="font-medium">{project().name}</strong>
                            <small class="overflow-hidden text-ellipsis whitespace-nowrap normal-case">
                              {project().slug}
                            </small>
                          </span>
                          <Show when={model.selectedProjectID() === project().id}>
                            <span class="selection-dot block size-[0.35rem] rounded-full bg-river shadow-selection-ring" />
                          </Show>
                        </button>
                      </article>
                    )}
                  </For>
                </div>
              </section>
            </PopoverContent>
          </Popover>
        </div>

        <div class="dock-profile-control relative inline-flex items-center">
          <Popover
            open={model.activeMenu() === "profile-menu"}
            onOpenChange={(next) => {
              if (next) {
                if (model.activeMenu() !== "profile-menu") model.toggleMenu("profile-menu");
              } else if (model.activeMenu() === "profile-menu") {
                model.closeMenus();
              }
            }}
          >
            <PopoverTrigger
              class="dock-avatar-trigger relative inline-flex size-9 min-h-0 min-w-0 flex-none items-center justify-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-sm font-medium text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)]"
              aria-label={
                model.settingsAlertCount() > 0
                  ? t("desktop.accountMenuForWithAlerts", {
                      name: currentUser().name,
                      count: model.settingsAlertCount(),
                    })
                  : t("desktop.accountMenuFor", { name: currentUser().name })
              }
              data-active={
                model.activeMenu() === "profile-menu" || model.space() === "settings"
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
              <Show when={model.settingsAlertCount() > 0}>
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
                  class="dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted"
                  onPointerEnter={prefetchSettingsChunk}
                  onFocus={prefetchSettingsChunk}
                  onClick={() => {
                    model.closeMenus();
                    model.openSettings(
                      model.settingsAlertCount() > 0
                        ? { scope: "project", category: "monitoring" }
                        : undefined,
                    );
                  }}
                >
                  <Icon name="settings" />
                  <span class="dock-account-label flex-1">{t("common.settings")}</span>
                  <Show
                    when={model.settingsAlertCount() > 0}
                    fallback={
                      <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                        ⌘,
                      </kbd>
                    }
                  >
                    <span class="dock-attention-badge inline-grid h-[18px] min-w-[18px] place-items-center rounded-pill bg-river-deep px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse">
                      {model.settingsAlertCount()}
                    </span>
                  </Show>
                </button>
                <Show when={props.onOpenShortcuts}>
                  {(openShortcuts) => (
                    <button
                      type="button"
                      class="dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted"
                      onClick={() => {
                        model.closeMenus();
                        openShortcuts()();
                      }}
                    >
                      <Icon name="search" />
                      <span class="dock-account-label flex-1">
                        {t("desktop.keyboardShortcuts")}
                      </span>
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
                  <For
                    each={
                      [
                        { id: "system", label: () => t("common.system") },
                        { id: "light", label: () => t("common.light") },
                        { id: "dark", label: () => t("common.dark") },
                      ] as readonly { id: ThemePreference; label: () => string }[]
                    }
                  >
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
              <Show when={model.selectedProject()}>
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
                        <Show when={model.canManageProject && !model.canManageProject()}>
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
                        const selected = () => model.desktopBackgroundKey?.() === background.key;
                        const canManage = () => model.canManageProject?.() ?? false;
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
                            onClick={() => void model.chooseDesktopBackground?.(background.key)}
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
              <button
                type="button"
                class="dock-signout-button min-h-[34px] w-full rounded-popover-item border border-line-danger bg-danger-surface px-3 py-1.5 text-sm font-medium text-danger shadow-none transition-[background-color,border-color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-danger)_14%,transparent)]"
                disabled={signingOut()}
                onClick={() => void signOut()}
              >
                {signingOut() ? t("desktop.signingOut") : t("common.signOut")}
              </button>
            </PopoverContent>
          </Popover>
        </div>
      </div>
    </header>
  );
}
