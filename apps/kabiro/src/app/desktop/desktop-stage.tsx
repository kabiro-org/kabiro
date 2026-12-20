import { Outlet, useRouter } from "@tanstack/solid-router";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { readPersonalTicketDraft, type Ticket } from "../../coding/change/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import type { WorkspaceView } from "../../shared/workspace-tabs";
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
  StudioWindowChromeContext,
  useDesktopAssistant,
  useDesktopShell,
  useStudioWindowChrome,
} from "./desktop-space-state";
import { ProjectBoard } from "./project-board";
import { readDockDragPayload, writeDockDragPayload } from "./top-dock";
import { TiledDesktopSplit, WindowHeader } from "./window-header";

const AssistantPanel = definePanel(async () => (await import("./assistant-panel")).AssistantPanel);
const EpicProposalPanel = definePanel(
  async () =>
    (await import("../../planning/tickets/epic-proposal-workspace")).EpicProposalWorkspace,
);
const TicketDraftPanel = definePanel(
  async () => (await import("../../planning/tickets/ticket-draft-workspace")).TicketDraftWorkspace,
);
const TrashPanel = definePanel(
  async () => (await import("../../planning/tickets/trash-workspace")).TrashWorkspace,
);

const EPHEMERAL_VIEWS = new Set<WorkspaceView>(["epic-proposal", "ticket-draft", "trash"]);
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
  if (current === "left") return event.clientX > mid + 32 ? "right" : "left";
  if (current === "right") return event.clientX < mid - 32 ? "left" : "right";
  return event.clientX < mid ? "left" : "right";
}

function hasRouterContext(): boolean {
  try {
    return Boolean(useRouter({ warn: false }));
  } catch {
    return false;
  }
}

function DocumentWindowPanels() {
  const {
    bootstrap,
    permissions,
    store,
    personalDrafts,
    planning,
    trashTickets,
    workspaces,
    windowState,
    pending,
    controllers: { workspaceActions },
    commands: { projectCommands, ticketCommands, conversationCommands },
  } = useDesktopShell();
  const windowChrome = useStudioWindowChrome();

  return (
    <Switch>
      <Match
        when={
          windowState.workspaceView() === "epic-proposal" &&
          windowState.activeWorkspaceTab()?.proposalID
        }
      >
        {(proposalID) => (
          <Show when={proposalID()} keyed>
            {(id) => (
              <Show when={store.epicProposals[id]}>
                {(proposal) => (
                  <EpicProposalPanel
                    windowChrome={windowChrome()}
                    initial={proposal()}
                    storageKey={`epic-proposal:${bootstrap.session.user.id}:${id}`}
                    pending={pending()}
                    onConfirm={(value) => ticketCommands.confirmEpicWork(id, value)}
                  />
                )}
              </Show>
            )}
          </Show>
        )}
      </Match>
      <Match when={windowState.workspaceView() === "ticket-draft"}>
        <Show
          when={(() => {
            const pid = store.selectedProjectID;
            if (!pid) return undefined;
            const active = windowState.activeWorkspaceTab();
            return active?.view === "ticket-draft" ? active.id : `ticket-draft:${pid}`;
          })()}
          keyed
        >
          {(tabID) => {
            const projectID = store.selectedProjectID ?? "";
            const storageKey = tabID.replace(
              /^ticket-draft:/,
              `ticket-draft:${bootstrap.session.user.id}:`,
            );
            return (
              <TicketDraftPanel
                windowChrome={windowChrome()}
                storageKey={storageKey}
                initial={personalDrafts.get(tabID) ?? readPersonalTicketDraft(storageKey)}
                pending={pending()}
                onCreate={async (draft, mode) => {
                  const ok = await projectCommands.publishTicketDraft(
                    draft,
                    mode === "refine" ? "ready" : "inbox",
                    projectID,
                    tabID,
                  );
                  if (ok && mode === "refine") {
                    void conversationCommands.beginRequirementsInterview(
                      permissions.canDevelopProject() ? "full-planning" : "requirements-interview",
                      draft.id,
                    );
                  }
                  return ok;
                }}
                onChange={(draft) => {
                  personalDrafts.set(tabID, draft);
                  workspaces.update(
                    {
                      id: tabID,
                      view: "ticket-draft",
                      label: draft.title || t("common.newTicket"),
                    },
                    projectID,
                  );
                }}
              />
            );
          }}
        </Show>
      </Match>
      <Match when={windowState.workspaceView() === "trash"}>
        <TrashPanel
          tickets={
            (trashTickets.data() as Ticket[] | undefined)?.slice(0, planning.trashLimit()) ?? []
          }
          loading={trashTickets.loading()}
          error={trashTickets.error()?.message}
          onRetry={() => trashTickets.retry()}
          pending={pending()}
          onOpen={workspaceActions.selectTicket}
          onRestore={(id) => void ticketCommands.ticketTrashCommand(id, "restore")}
          hasMore={(trashTickets.data()?.length ?? 0) > planning.trashLimit()}
          onShowMore={() => planning.setTrashLimit((limit) => limit + 50)}
        />
      </Match>
    </Switch>
  );
}

