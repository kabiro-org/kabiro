import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import { t } from "../i18n/client";
import { definePanel, PaneBoundary } from "../ui/feedback";
import type { IconName } from "../ui/icon";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/menu";
import type { StudioWindowChrome } from "../ui/workspace-chrome";
import { hasDockDragType } from "./chat-primitives";
import { DesktopRuntimePanes } from "./desktop-runtime-panes";
import {
  type DesktopSpaceKind,
  desktopSpaceLabel,
  isSplitSwappable,
  planSplitDrop,
  resolvePaneLayout,
  type SplitPaneSlot,
  useDesktopActions,
  useDesktopAssistant,
  useDesktopLayout,
  useDesktopProject,
  useDesktopSession,
} from "./desktop-space-state";
import { DocumentWindowPanels } from "./document-window-panels";
import { ProjectBoard } from "./project-board";
import { readDockDragPayload, writeDockDragPayload } from "./top-dock";
import { TiledDesktopSplit, WindowHeader } from "./window-header";

const AssistantPanel = definePanel(async () => (await import("./assistant-panel")).AssistantPanel);
const SettingsWorkspace = definePanel(
  async () => (await import("./settings-workspace")).SettingsWorkspace,
);

const SPLIT_HYSTERESIS_PX = 32;
const DRAG_LEAVE_GRACE_MS = 90;
const DOCUMENT_SPACE_ICONS: Partial<Record<DesktopSpaceKind, IconName>> = {
  ticket: "ticket",
  system: "system",
  wiki: "knowledge",
  settings: "settings",
  trash: "trash",
};

function sideFromPointer(event: DragEvent, current: "left" | "right" | null): "left" | "right" {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const mid = rect.left + rect.width / 2;
  if (current === "left") return event.clientX > mid + SPLIT_HYSTERESIS_PX ? "right" : "left";
  if (current === "right") return event.clientX < mid - SPLIT_HYSTERESIS_PX ? "left" : "right";
  return event.clientX < mid ? "left" : "right";
}

