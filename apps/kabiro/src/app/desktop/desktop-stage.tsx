import { createMemo, createSignal, For, lazy, onSettled, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { ensureI18nNamespaces, t } from "../i18n/client";
import { CopyButton, PaneBoundary } from "../ui/feedback";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/menu";
import type { StudioWindowChrome } from "../ui/workspace-chrome";
import { DesktopRuntimePanes } from "./desktop-runtime-panes";
import {
  desktopSpaceLabel,
  isSplitSwappable,
  planSplitDrop,
  resolvePaneLayout,
  type SplitPaneSlot,
} from "./desktop-space-state";
import { DocumentWindowPanels, prefetchTicketWorkspace } from "./document-window-panels";
import { useDesktopWorkspace } from "./kabiro-view-models";
import { ProjectBoard } from "./project-board";
import { DOCK_DRAG_MIME, readDockDragPayload, writeDockDragPayload } from "./top-dock";
import { TiledDesktopSplit, WindowHeader } from "./window-header";

const AssistantPanel = lazy(async () => ({
  default: (await import("./assistant-panel")).AssistantPanel,
}));
const SettingsWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("settingsCore", "settingsOps"),
    import("./settings-workspace"),
  ]);
  return { default: mod.SettingsWorkspace };
});

const IDLE_PREFETCH_DELAY_MS = 1_200;
const SPLIT_HYSTERESIS_PX = 32;
const DRAG_LEAVE_GRACE_MS = 90;

function isDockDrag(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).some((type) => type.toLowerCase() === DOCK_DRAG_MIME));
}

function sideFromPointer(event: DragEvent, current: "left" | "right" | null): "left" | "right" {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const mid = rect.left + rect.width / 2;
  if (current === "left") return event.clientX > mid + SPLIT_HYSTERESIS_PX ? "right" : "left";
  if (current === "right") return event.clientX < mid - SPLIT_HYSTERESIS_PX ? "left" : "right";
  return event.clientX < mid ? "left" : "right";
}

