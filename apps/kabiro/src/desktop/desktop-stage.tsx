import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { t } from "../i18n/client";
import { ticketReference } from "../projects/ticket-content";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/context-menu";
import { CopyButton, PaneBoundary } from "../ui/feedback";
import { AssistantPanel } from "./assistant-panel";
import { DesktopRuntimePanes } from "./desktop-runtime-panes";
import {
  planSplitDrop,
  resolveSplitLayout,
  type SplitPaneSlot,
  shouldSwapForLeftSlot,
} from "./desktop-space-state";
import { DocumentWindowPanels } from "./document-window-panels";
import type { KabiroViewModels } from "./kabiro-view-models";
import { ProjectBoard } from "./project-board";
import { TiledDesktopSplit } from "./tiled-desktop-split";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";
import { WindowHeader } from "./window-header";

const SettingsWorkspace = lazy(async () => ({
  default: (await import("./settings-workspace")).SettingsWorkspace,
}));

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

export function DesktopStage(props: { models: KabiroViewModels }) {
  const doc = untrack(() => props.models.documentWindowModel);
  const assistant = untrack(() => props.models.assistantPanelModel);
  const headerMenu = createContextMenu();

  const [dropSide, setDropSide] = createSignal<"left" | "right" | null>(null);
  const [dockDragActive, setDockDragActive] = createSignal(false);
  let dragLeaveTimer: ReturnType<typeof setTimeout> | undefined;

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
    const onDragStart = (event: DragEvent) => {
      if (isDockDrag(event)) setDockDragActive(true);
    };
    window.addEventListener("dragstart", onDragStart, true);
    window.addEventListener("dragend", resetDrag, true);
    window.addEventListener("drop", resetDrag, false);
    window.addEventListener("blur", resetDrag);
    return () => {
      clearDragLeaveTimer();
      window.removeEventListener("dragstart", onDragStart, true);
      window.removeEventListener("dragend", resetDrag, true);
      window.removeEventListener("drop", resetDrag, false);
      window.removeEventListener("blur", resetDrag);
    };
  });

  // When a workspace window closes back to Home (e.g., closing a Ticket pill in Top Dock),
  // clear any stale document/ticket split state while preserving an explicitly docked Chat Side Panel.
  let wasWorkspaceVisible = untrack(() => doc.workspaceVisible());
  createEffect(
    () => doc.workspaceVisible(),
    (visible) => {
      if (wasWorkspaceVisible && !visible) {
        if (doc.secondaryPane() !== "chat") doc.setSecondaryPane(null);
        doc.setPanesSwapped(false);
        doc.setTicketChatOpen(false);
      }
      wasWorkspaceVisible = visible;
    },
  );

  const space = () => doc.desktopSpace();
  const ticketRef = () => {
    const id = doc.detail()?.ticket.id ?? doc.activeWorkspaceTab()?.ticketID;
    return id ? ticketReference(id) : t("desktop.ticket");
  };

  const layout = createMemo(() =>
    resolveSplitLayout({
      space: space(),
      runtimeSplit: doc.runtimeSplit(),
      ticketArtifactMode: doc.ticketArtifactMode(),
      ticketChatOpen: doc.ticketChatOpen(),
      secondaryPane: doc.secondaryPane(),
      panesSwapped: doc.panesSwapped(),
      ticketLabel: ticketRef(),
    }),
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
    if (layout().split && doc.narrowViewport()) return doc.narrowSplitPane() === slot;
    return true;
  };

  const hasTicketPreview = () =>
    Boolean(doc.selectedChange() && doc.ticketPreviewTarget(doc.selectedChange()?.id));
  const hasTicketIDE = () => Boolean(doc.selectedChange() && doc.canDevelopProject());
  const projectName = () => doc.selectedProject()?.name ?? t("desktop.project");

  function expandChatPane() {
    if (space() === "ticket") {
      doc.closeTicketArtifact();
    } else if (space() === "chat") {
      doc.setSecondaryPane(null);
      doc.setRuntimeSplit("none");
    } else {
      doc.openOrchestrator(false, { full: true });
    }
  }

  function expandRuntimePane(slot: "ide" | "preview") {
    const isCurrent = slot === "ide" ? space() === "my-ide" : space() === "live-app";
    if (isCurrent) {
      doc.setSecondaryPane(null);
      doc.setRuntimeSplit("none");
      return;
    }
    if (slot === "ide") {
      if (space() === "ticket" && hasTicketIDE()) void doc.openTicketIDE(false);
      else doc.openIDESpace(false);
      return;
    }
    if (space() === "ticket" && hasTicketPreview()) void doc.openTicketPreview(false);
    else doc.openPreviewSpace(false);
  }

  function expandPane(slot: SplitPaneSlot) {
    doc.setPanesSwapped(false);
    if (slot === "board") {
      doc.openBoard();
      return;
    }
    if (slot === "chat") {
      expandChatPane();
      return;
    }
    if (slot === "ide" || slot === "preview") {
      expandRuntimePane(slot);
      return;
    }
    doc.setSecondaryPane(null);
    doc.setTicketChatOpen(false);
    doc.setRuntimeSplit("none");
    if (space() === "ticket") {
      doc.setTicketArtifactMode("document");
    }
  }

  function closeChatPane() {
    doc.setSecondaryPane(null);
    doc.setTicketChatOpen(false);
    if (space() === "chat") {
      doc.openBoard();
    } else if (space() === "ticket" && doc.ticketArtifactMode() === "none") {
      doc.setTicketArtifactMode("document");
    }
  }

  function closePane(slot: SplitPaneSlot) {
    if (slot === "chat") {
      closeChatPane();
      return;
    }
    const current = layout();
    const activeTab = slot === "document" ? doc.activeWorkspaceTab() : undefined;
    const closableTab =
      activeTab && activeTab.view !== "ide" && activeTab.view !== "preview" ? activeTab : undefined;
    if (!current.split) {
      if (closableTab) doc.closeWorkspaceTab(closableTab.id);
      else doc.openBoard();
      return;
    }
    const remaining =
      current.primary === slot
        ? current.secondary
        : current.secondary === slot
          ? current.primary
          : null;
    if (closableTab) doc.closeWorkspaceTab(closableTab.id);
    if (remaining) {
      expandPane(remaining);
      return;
    }
    if (!closableTab) doc.openBoard();
  }

  function openHeaderContextMenu(event: MouseEvent, slot: SplitPaneSlot) {
    const items: ContextMenuItem[] = [];
    if (layout().split) {
      if (canSwapSplit()) {
        items.push({
          kind: "action",
          id: "swap",
          label: t("desktop.swapLeftRight"),
          onSelect: doc.swapPanes,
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
    }, DRAG_LEAVE_GRACE_MS);
  }

  function applyDesiredLeft(desiredLeft: SplitPaneSlot) {
    const unswapped = resolveSplitLayout({
      space: space(),
      runtimeSplit: doc.runtimeSplit(),
      ticketArtifactMode: doc.ticketArtifactMode(),
      ticketChatOpen: doc.ticketChatOpen(),
      secondaryPane: doc.secondaryPane(),
      panesSwapped: false,
      ticketLabel: ticketRef(),
    });
    doc.setPanesSwapped(shouldSwapForLeftSlot(unswapped, desiredLeft));
  }

  function positionExistingPane(slot: SplitPaneSlot, side: "left" | "right"): boolean {
    const current = layout();
    const currentSlot = slotFor(slot);
    if (!currentSlot) return false;
    if (!current.split) return true;
    const plan = planSplitDrop(current, slot, side);
    applyDesiredLeft(plan.desiredLeft);
    return true;
  }

  async function dropIntoSplit(
    before: ReturnType<typeof layout>,
    slot: SplitPaneSlot,
    side: "left" | "right",
    alreadyVisible: boolean,
    open: (companion: SplitPaneSlot | null) => void | Promise<void>,
  ) {
    if (alreadyVisible && positionExistingPane(slot, side)) return;
    const plan = planSplitDrop(before, slot, side);
    await open(plan.companion);
    applyDesiredLeft(plan.desiredLeft);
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
          doc.openOrchestrator(true, { companion }),
        );
        return;
      case "ide":
        await dropIntoSplit(before, "ide", side, true, (companion) =>
          doc.openIDESpace(true, companion),
        );
        return;
      case "preview":
        await dropIntoSplit(before, "preview", side, true, (companion) =>
          doc.openPreviewSpace(true, companion),
        );
        return;
      case "agents":
        await dropIntoSplit(before, "document", side, space() === "agents", (companion) =>
          doc.openAgentsSpace(true, companion),
        );
        return;
      case "system":
        await dropIntoSplit(before, "document", side, space() === "system", (companion) =>
          doc.openSystemSpace(true, companion),
        );
        return;
      case "wiki":
        await dropIntoSplit(before, "document", side, space() === "wiki", (companion) =>
          doc.openWikiSpace(true, companion),
        );
        return;
      case "ticket":
        await dropIntoSplit(
          before,
          "document",
          side,
          space() === "ticket" && doc.activeWorkspaceTab()?.ticketID === payload.ticketID,
          (companion) => doc.openTicketBeside(payload.ticketID, companion),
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

  const documentTitle = () => {
    switch (space()) {
      case "ticket":
        return ticketRef();
      case "agents":
        return t("desktop.agentsProjectTitle", { project: projectName() });
      case "system":
        return t("desktop.systemProjectTitle", { project: projectName() });
      case "wiki":
        return t("desktop.wikiProjectTitle", { project: projectName() });
      case "settings":
        return t("common.settings");
      case "trash":
        return t("common.trash");
      case "ticket-draft":
        return t("desktop.newTicket");
      case "epic-proposal":
        return t("desktop.epicProposal");
      default:
        return t("desktop.workspace");
    }
  };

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
  const canSwapSplit = () => layout().split;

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
            <div
              class="stage-drop-zone group/drop grid place-items-center rounded-window border-[1.5px] border-dashed border-glass-border-strong bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] [backdrop-filter:var(--backdrop-control)] transition-[background-color,border-color,box-shadow,transform] duration-150 ease-standard data-[active=true]:border-solid data-[active=true]:border-river-deep data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_18%,var(--material-chrome))] data-[active=true]:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_34%,transparent),var(--shadow-window)]"
              data-active={side() === "left" ? "true" : "false"}
            >
              <span class="stage-drop-pill glass-popover rounded-pill border-glass-border-strong px-4 py-2 font-sans text-sm font-semibold leading-[1.2] text-ink group-data-[active=true]/drop:scale-[1.04] group-data-[active=true]/drop:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] group-data-[active=true]/drop:bg-river-deep group-data-[active=true]/drop:[background-image:var(--material-primary-sheen)] group-data-[active=true]/drop:text-ink-inverse group-data-[active=true]/drop:shadow-primary">
                {t("desktop.dropLeft")}
              </span>
            </div>
            <div
              class="stage-drop-zone group/drop grid place-items-center rounded-window border-[1.5px] border-dashed border-glass-border-strong bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] [backdrop-filter:var(--backdrop-control)] transition-[background-color,border-color,box-shadow,transform] duration-150 ease-standard data-[active=true]:border-solid data-[active=true]:border-river-deep data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_18%,var(--material-chrome))] data-[active=true]:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_34%,transparent),var(--shadow-window)]"
              data-active={side() === "right" ? "true" : "false"}
            >
              <span class="stage-drop-pill glass-popover rounded-pill border-glass-border-strong px-4 py-2 font-sans text-sm font-semibold leading-[1.2] text-ink group-data-[active=true]/drop:scale-[1.04] group-data-[active=true]/drop:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] group-data-[active=true]/drop:bg-river-deep group-data-[active=true]/drop:[background-image:var(--material-primary-sheen)] group-data-[active=true]/drop:text-ink-inverse group-data-[active=true]/drop:shadow-primary">
                {t("desktop.dropRight")}
              </span>
            </div>
          </div>
        )}
      </Show>

      {/* Free 1-or-2-Pane Tiled Stage (Board is a first-class tile too!) */}
      <TiledDesktopSplit
        split={layout().split}
        narrow={doc.narrowViewport()}
        defaultRatio={layout().defaultRatio}
        primaryLabel={layout().primaryLabel}
        secondaryLabel={layout().secondaryLabel}
        activeNarrowPane={doc.narrowSplitPane()}
        onNarrowPaneChange={doc.setNarrowSplitPane}
        ratioKey={`${space()}:${layout().primary ?? ""}:${layout().secondary ?? ""}`}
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
        >
          <Show when={!isBoardTransparent() && paneVisible("board")}>
            <WindowHeader
              slot="board"
              icon="home"
              title={t("desktop.homeProjectTitle", { project: projectName() })}
              split={layout().split}
              onSwap={doc.swapPanes}
              onClose={() => closePane("board")}
              closeLabel={t("desktop.closeHomePane")}
              onContextMenu={(event) => openHeaderContextMenu(event, "board")}
            />
          </Show>
          <PaneBoundary>
            <ProjectBoard model={props.models.projectBoardModel} visible={paneVisible("board")} />
          </PaneBoundary>
        </div>

        {/* Document / Ticket / Wiki / Settings / Trash Pane */}
        <section
          ref={(element) => {
            doc.workspaceElement = element;
          }}
          class={`tiled-split-pane workspace-window workspace-window-${doc.workspaceView() ?? "minimized"}`}
          data-slot={slotFor("document")}
          aria-label={documentTitle()}
          hidden={!paneVisible("document")}
          inert={!paneVisible("document")}
        >
          <WindowHeader
            slot="document"
            icon={documentIcon()}
            title={documentTitle()}
            subtitle={undefined}
            actions={
              <Show when={space() !== "ticket" ? doc.shareableURL() : undefined}>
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
            split={layout().split && !doc.narrowViewport()}
            draggable={canSwapSplit()}
            onSwap={canSwapSplit() ? doc.swapPanes : undefined}
            onClose={() => closePane("document")}
            closeLabel={space() === "ticket" ? t("desktop.closeTicket") : t("desktop.closeWindow")}
            onContextMenu={(event) => openHeaderContextMenu(event, "document")}
          />

          <div class="workspace-view-body" id="workspace-view-panel" tabindex="-1">
            <DocumentWindowPanels model={doc} />
            <For
              each={doc.workspaceTabs().filter((tab) => tab.view === "settings")}
              keyed={(tab) => tab.id}
            >
              {(tab) => {
                const isActive = () =>
                  doc.workspaceView() === "settings" && doc.activeWorkspaceTab()?.id === tab().id;
                return (
                  <div
                    class="settings-tab-panel col-span-full h-full min-h-0 overflow-auto [&[hidden]]:hidden"
                    hidden={!isActive()}
                  >
                    <PaneBoundary>
                      <SettingsWorkspace
                        active={isActive() && paneVisible("document")}
                        userID={doc.bootstrap.session.user.id}
                        userProfile={doc.userProfile?.()}
                        onProfileSaved={doc.onProfileSaved}
                        initialSelection={tab().settingsSelection}
                        project={tab().settingsProject}
                        systemManager={doc.bootstrap.session.systemManager}
                        projectManager={doc.canManageSettingsProject(tab().settingsProject?.id)}
                        onModelsChanged={doc.refreshModelAvailability}
                        onOpenTicket={(ticketID, projectID) => {
                          if (doc.selectedProjectID() !== projectID) doc.selectProject(projectID);
                          doc.selectTicket(ticketID);
                        }}
                        developer={
                          doc.bootstrap.session.systemManager ||
                          doc.memberships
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
          model={doc}
          slotFor={slotFor}
          paneVisible={paneVisible}
          isSplit={() => canSwapSplit()}
          ticketRef={ticketRef}
          projectName={projectName}
          hasTicketPreview={hasTicketPreview}
          hasTicketIDE={hasTicketIDE}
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
          <Show when={paneVisible("chat") || space() === "chat" || space() === "ticket"}>
            <PaneBoundary>
              <AssistantPanel
                model={assistant}
                split={layout().split && !doc.narrowViewport()}
                onToggleExpand={() => {
                  if (layout().split) {
                    expandPane("chat");
                  } else if (space() === "ticket") {
                    doc.setTicketArtifactMode("document");
                    doc.setTicketChatOpen(true);
                    doc.setSecondaryPane("chat");
                  } else {
                    doc.openOrchestrator(true);
                  }
                }}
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