export function DesktopStage() {
  const { bootstrap, userProfile, onProfileSaved, refreshModelAvailability, permissions } =
    useDesktopSession();
  const { signals } = useDesktopProject();
  const { windowState, workspaces } = useDesktopLayout();
  const { conversationState, assistantPending, presentation } = useDesktopAssistant();
  const {
    controllers: { workspaceActions },
    commands: { runtimeNavigation, spaceActions, openWikiSpace },
    derived,
  } = useDesktopActions();
  const headerMenu = createContextMenu();
  const [dropSide, setDropSide] = createSignal<"left" | "right" | null>(null);
  const [dockDragActive, setDockDragActive] = createSignal(false);
  let dragLeaveTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDragLeaveTimer = () => {
    clearTimeout(dragLeaveTimer);
    dragLeaveTimer = undefined;
  };
  const resetDrag = () => {
    clearDragLeaveTimer();
    setDockDragActive(false);
    setDropSide(null);
  };

  onSettled(() => {
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("dragstart", (e) => hasDockDragType(e) && setDockDragActive(true), {
      capture: true,
      signal,
    });
    for (const [ev, cap] of [
      ["dragend", true],
      ["drop", false],
      ["blur", false],
      ["pointerdown", true],
    ] as const)
      window.addEventListener(ev, resetDrag, { capture: cap, signal });
    window.addEventListener(
      "pointermove",
      (e) => (dockDragActive() || dropSide()) && e.buttons === 0 && resetDrag(),
      { capture: true, signal },
    );
    return () => {
      controller.abort();
      clearDragLeaveTimer();
    };
  });

  const space = () => windowState.desktopSpace();
  const ticketRef = () => {
    const id = signals.detail()?.ticket.id ?? windowState.activeWorkspaceTab()?.ticketID;
    return id ? ticketReference(id) : t("desktop.ticket");
  };
  const sparseInterviewMode = createMemo(() => {
    const detail = signals.detail();
    const layoutState = windowState.layoutState();
    const chatVisible = layoutState.primary === "chat" || layoutState.secondary === "chat";
    if (space() !== "ticket" || !detail || !chatVisible) return false;
    const sameTicketChat = signals.assistantTicketID() === detail.ticket.id;
    if (!sameTicketChat) return false;
    const clarification = presentation.ticketClarificationAction();
    const entries = conversationState.current()?.entries ?? [];
    const hasInterviewTrace = entries.some(
      (e) =>
        e.kind === "question" ||
        (e.kind === "user-message" &&
          (e.payload?.["intent"] === "requirements-interview" ||
            e.payload?.["intent"] === "full-planning")),
    );
    const interviewActive = Boolean(
      clarification.question || (assistantPending() && hasInterviewTrace),
    );
    const activeProposal =
      detail.proposal?.base.version === detail.ticket.version ? detail.proposal : undefined;
    const retainedDraft = signals.ticketDrafts.get(detail.ticket.id);
    return isSparseInterviewMode({
      hasRevision: Boolean(presentation.latestRevision()),
      hasProposal: Boolean(activeProposal),
      hasChange: Boolean(presentation.selectedChange()),
      interviewActive,
      body: retainedDraft?.description ?? detail.ticket.description,
    });
  });
  const layout = createMemo(() =>
    resolvePaneLayout(windowState.layoutState(), space(), ticketRef(), sparseInterviewMode()),
  );
  const slotFor = (pane: SplitPaneSlot): "primary" | "secondary" | undefined =>
    layout().primary === pane ? "primary" : layout().secondary === pane ? "secondary" : undefined;
  const paneVisible = (pane: SplitPaneSlot): boolean => {
    const slot = slotFor(pane);
    return Boolean(
      slot &&
        (!layout().split ||
          !windowState.narrowViewport() ||
          windowState.narrowSplitPane() === slot),
    );
  };
  const canSwapSplit = () => isSplitSwappable(layout()) && !windowState.narrowViewport();

  function expandPane(slot: SplitPaneSlot) {
    if (slot === "board") {
      windowState.openSolo("board", { workspaceVisible: false });
      return spaceActions.openHome();
    }
    if (slot === "chat") return void spaceActions.openOrchestrator(false, { full: true });
    if (slot === "ide") {
      if (space() === "my-ide") return windowState.openSolo("ide");
      if (space() === "ticket" && presentation.selectedChange() && permissions.canDevelopProject())
        return void spaceActions.openTicketIDE(false);
      return void spaceActions.openPersonalIDE(false, null);
    }
    if (slot === "preview") {
      if (space() === "live-app") return windowState.openSolo("preview");
      if (
        space() === "ticket" &&
        presentation.selectedChange() &&
        runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
      )
        return void spaceActions.openTicketPreview(false, { solo: true });
      return void spaceActions.openLiveApp(false, null);
    }
    windowState.openSolo("document");
  }

  function closePane(slot: SplitPaneSlot) {
    if (slot === "chat") return windowState.closeChat();
    const cur = layout();
    const tab = slot === "document" ? windowState.activeWorkspaceTab() : undefined;
    const closable = tab && tab.view !== "ide" && tab.view !== "preview" ? tab : undefined;
    if (closable) workspaceActions.closeWorkspaceTab(closable.id);
    const remaining = !cur.split
      ? null
      : cur.primary === slot
        ? cur.secondary
        : cur.secondary === slot
          ? cur.primary
          : null;
    if (slot === "document" && remaining === "chat")
      windowState.openBeside("chat", "board", { workspaceVisible: false });
    else if (remaining) expandPane(remaining);
    else if (!closable) spaceActions.openHome();
  }

  function openHeaderContextMenu(event: MouseEvent, slot: SplitPaneSlot) {
    const items: ContextMenuItem[] = [
      ...(layout().split && canSwapSplit()
        ? [
            {
              kind: "action" as const,
              id: "swap",
              label: t("desktop.swapLeftRight"),
              onSelect: windowState.swapPanes,
            },
          ]
        : []),
      ...(layout().split
        ? [
            {
              kind: "action" as const,
              id: "expand",
              label: t("desktop.expandToFullWidth"),
              onSelect: () => expandPane(slot),
            },
            { kind: "separator" as const, id: "sep-close" },
          ]
        : []),
      {
        kind: "action",
        id: "close",
        label: t("desktop.closeWindow"),
        icon: "close",
        onSelect: () => closePane(slot),
      },
    ];
    headerMenu.open(event, t("desktop.windowActionsAria"), items);
  }

  const updateDragHover = (e: DragEvent, setEffect: boolean) => {
    if (!hasDockDragType(e) && !dockDragActive()) return;
    e.preventDefault();
    clearDragLeaveTimer();
    if (setEffect && e.dataTransfer) e.dataTransfer.dropEffect = "move";
    else setDockDragActive(true);
    setDropSide(sideFromPointer(e, dropSide()));
  };

  function handleDragLeave(e: DragEvent) {
    if (!hasDockDragType(e) && !dockDragActive()) return;
    const container = e.currentTarget as HTMLElement;
    const rel = e.relatedTarget as Node | null;
    if (rel && container.contains(rel)) return;
    const r = container.getBoundingClientRect();
    if (e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom)
      return;
    clearDragLeaveTimer();
    dragLeaveTimer = setTimeout(resetDrag, DRAG_LEAVE_GRACE_MS);
  }

  function positionExistingPane(slot: SplitPaneSlot, side: "left" | "right"): boolean {
    const cur = layout();
    if (!slotFor(slot)) return false;
    if (isSplitSwappable(cur)) {
      const plan = planSplitDrop(cur, slot, side);
      windowState.openBeside(plan.desiredLeft, plan.desiredRight);
    }
    return true;
  }

  async function handleDrop(e: DragEvent) {
    if (!hasDockDragType(e) && !dockDragActive()) return resetDrag();
    e.preventDefault();
    const side = sideFromPointer(e, dropSide());
    const before = layout();
    resetDrag();
    const payload = readDockDragPayload(e);
    if (!payload) return;
    if (payload.kind === "pane") return void positionExistingPane(payload.slot, side);

    const drop = async (
      slot: SplitPaneSlot,
      alreadyVisible: boolean,
      open: (companion: SplitPaneSlot | null, desiredLeft: SplitPaneSlot) => void | Promise<void>,
    ) => {
      if (alreadyVisible && positionExistingPane(slot, side)) return;
      const plan = planSplitDrop(before, slot, side);
      await open(plan.companion, plan.desiredLeft);
      windowState.openBeside(plan.desiredLeft, plan.desiredRight);
    };

    switch (payload.kind) {
      case "orchestrator":
        return drop("chat", true, (c) => spaceActions.openOrchestrator(true, { companion: c }));
      case "ide":
        return drop("ide", true, (c, l) => spaceActions.openPersonalIDE(true, c, l));
      case "preview":
        return drop("preview", true, (c, l) => spaceActions.openLiveApp(true, c, l));
      case "system":
        return drop("document", space() === "system", (c, l) =>
          derived.openSystemSpace(true, c, undefined, l),
        );
      case "wiki":
        return drop("document", space() === "wiki", (c, l) => openWikiSpace(true, c, l));
      case "ticket":
        return drop(
          "document",
          space() === "ticket" && windowState.activeWorkspaceTab()?.ticketID === payload.ticketID,
          (c, l) => derived.openTicketBeside(payload.ticketID, c, l),
        );
      case "draft":
        return drop(
          "document",
          space() === "ticket-draft" && windowState.activeWorkspaceTab()?.id === payload.tabID,
          (c, l) => derived.openDraftBeside(payload.tabID, c, l),
        );
    }
  }

  const documentTitle = () =>
    desktopSpaceLabel(space(), {
      ticketRef: ticketRef(),
      draftTitle:
        windowState.activeWorkspaceTab()?.view === "ticket-draft"
          ? windowState.activeWorkspaceTab()?.label
          : undefined,
    });
  const isBoardTransparent = () =>
    (layout().primary === "board" && (!layout().split || layout().secondary === "chat")) ||
    (layout().primary === "chat" && layout().secondary === "board");
  const studioWindowChrome = (): StudioWindowChrome => ({
    draggable: canSwapSplit(),
    onDragStart: (e) => writeDockDragPayload(e, { kind: "pane", slot: "document" }),
    onContextMenu: (e) => openHeaderContextMenu(e, "document"),
    onSwap: canSwapSplit() ? windowState.swapPanes : undefined,
    onClose: () => closePane("document"),
    closeLabel: t("desktop.closeWindow"),
  });

  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: Desktop stage acts as a drop target for drag-to-split tiles; keyboard users split via actions and shortcuts. */
    <div
      class="desktop-stage data-[dock-dragging=true]:[&_iframe]:pointer-events-none"
      data-space={space()}
      data-split={layout().split ? "true" : "false"}
      data-dock-dragging={dockDragActive() || dropSide() ? "true" : undefined}
      onDragEnter={(e) => updateDragHover(e, false)}
      onDragOver={(e) => updateDragHover(e, true)}
      onDragLeave={handleDragLeave}
      onDragEnd={resetDrag}
      onDrop={(e) => void handleDrop(e)}
    >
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
                    {t(zone === "left" ? "desktop.dropLeft" : "desktop.dropRight")}
                  </span>
                </div>
              )}
            </For>
          </div>
        )}
      </Show>

      <TiledDesktopSplit
        split={layout().split}
        narrow={windowState.narrowViewport()}
        defaultRatio={layout().defaultRatio}
        primaryLabel={layout().primaryLabel}
        secondaryLabel={layout().secondaryLabel}
        activeNarrowPane={windowState.narrowSplitPane()}
        onNarrowPaneChange={windowState.setNarrowSplitPane}
        ratioKey={`${space()}:${layout().primary}:${layout().secondary ?? ""}${sparseInterviewMode() ? ":interview" : ""}`}
      >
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
              title={t("desktop.home")}
              split={canSwapSplit()}
              draggable={canSwapSplit()}
              onSwap={canSwapSplit() ? windowState.swapPanes : undefined}
              onClose={() => closePane("board")}
              closeLabel={t("desktop.closeHomePane")}
              onContextMenu={(e) => openHeaderContextMenu(e, "board")}
            />
          </Show>
          <PaneBoundary>
            <ProjectBoard visible={paneVisible("board")} />
          </PaneBoundary>
        </div>

        <section
          ref={(el) => {
            windowState.refs.workspaceElement = el;
          }}
          class={`tiled-split-pane workspace-window workspace-window-${windowState.workspaceView() ?? "minimized"}`}
          data-slot={slotFor("document")}
          aria-label={documentTitle()}
          hidden={!paneVisible("document")}
          inert={!paneVisible("document")}
        >
          <Show
            when={
              windowState.workspaceView() !== "system" &&
              !(windowState.workspaceView() === "ticket" && signals.detail())
            }
          >
            <WindowHeader
              slot="document"
              icon={DOCUMENT_SPACE_ICONS[space()] ?? "ticket"}
              title={documentTitle()}
              split={layout().split && !windowState.narrowViewport()}
              draggable={canSwapSplit()}
              onSwap={canSwapSplit() ? windowState.swapPanes : undefined}
              onClose={() => closePane("document")}
              closeLabel={t(space() === "ticket" ? "desktop.closeTicket" : "desktop.closeWindow")}
              onContextMenu={(e) => openHeaderContextMenu(e, "document")}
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
                        developer={permissions.canDevelopSettingsProject(tab().settingsProject?.id)}
                      />
                    </PaneBoundary>
                  </div>
                );
              }}
            </For>
          </div>
        </section>

        <DesktopRuntimePanes
          slotFor={slotFor}
          paneVisible={paneVisible}
          isSplit={canSwapSplit}
          onClosePane={closePane}
          onHeaderContextMenu={openHeaderContextMenu}
        />

        <section
          class={[
            "tiled-split-pane stage-pane-chat",
            !layout().split ? "is-full-chat" : "is-ticket-chat",
          ]}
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
                onHeaderContextMenu={(e) => openHeaderContextMenu(e, "chat")}
              />
            </PaneBoundary>
          </Show>
        </section>
      </TiledDesktopSplit>

      <ContextMenuPopover state={headerMenu.state} onClose={headerMenu.close} />
    </div>
  );
}