export function DesktopStage() {
  const {
    bootstrap,
    userProfile,
    onProfileSaved,
    refreshModelAvailability,
    core: { signals, permissions, windowState, planning, workspaces },
    presentation,
    controllers: { workspaceActions, urlSync },
    commands: { runtimeNavigation, spaceActions, openWikiSpace },
    derived,
  } = useDesktopWorkspace();
  const headerMenu = createContextMenu();

  const [dropSide, setDropSide] = createSignal<"left" | "right" | null>(null);
  const [dockDragActive, setDockDragActive] = createSignal(false);
  let dragLeaveTimer: ReturnType<typeof setTimeout> | undefined;
  let panesWarmed = false;

  function warmDesktopPanes() {
    if (panesWarmed) return;
    panesWarmed = true;
    prefetchTicketWorkspace();
    void AssistantPanel.preload().catch(() => {});
  }

  function clearDragLeaveTimer() {
    if (dragLeaveTimer !== undefined) {
      clearTimeout(dragLeaveTimer);
      dragLeaveTimer = undefined;
    }
  }

  function resetDrag() {
    clearDragLeaveTimer();
    setDockDragActive(false);
    setDropSide(null);
  }

  onSettled(() => {
    let idleHandle: number | undefined;
    const idleTimer = setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(warmDesktopPanes, {
          timeout: IDLE_PREFETCH_DELAY_MS,
        });
      } else {
        warmDesktopPanes();
      }
    }, IDLE_PREFETCH_DELAY_MS);
    const onDragStart = (event: DragEvent) => {
      if (isDockDrag(event)) setDockDragActive(true);
    };
    const onPointerRecover = (event: PointerEvent) => {
      if ((dockDragActive() || dropSide()) && event.buttons === 0) resetDrag();
    };
    window.addEventListener("dragstart", onDragStart, true);
    window.addEventListener("dragend", resetDrag, true);
    window.addEventListener("drop", resetDrag, false);
    window.addEventListener("blur", resetDrag);
    window.addEventListener("pointerdown", resetDrag, true);
    window.addEventListener("pointermove", onPointerRecover, true);
    return () => {
      clearTimeout(idleTimer);
      if (idleHandle !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
      clearDragLeaveTimer();
      window.removeEventListener("dragstart", onDragStart, true);
      window.removeEventListener("dragend", resetDrag, true);
      window.removeEventListener("drop", resetDrag, false);
      window.removeEventListener("blur", resetDrag);
      window.removeEventListener("pointerdown", resetDrag, true);
      window.removeEventListener("pointermove", onPointerRecover, true);
    };
  });

  const space = () => windowState.desktopSpace();
  const ticketRef = () => {
    const id = signals.detail()?.ticket.id ?? windowState.activeWorkspaceTab()?.ticketID;
    return id ? ticketReference(id) : t("desktop.ticket");
  };

  const layout = createMemo(() =>
    resolvePaneLayout(windowState.layoutState(), space(), ticketRef()),
  );

  const slotFor = (pane: SplitPaneSlot): "primary" | "secondary" | undefined => {
    const current = layout();
    if (current.primary === pane) return "primary";
    if (current.secondary === pane) return "secondary";
    return undefined;
  };

  const paneVisible = (pane: SplitPaneSlot): boolean => {
    const slot = slotFor(pane);
    if (!slot) return false;
    if (layout().split && windowState.narrowViewport())
      return windowState.narrowSplitPane() === slot;
    return true;
  };

  const hasTicketPreview = () =>
    Boolean(
      presentation.selectedChange() &&
        runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id),
    );
  const hasTicketIDE = () =>
    Boolean(presentation.selectedChange() && permissions.canDevelopProject());

  function expandRuntimePane(slot: "ide" | "preview") {
    const isCurrent = slot === "ide" ? space() === "my-ide" : space() === "live-app";
    if (isCurrent) {
      windowState.openSolo(slot);
      return;
    }
    if (slot === "ide") {
      if (space() === "ticket" && hasTicketIDE()) void spaceActions.openTicketIDE(false);
      else void spaceActions.openPersonalIDE(false, null);
      return;
    }
    if (space() === "ticket" && hasTicketPreview())
      void spaceActions.openTicketPreview(false, { solo: true });
    else void spaceActions.openLiveApp(false, null);
  }

  function expandPane(slot: SplitPaneSlot) {
    if (slot === "board") {
      windowState.openSolo("board", { workspaceVisible: false });
      spaceActions.openHome();
      return;
    }
    if (slot === "chat") {
      void spaceActions.openOrchestrator(false, { full: true });
      return;
    }
    if (slot === "ide" || slot === "preview") {
      expandRuntimePane(slot);
      return;
    }
    windowState.openSolo("document");
  }

  function closePane(slot: SplitPaneSlot) {
    if (slot === "chat") {
      windowState.closeChat();
      return;
    }
    const current = layout();
    const activeTab = slot === "document" ? windowState.activeWorkspaceTab() : undefined;
    const closableTab =
      activeTab && activeTab.view !== "ide" && activeTab.view !== "preview" ? activeTab : undefined;
    if (!current.split) {
      if (closableTab) workspaceActions.closeWorkspaceTab(closableTab.id);
      else spaceActions.openHome();
      return;
    }
    const remaining =
      current.primary === slot
        ? current.secondary
        : current.secondary === slot
          ? current.primary
          : null;
    if (closableTab) workspaceActions.closeWorkspaceTab(closableTab.id);
    if (slot === "document" && remaining === "chat") {
      // Keep the Assistant docked beside Home/Board rather than expanding full-width.
      windowState.openBeside("chat", "board", { workspaceVisible: false });
      return;
    }
    if (remaining) {
      expandPane(remaining);
      return;
    }
    if (!closableTab) spaceActions.openHome();
  }

  function openHeaderContextMenu(event: MouseEvent, slot: SplitPaneSlot) {
    const items: ContextMenuItem[] = [];
    if (layout().split) {
      if (canSwapSplit()) {
        items.push({
          kind: "action",
          id: "swap",
          label: t("desktop.swapLeftRight"),
          onSelect: windowState.swapPanes,
        });
      }
      items.push(
        {
          kind: "action",
          id: "expand",
          label: t("desktop.expandToFullWidth"),
          onSelect: () => expandPane(slot),
        },
        { kind: "separator", id: "sep-close" },
      );
    }
    items.push({
      kind: "action",
      id: "close",
      label: t("desktop.closeWindow"),
      icon: "close",
      onSelect: () => closePane(slot),
    });
    headerMenu.open(event, t("desktop.windowActionsAria"), items);
  }

  function handleDragEnter(event: DragEvent) {
    if (!isDockDrag(event) && !dockDragActive()) return;
    event.preventDefault();
    clearDragLeaveTimer();
    setDockDragActive(true);
    setDropSide(sideFromPointer(event, dropSide()));
  }

  function handleDragOver(event: DragEvent) {
    if (!isDockDrag(event) && !dockDragActive()) return;
    event.preventDefault();
    clearDragLeaveTimer();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDropSide(sideFromPointer(event, dropSide()));
  }

  function handleDragLeave(event: DragEvent) {
    if (!isDockDrag(event) && !dockDragActive()) return;
    const container = event.currentTarget as HTMLElement;
    const related = event.relatedTarget as Node | null;
    if (related && container.contains(related)) return;
    // Pointer coordinates stay inside the stage when browsers fire transient dragleave across
    // child borders or overlays; only clear dropSide when the pointer truly leaves the stage.
    const rect = container.getBoundingClientRect();
    if (
      event.clientX > rect.left &&
      event.clientX < rect.right &&
      event.clientY > rect.top &&
      event.clientY < rect.bottom
    ) {
      return;
    }
    clearDragLeaveTimer();
    dragLeaveTimer = setTimeout(() => {
      dragLeaveTimer = undefined;
      setDropSide(null);
      setDockDragActive(false);
    }, DRAG_LEAVE_GRACE_MS);
  }

  function positionExistingPane(slot: SplitPaneSlot, side: "left" | "right"): boolean {
    const current = layout();
    if (!slotFor(slot)) return false;
    if (!isSplitSwappable(current)) return true;
    const plan = planSplitDrop(current, slot, side);
    windowState.openBeside(plan.desiredLeft, plan.desiredRight);
    return true;
  }

  async function dropIntoSplit(
    before: ReturnType<typeof layout>,
    slot: SplitPaneSlot,
    side: "left" | "right",
    alreadyVisible: boolean,
    open: (companion: SplitPaneSlot | null, desiredLeft: SplitPaneSlot) => void | Promise<void>,
  ) {
    if (alreadyVisible && positionExistingPane(slot, side)) return;
    const plan = planSplitDrop(before, slot, side);
    await open(plan.companion, plan.desiredLeft);
    windowState.openBeside(plan.desiredLeft, plan.desiredRight);
  }

  async function applyDockDropPayload(
    payload: NonNullable<ReturnType<typeof readDockDragPayload>>,
    before: ReturnType<typeof layout>,
    side: "left" | "right",
  ) {
    switch (payload.kind) {
      case "pane":
        positionExistingPane(payload.slot, side);
        return;
      case "orchestrator":
        await dropIntoSplit(before, "chat", side, true, (companion) =>
          spaceActions.openOrchestrator(true, { companion }),
        );
        return;
      case "ide":
        await dropIntoSplit(before, "ide", side, true, (companion, leftSlot) =>
          spaceActions.openPersonalIDE(true, companion, leftSlot),
        );
        return;
      case "preview":
        await dropIntoSplit(before, "preview", side, true, (companion, leftSlot) =>
          spaceActions.openLiveApp(true, companion, leftSlot),
        );
        return;
      case "agents":
        await dropIntoSplit(before, "document", side, space() === "agents", (companion, leftSlot) =>
          derived.openAgentsSpace(true, companion, undefined, leftSlot),
        );
        return;
      case "system":
        await dropIntoSplit(before, "document", side, space() === "system", (companion, leftSlot) =>
          derived.openSystemSpace(true, companion, undefined, leftSlot),
        );
        return;
      case "wiki":
        await dropIntoSplit(before, "document", side, space() === "wiki", (companion, leftSlot) =>
          openWikiSpace(true, companion, leftSlot),
        );
        return;
      case "ticket":
        await dropIntoSplit(
          before,
          "document",
          side,
          space() === "ticket" && windowState.activeWorkspaceTab()?.ticketID === payload.ticketID,
          (companion, leftSlot) => derived.openTicketBeside(payload.ticketID, companion, leftSlot),
        );
        return;
      case "draft":
        await dropIntoSplit(
          before,
          "document",
          side,
          space() === "ticket-draft" && windowState.activeWorkspaceTab()?.id === payload.tabID,
          (companion, leftSlot) => derived.openDraftBeside(payload.tabID, companion, leftSlot),
        );
        return;
    }
  }

  async function handleDrop(event: DragEvent) {
    if (!isDockDrag(event) && !dockDragActive()) {
      resetDrag();
      return;
    }
    event.preventDefault();
    const side = sideFromPointer(event, dropSide());
    const before = layout();
    resetDrag();
    const payload = readDockDragPayload(event);
    if (!payload) return;
    await applyDockDropPayload(payload, before, side);
  }

  const documentTitle = () =>
    desktopSpaceLabel(space(), {
      ticketRef: ticketRef(),
      draftTitle:
        windowState.activeWorkspaceTab()?.view === "ticket-draft"
          ? windowState.activeWorkspaceTab()?.label
          : undefined,
    });

  const documentIcon = () => {
    switch (space()) {
      case "ticket":
        return "ticket" as const;
      case "agents":
        return "agents" as const;
      case "system":
        return "system" as const;
      case "wiki":
        return "knowledge" as const;
      case "settings":
        return "settings" as const;
      case "trash":
        return "trash" as const;
      default:
        return "ticket" as const;
    }
  };

  const isBoardTransparent = () =>
    (layout().primary === "board" && (!layout().split || layout().secondary === "chat")) ||
    (layout().primary === "chat" && layout().secondary === "board");
  const canSwapSplit = () => isSplitSwappable(layout()) && !windowState.narrowViewport();
  const studioWindowChrome = (): StudioWindowChrome => ({
    draggable: canSwapSplit(),
    onDragStart: (event) => writeDockDragPayload(event, { kind: "pane", slot: "document" }),
    onContextMenu: (event) => openHeaderContextMenu(event, "document"),
    onSwap: canSwapSplit() ? windowState.swapPanes : undefined,
    onClose: () => closePane("document"),
    closeLabel: t("desktop.closeWindow"),
  });
  const isStudioView = () =>
    windowState.workspaceView() === "agents" || windowState.workspaceView() === "system";
  const hasDocumentShareAction = () => Boolean(space() !== "ticket" && urlSync.shareableURL());

  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: Desktop stage acts as a drop target for drag-to-split tiles; keyboard users split via actions and shortcuts. */
    <div
      class="desktop-stage data-[dock-dragging=true]:[&_iframe]:pointer-events-none"
      data-space={space()}
      data-split={layout().split ? "true" : "false"}
      data-dock-dragging={dockDragActive() || dropSide() ? "true" : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDragEnd={resetDrag}
      onDrop={(event) => void handleDrop(event)}
    >
      {/* Frosted Drag-to-Split / Drag-to-Swap Drop-Zone Overlay */}
      <Show when={dropSide()}>
        {(side) => (
          <div
            class="stage-drop-overlay pointer-events-none absolute inset-2 z-[var(--layer-modal)] grid grid-cols-2 gap-3"
            aria-hidden="true"
          >
            <For each={["left", "right"] as const}>
              {(zone) => (
                <div
                  class="stage-drop-zone group/drop grid place-items-center rounded-window border-[1.5px] border-dashed border-glass-border-strong bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] [backdrop-filter:var(--backdrop-control)] transition-[background-color,border-color,box-shadow,transform] duration-150 ease-standard data-[active=true]:border-solid data-[active=true]:border-river-deep data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_18%,var(--material-chrome))] data-[active=true]:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_34%,transparent),var(--shadow-window)]"
                  data-active={side() === zone ? "true" : "false"}
                >
                  <span class="stage-drop-pill glass-popover rounded-pill border-glass-border-strong px-4 py-2 font-sans text-sm font-semibold leading-[1.2] text-ink group-data-[active=true]/drop:scale-[1.04] group-data-[active=true]/drop:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] group-data-[active=true]/drop:bg-river-deep group-data-[active=true]/drop:[background-image:var(--material-primary-sheen)] group-data-[active=true]/drop:text-ink-inverse group-data-[active=true]/drop:shadow-primary">
                    {zone === "left" ? t("desktop.dropLeft") : t("desktop.dropRight")}
                  </span>
                </div>
              )}
            </For>
          </div>
        )}
      </Show>

      {/* Free 1-or-2-Pane Tiled Stage (Board is a first-class tile too!) */}
      <TiledDesktopSplit
        split={layout().split}
        narrow={windowState.narrowViewport()}
        defaultRatio={layout().defaultRatio}
        primaryLabel={layout().primaryLabel}
        secondaryLabel={layout().secondaryLabel}
        activeNarrowPane={windowState.narrowSplitPane()}
        onNarrowPaneChange={windowState.setNarrowSplitPane}
        ratioKey={`${space()}:${layout().primary}:${layout().secondary ?? ""}`}
      >
        {/* Home / Board Pane (transparent over crisp painting when solo or beside Chat Side Panel) */}
        <div
          class={
            isBoardTransparent()
              ? "tiled-split-pane stage-pane-board is-solo-board"
              : "tiled-split-pane workspace-window stage-pane-board is-tiled-board"
          }
          data-slot={slotFor("board")}
          hidden={!paneVisible("board")}
          inert={!paneVisible("board")}
          onPointerEnter={warmDesktopPanes}
        >
          <Show when={!isBoardTransparent() && paneVisible("board")}>
            <WindowHeader
              slot="board"
              icon="home"
              title={t("desktop.home")}
              split={canSwapSplit()}
              draggable={canSwapSplit()}
              onSwap={canSwapSplit() ? windowState.swapPanes : undefined}
              onClose={() => closePane("board")}
              closeLabel={t("desktop.closeHomePane")}
              onContextMenu={(event) => openHeaderContextMenu(event, "board")}
            />
          </Show>
          <PaneBoundary>
            <ProjectBoard visible={paneVisible("board")} />
          </PaneBoundary>
        </div>

        {/* Document / Ticket / Wiki / Settings / Trash Pane */}
        <section
          ref={(element) => {
            windowState.refs.workspaceElement = element;
          }}
          class={`tiled-split-pane workspace-window workspace-window-${windowState.workspaceView() ?? "minimized"}`}
          data-slot={slotFor("document")}
          aria-label={documentTitle()}
          hidden={!paneVisible("document")}
          inert={!paneVisible("document")}
        >
          <Show when={!isStudioView()}>
            <WindowHeader
              slot="document"
              icon={documentIcon()}
              title={documentTitle()}
              subtitle={undefined}
              actions={
                <Show when={space() !== "ticket" ? urlSync.shareableURL() : undefined}>
                  {(url) => (
                    <CopyButton
                      value={url()}
                      label={t("desktop.copyLink")}
                      class="workspace-action"
                      iconOnly
                      errorMessage={t("desktop.copyLinkError")}
                    />
                  )}
                </Show>
              }
              hasActions={hasDocumentShareAction()}
              split={layout().split && !windowState.narrowViewport()}
              draggable={canSwapSplit()}
              onSwap={canSwapSplit() ? windowState.swapPanes : undefined}
              onClose={() => closePane("document")}
              closeLabel={
                space() === "ticket" ? t("desktop.closeTicket") : t("desktop.closeWindow")
              }
              onContextMenu={(event) => openHeaderContextMenu(event, "document")}
            />
          </Show>

          <div class="workspace-view-body" id="workspace-view-panel" tabindex="-1">
            <DocumentWindowPanels studioWindowChrome={studioWindowChrome()} />
            <For
              each={workspaces.tabs().filter((tab) => tab.view === "settings")}
              keyed={(tab) => tab.id}
            >
              {(tab) => {
                const isActive = () =>
                  windowState.workspaceView() === "settings" &&
                  windowState.activeWorkspaceTab()?.id === tab().id;
                return (
                  <div
                    class="settings-tab-panel col-span-full h-full min-h-0 overflow-auto [&[hidden]]:hidden"
                    hidden={!isActive()}
                  >
                    <PaneBoundary>
                      <SettingsWorkspace
                        active={isActive() && paneVisible("document")}
                        userID={bootstrap.session.user.id}
                        userProfile={userProfile()}
                        onProfileSaved={onProfileSaved}
                        initialSelection={tab().settingsSelection}
                        project={tab().settingsProject}
                        systemManager={bootstrap.session.systemManager}
                        projectManager={permissions.canManageSettingsProject(
                          tab().settingsProject?.id,
                        )}
                        onModelsChanged={refreshModelAvailability}
                        onOpenTicket={(ticketID, projectID) => {
                          if (signals.selectedProjectID() !== projectID)
                            workspaceActions.selectProject(projectID);
                          workspaceActions.selectTicket(ticketID);
                        }}
                        developer={
                          bootstrap.session.systemManager ||
                          planning.memberships
                            .data()
                            ?.some(
                              (member) =>
                                member.projectId === tab().settingsProject?.id &&
                                member.role === "developer",
                            ) === true
                        }
                      />
                    </PaneBoundary>
                  </div>
                );
              }}
            </For>
          </div>
        </section>

        {/* Unified IDE & Preview Panes (background-mounted for zero reload) */}
        <DesktopRuntimePanes
          slotFor={slotFor}
          paneVisible={paneVisible}
          isSplit={() => canSwapSplit()}
          onClosePane={closePane}
          onHeaderContextMenu={openHeaderContextMenu}
        />

        {/* Chat Pane: ONE continuous personal Orchestrator OR active Ticket Worker thread */}
        <section
          class={`tiled-split-pane stage-pane-chat${!layout().split ? " is-full-chat" : " is-ticket-chat"}`}
          data-slot={slotFor("chat")}
          hidden={!paneVisible("chat")}
          inert={!paneVisible("chat")}
        >
          <Show
            when={
              paneVisible("chat") ||
              windowState.agentOpen() ||
              space() === "ticket" ||
              derived.hasBackgroundStudioWork()
            }
          >
            <PaneBoundary>
              <AssistantPanel
                split={layout().split && !windowState.narrowViewport()}
                onExpand={() => expandPane("chat")}
                onReturnToStage={() => void spaceActions.openOrchestrator(true)}
                onCloseWindow={() => closePane("chat")}
                onHeaderContextMenu={(event) => openHeaderContextMenu(event, "chat")}
              />
            </PaneBoundary>
          </Show>
        </section>
      </TiledDesktopSplit>

      <ContextMenuPopover state={headerMenu.state} onClose={headerMenu.close} />
    </div>
  );
}