export function DesktopStage() {
  const {
    permissions,
    detail,
    ticketDrafts,
    windowState,
    controllers: { workspaceActions },
    commands: { runtimeNavigation, spaceActions, openWikiSpace },
    derived,
  } = useDesktopShell();
  const { presentation } = useDesktopAssistant();
  const routed = hasRouterContext();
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
    const id = detail()?.ticket.id ?? windowState.activeWorkspaceTab()?.ticketID;
    return id ? ticketReference(id) : t("desktop.ticket");
  };
  const sparseInterviewMode = createMemo(() => {
    const curDetail = detail();
    if (space() !== "ticket" || !curDetail) return false;
    return isSparseInterviewMode({
      hasRevision: Boolean(presentation.latestRevision()),
      hasProposal: curDetail.proposal?.base.version === curDetail.ticket.version,
      hasChange: Boolean(presentation.selectedChange()),
      interviewActive: presentation.isInterviewActive(curDetail.ticket.id),
      body: ticketDrafts.get(curDetail.ticket.id)?.description ?? curDetail.ticket.description,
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
    if (slot === "ide")
      return space() === "my-ide"
        ? windowState.openSolo("ide")
        : space() === "ticket" && presentation.selectedChange() && permissions.canDevelopProject()
          ? void spaceActions.openTicketIDE(false)
          : void spaceActions.openPersonalIDE(false, null);
    if (slot === "preview")
      return space() === "live-app"
        ? windowState.openSolo("preview")
        : space() === "ticket" &&
            presentation.selectedChange() &&
            runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
          ? void spaceActions.openTicketPreview(false, { solo: true })
          : void spaceActions.openLiveApp(false, null);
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
    dragLeaveTimer = setTimeout(resetDrag, 90);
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
    const [side, before] = [sideFromPointer(e, dropSide()), layout()];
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
  const headerHandlers = (slot: SplitPaneSlot) => ({
    slot,
    draggable: canSwapSplit(),
    onSwap: canSwapSplit() ? windowState.swapPanes : undefined,
    onClose: () => closePane(slot),
    onContextMenu: (e: MouseEvent) => openHeaderContextMenu(e, slot),
  });
  const showingEphemeral = () => {
    const view = windowState.workspaceView();
    return Boolean(view && EPHEMERAL_VIEWS.has(view));
  };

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
                  <span class="stage-drop-pill glass-popover glass-lift rounded-pill border-glass-border-strong px-4 py-2 font-sans text-sm font-semibold leading-[1.2] text-ink group-data-[active=true]/drop:scale-[1.04] group-data-[active=true]/drop:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] group-data-[active=true]/drop:bg-river-deep group-data-[active=true]/drop:[background-image:var(--material-primary-sheen)] group-data-[active=true]/drop:text-ink-inverse group-data-[active=true]/drop:shadow-primary">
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
              {...headerHandlers("board")}
              icon="home"
              title={t("desktop.home")}
              split={canSwapSplit()}
              closeLabel={t("desktop.closeHomePane")}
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
              windowState.workspaceView() !== "knowledge" &&
              windowState.workspaceView() !== "ticket-draft" &&
              windowState.workspaceView() !== "epic-proposal" &&
              !(windowState.workspaceView() === "ticket" && detail())
            }
          >
            <WindowHeader
              {...headerHandlers("document")}
              icon={DOCUMENT_SPACE_ICONS[space()] ?? "ticket"}
              title={documentTitle()}
              split={layout().split && !windowState.narrowViewport()}
              closeLabel={t(space() === "ticket" ? "desktop.closeTicket" : "desktop.closeWindow")}
            />
          </Show>
          <StudioWindowChromeContext value={studioWindowChrome}>
            <div class="workspace-view-body" id="workspace-view-panel" tabindex="-1">
              <PaneBoundary
                loadingOn={windowState.activeWorkspaceTab()?.id}
                loading={
                  <p class="muted" role="status">
                    {t("desktop.openingWorkspace")}
                  </p>
                }
              >
                <Show
                  when={showingEphemeral()}
                  fallback={
                    <Show when={routed}>
                      <Outlet />
                    </Show>
                  }
                >
                  <DocumentWindowPanels />
                </Show>
              </PaneBoundary>
            </div>
          </StudioWindowChromeContext>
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
