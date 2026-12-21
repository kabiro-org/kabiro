import { Outlet, useRouter } from "@tanstack/solid-router";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import { readPersonalTicketDraft, type Ticket } from "../../planning/tickets/contracts";
import { getPlanningTrash } from "../../platform/server-functions/planning";
import { plainErrorFor } from "../../shared/command-error";
import type { WorkspaceView } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { createAsyncRead } from "../realtime/reads";
import { definePanel, PaneBoundary } from "../ui/feedback";
import type { IconName } from "../ui/icon";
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

function TrashView() {
  const {
    selectedProjectID,
    planning,
    pending,
    workspaceActions,
    commands: { ticketCommands },
  } = useDesktopShell();
  const trashQuery = createAsyncRead({
    scope: () => {
      const projectId = selectedProjectID();
      return projectId ? { projectId, limit: planning.trashLimit() + 1 } : undefined;
    },
    readSource: (tr) => ({ projectId: tr.projectId, scope: "planning", resourceId: tr.projectId }),
    fetch: (tr, signal) => getPlanningTrash({ ...(signal ? { signal } : {}), data: tr }),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  return (
    <TrashPanel
      tickets={
        (trashQuery.data()?.tickets as Ticket[] | undefined)?.slice(0, planning.trashLimit()) ?? []
      }
      loading={trashQuery.loading()}
      error={trashQuery.error() || undefined}
      onRetry={() => void trashQuery.reload()}
      pending={pending()}
      onOpen={workspaceActions.selectTicket}
      onRestore={(id) => void ticketCommands.ticketTrashCommand(id, "restore")}
      hasMore={(trashQuery.data()?.tickets.length ?? 0) > planning.trashLimit()}
      onShowMore={() => planning.setTrashLimit((l) => l + 50)}
    />
  );
}

function DocumentWindowPanels() {
  const {
    bootstrap,
    permissions,
    store,
    selectedProjectID,
    personalDrafts,
    workspaces,
    windowState,
    pending,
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
            const pid = selectedProjectID();
            if (!pid) return undefined;
            const active = windowState.activeWorkspaceTab();
            return active?.view === "ticket-draft" ? active.id : `ticket-draft:${pid}`;
          })()}
          keyed
        >
          {(tabID) => {
            const projectID = selectedProjectID() ?? "";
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
                  if (ok && mode === "refine")
                    void conversationCommands.beginRequirementsInterview(
                      permissions.canDevelopProject() ? "full-planning" : "requirements-interview",
                      draft.id,
                    );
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
        <TrashView />
      </Match>
    </Switch>
  );
}

export function DesktopStage() {
  const shell = useDesktopShell();
  const {
    permissions,
    selectedTicketID,
    detail,
    ticketDrafts,
    studio,
    windowState,
    workspaceActions,
    presentation,
    commands: { runtimeNavigation, spaceActions, openWikiSpace },
  } = shell;
  let routed = false;
  try {
    routed = Boolean(useRouter({ warn: false }));
  } catch {}
  const [dropSide, setDropSide] = createSignal<"left" | "right" | null>(null);
  const [dockDragActive, setDockDragActive] = createSignal(false);
  let dragLeaveTimer: ReturnType<typeof setTimeout> | undefined;
  const resetDrag = () => {
    clearTimeout(dragLeaveTimer);
    dragLeaveTimer = undefined;
    setDockDragActive(false);
    setDropSide(null);
  };

  onSettled(() => {
    const ac = new AbortController();
    const { signal } = ac;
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
      ac.abort();
      clearTimeout(dragLeaveTimer);
    };
  });

  const space = () => windowState.desktopSpace();
  const ticketRef = () => {
    const id = detail()?.ticket.id ?? selectedTicketID();
    return id ? ticketReference(id) : t("desktop.ticket");
  };
  const sparseInterviewMode = createMemo(() => {
    const cur = detail();
    return space() === "ticket" && cur
      ? isSparseInterviewMode({
          hasRevision: Boolean(presentation.latestRevision()),
          hasProposal: cur.proposal?.base.version === cur.ticket.version,
          hasChange: Boolean(presentation.selectedChange()),
          interviewActive: presentation.isInterviewActive(cur.ticket.id),
          body: ticketDrafts.get(cur.ticket.id)?.description ?? cur.ticket.description,
        })
      : false;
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
      return workspaceActions.openBoard();
    }
    if (slot === "chat") return void spaceActions.openOrchestrator(false, { full: true });
    if (slot === "ide")
      return space() === "my-ide"
        ? windowState.openSolo("ide")
        : space() === "ticket" && presentation.selectedChange() && permissions.canDevelopProject()
          ? void spaceActions.openTicketIDE(false)
          : void spaceActions.openPersonalIDE(false);
    if (slot === "preview")
      return space() === "live-app"
        ? windowState.openSolo("preview")
        : space() === "ticket" &&
            presentation.selectedChange() &&
            runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
          ? void spaceActions.openTicketPreview(false, { solo: true })
          : void spaceActions.openLiveApp(false, { solo: true });
    windowState.openSolo("document");
  }

  function closeDocumentTab(hasSibling: boolean): { closedEphemeral: boolean; wasRouted: boolean } {
    const tab = windowState.activeWorkspaceTab();
    if (tab && tab.view !== "ide" && tab.view !== "preview") {
      if (hasSibling) shell.workspaces.close(tab.id);
      else workspaceActions.closeWorkspaceTab(tab.id);
      return { closedEphemeral: true, wasRouted: false };
    }
    const view = windowState.workspaceView();
    const wasRouted =
      view === "ticket" || view === "knowledge" || view === "system" || view === "settings";
    const tid = view === "ticket" ? selectedTicketID() : undefined;
    if (tid) {
      const pid = shell.selectedProjectID();
      if (pid) shell.removeRecentTicket(pid, tid);
    }
    return { closedEphemeral: false, wasRouted };
  }

  const siblingPane = (slot: SplitPaneSlot): SplitPaneSlot | null => {
    const cur = layout();
    if (!cur.split) return null;
    if (cur.primary === slot) return cur.secondary;
    return cur.secondary === slot ? cur.primary : null;
  };

  function closePane(slot: SplitPaneSlot) {
    if (slot === "chat") return windowState.closeChat();
    const remaining = siblingPane(slot);
    const doc = slot === "document" ? closeDocumentTab(Boolean(remaining)) : undefined;
    const pid = shell.selectedProjectID();
    const home = pid ? ({ view: "project", projectID: pid } as const) : ({ view: "home" } as const);
    if (slot === "document" && remaining === "chat") {
      windowState.openBeside("chat", "board", { workspaceVisible: false });
      if (doc?.wasRouted) void shell.navigateTo(home);
      return;
    }
    if (remaining) {
      expandPane(remaining);
      if (doc?.wasRouted) {
        if (remaining === "ide" || remaining === "preview") windowState.preserveEphemeralOnce();
        void shell.navigateTo(home, true);
      }
      return;
    }
    if (!doc?.closedEphemeral) workspaceActions.openBoard();
  }

  const updateDragHover = (e: DragEvent, setEffect: boolean) => {
    if (!hasDockDragType(e) && !dockDragActive()) return;
    e.preventDefault();
    clearTimeout(dragLeaveTimer);
    if (setEffect && e.dataTransfer) e.dataTransfer.dropEffect = "move";
    else setDockDragActive(true);
    setDropSide(sideFromPointer(e, dropSide()));
  };

  function handleDragLeave(e: DragEvent) {
    if (!hasDockDragType(e) && !dockDragActive()) return;
    const el = e.currentTarget as HTMLElement;
    if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
    const r = el.getBoundingClientRect();
    if (e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom)
      return;
    clearTimeout(dragLeaveTimer);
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
      open: () => void | Promise<void>,
    ) => {
      if (alreadyVisible && positionExistingPane(slot, side)) return;
      const plan = planSplitDrop(before, slot, side);
      const pending = open();
      if (pending instanceof Promise) await pending;
      windowState.openBeside(plan.desiredLeft, plan.desiredRight);
    };
    switch (payload.kind) {
      case "orchestrator":
        return drop("chat", true, () => spaceActions.openOrchestrator(true));
      case "ide":
        return drop("ide", true, () => spaceActions.openPersonalIDE(false));
      case "preview":
        return drop("preview", true, () => spaceActions.openLiveApp(false));
      case "system":
        return drop("document", space() === "system", () => shell.openSystemSpace(false));
      case "wiki":
        return drop("document", space() === "wiki", () => openWikiSpace(false));
      case "ticket":
        return drop(
          "document",
          space() === "ticket" && selectedTicketID() === payload.ticketID,
          () => workspaceActions.selectTicket(payload.ticketID),
        );
      case "draft":
        return drop(
          "document",
          space() === "ticket-draft" && windowState.activeWorkspaceTab()?.id === payload.tabID,
          () => {
            const tab = shell.workspaces
              .tabs()
              .find((c) => c.view === "ticket-draft" && c.id === payload.tabID);
            if (tab) workspaceActions.activateWorkspaceTab(tab);
          },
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
    onSwap: canSwapSplit() ? windowState.swapPanes : undefined,
    onClose: () => closePane("document"),
    closeLabel: t("desktop.closeWindow"),
  });
  const headerHandlers = (slot: SplitPaneSlot) => ({
    slot,
    draggable: canSwapSplit(),
    onSwap: canSwapSplit() ? windowState.swapPanes : undefined,
    onClose: () => closePane(slot),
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
          class={`tiled-split-pane workspace-window workspace-window-${windowState.workspaceView() ?? "minimized"}`}
          data-slot={slotFor("document")}
          aria-label={documentTitle()}
          hidden={!paneVisible("document")}
          inert={!paneVisible("document")}
        >
          <Show
            when={
              !["system", "knowledge", "ticket-draft", "epic-proposal"].includes(
                windowState.workspaceView() ?? "",
              ) && !(windowState.workspaceView() === "ticket" && detail())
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
                loadingOn={
                  windowState.activeWorkspaceTab()?.id ??
                  `${windowState.workspaceView() ?? ""}:${selectedTicketID() ?? ""}`
                }
                loading={
                  <p class="muted" role="status">
                    {t("desktop.openingWorkspace")}
                  </p>
                }
              >
                <Show
                  when={(() => {
                    const v = windowState.workspaceView();
                    return Boolean(v && EPHEMERAL_VIEWS.has(v));
                  })()}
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
              Boolean(studio.activeStudioFocus())
            }
          >
            <PaneBoundary>
              <AssistantPanel
                split={layout().split && !windowState.narrowViewport()}
                onExpand={() => expandPane("chat")}
                onReturnToStage={() => void spaceActions.openOrchestrator(true)}
                onCloseWindow={() => closePane("chat")}
              />
            </PaneBoundary>
          </Show>
        </section>
      </TiledDesktopSplit>
    </div>
  );
}
