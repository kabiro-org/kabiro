import { Outlet } from "@tanstack/solid-router";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import { readPersonalTicketDraft, type Ticket } from "../../planning/tickets/contracts";
import { rpc } from "../../platform/rpc/client";
import { plainErrorFor } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createAsyncRead } from "../realtime/reads";
import { definePanel, PaneBoundary } from "../ui/feedback";
import type { IconName } from "../ui/icon";
import type { StudioWindowChrome } from "../ui/workspace-chrome";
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
import { hasDockDragType, readDockDragPayload, writeDockDragPayload } from "./top-dock";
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

const EPHEMERAL_VIEWS = new Set<DesktopSpaceKind>(["epic-proposal", "ticket-draft", "trash"]);
const DOCUMENT_SPACE_ICONS: Partial<Record<DesktopSpaceKind, IconName>> = {
  ticket: "ticket",
  system: "system",
  knowledge: "knowledge",
  settings: "settings",
  trash: "trash",
};

const sideFromPointer = (event: DragEvent, current: "left" | "right" | null): "left" | "right" => {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const mid = rect.left + rect.width / 2;
  if (current === "left") return event.clientX > mid + 32 ? "right" : "left";
  if (current === "right") return event.clientX < mid - 32 ? "left" : "right";
  return event.clientX < mid ? "left" : "right";
};

function TrashView() {
  const s = useDesktopShell();
  const trashQuery = createAsyncRead({
    scope: () => {
      const projectId = s.selectedProjectID();
      return projectId ? { projectId, limit: s.planning.trashLimit() + 1 } : undefined;
    },
    readSource: (tr) => ({ projectId: tr.projectId, scope: "planning", resourceId: tr.projectId }),
    fetch: (tr, signal) => rpc.getPlanningTrash(tr, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  return (
    <TrashPanel
      tickets={
        (trashQuery.data()?.tickets as Ticket[] | undefined)?.slice(0, s.planning.trashLimit()) ??
        []
      }
      loading={trashQuery.loading()}
      error={trashQuery.error() || undefined}
      onRetry={() => void trashQuery.reload()}
      pending={s.pending()}
      onOpen={s.nav.selectTicket}
      onRestore={(id) => void s.commands.ticket.ticketTrashCommand(id, "restore")}
      hasMore={(trashQuery.data()?.tickets.length ?? 0) > s.planning.trashLimit()}
      onShowMore={() => s.planning.setTrashLimit((l) => l + 50)}
    />
  );
}

function DocumentWindowPanels() {
  const s = useDesktopShell();
  const windowChrome = useStudioWindowChrome();
  const active = () => s.windowState.activeEphemeral();
  const draftTabID = () => {
    const pid = s.selectedProjectID();
    const cur = active();
    return pid ? (cur?.view === "ticket-draft" ? cur.id : `ticket-draft:${pid}`) : undefined;
  };
  return (
    <Switch>
      <Match
        when={
          active()?.view === "epic-proposal"
            ? (active() as { proposalID: string }).proposalID
            : undefined
        }
      >
        {(proposalID) => (
          <Show when={proposalID()} keyed>
            {(id) => (
              <Show when={s.store.epicProposals[id]}>
                {(proposal) => (
                  <EpicProposalPanel
                    windowChrome={windowChrome()}
                    initial={proposal()}
                    storageKey={`epic-proposal:${s.bootstrap.session.user.id}:${id}`}
                    pending={s.pending()}
                    onConfirm={(value) => s.commands.ticket.confirmEpicWork(id, value)}
                  />
                )}
              </Show>
            )}
          </Show>
        )}
      </Match>
      <Match when={s.windowState.desktopSpace() === "ticket-draft"}>
        <Show when={draftTabID()} keyed>
          {(tabID) => {
            const projectID = s.selectedProjectID() ?? "";
            const storageKey = tabID.replace(
              /^ticket-draft:/,
              `ticket-draft:${s.bootstrap.session.user.id}:`,
            );
            return (
              <TicketDraftPanel
                windowChrome={windowChrome()}
                storageKey={storageKey}
                initial={s.personalDrafts.get(tabID) ?? readPersonalTicketDraft(storageKey)}
                pending={s.pending()}
                onCreate={(draft) =>
                  s.commands.project.publishTicketDraft(draft, "ready", projectID, tabID)
                }
                onChange={(draft) => {
                  s.personalDrafts.set(tabID, draft);
                  s.panes.updateDraftLabel(tabID, draft.title || t("common.newTicket"), projectID);
                }}
              />
            );
          }}
        </Show>
      </Match>
      <Match when={s.windowState.desktopSpace() === "trash"}>
        <TrashView />
      </Match>
    </Switch>
  );
}

export function DesktopStage(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const s = useDesktopShell();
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

  const space = () => s.windowState.desktopSpace();
  const ticketRef = () => {
    const id = s.detail()?.ticket.id ?? s.selectedTicketID();
    return id ? ticketReference(id) : t("desktop.ticket");
  };
  const sparseInterviewMode = createMemo(() => {
    const cur = s.detail();
    return space() === "ticket" && cur
      ? isSparseInterviewMode({
          hasRequirement: Boolean(cur.requirement),
          hasChange: Boolean(s.presentation.selectedChange()),
          interviewActive: s.presentation.isInterviewActive(cur.ticket.id),
          body: s.ticketDrafts.get(cur.ticket.id)?.description ?? cur.ticket.description,
        })
      : false;
  });
  const layout = createMemo(() =>
    resolvePaneLayout(s.windowState.layoutState(), space(), ticketRef(), sparseInterviewMode()),
  );
  const slotFor = (pane: SplitPaneSlot): "primary" | "secondary" | undefined =>
    layout().primary === pane ? "primary" : layout().secondary === pane ? "secondary" : undefined;
  const paneVisible = (pane: SplitPaneSlot) => {
    const slot = slotFor(pane);
    return Boolean(
      slot &&
        (!layout().split ||
          !s.windowState.narrowViewport() ||
          s.windowState.narrowSplitPane() === slot),
    );
  };
  const canSwapSplit = () => isSplitSwappable(layout()) && !s.windowState.narrowViewport();

  function expandPane(slot: SplitPaneSlot) {
    if (slot === "board") {
      s.windowState.openSolo("board", { workspaceVisible: false });
      return s.nav.openBoard();
    }
    if (slot === "chat") return void s.commands.space.openOrchestrator(false, { full: true });
    if (slot === "ide")
      return space() === "ide"
        ? s.windowState.openSolo("ide")
        : space() === "ticket" &&
            s.presentation.selectedChange() &&
            s.permissions.canDevelopProject()
          ? void s.commands.space.openTicketIDE(false)
          : void s.commands.space.openPersonalIDE(false);
    if (slot === "preview")
      return space() === "preview"
        ? s.windowState.openSolo("preview")
        : space() === "ticket" &&
            s.presentation.selectedChange() &&
            s.commands.runtime.ticketPreviewTarget(s.presentation.selectedChange()?.id)
          ? void s.commands.space.openTicketPreview(false, { solo: true })
          : void s.commands.space.openLiveApp(false, { solo: true });
    s.windowState.openSolo("document");
  }

  const closeDocTab = (hasSibling: boolean) => {
    const active = s.windowState.activeEphemeral();
    if (active && active.view !== "ide" && active.view !== "preview") {
      s.nav.closeEphemeral(active.id, !hasSibling);
      return { closedEphemeral: true, wasRouted: false };
    }
    const view = space();
    const [tid, pid] = [
      view === "ticket" ? s.selectedTicketID() : undefined,
      s.selectedProjectID(),
    ];
    if (tid && pid) s.removeRecentTicket(pid, tid);
    return {
      closedEphemeral: false,
      wasRouted:
        view === "ticket" || view === "knowledge" || view === "system" || view === "settings",
    };
  };

  const siblingOf = (slot: SplitPaneSlot) => {
    const cur = layout();
    return !cur.split
      ? null
      : cur.primary === slot
        ? cur.secondary
        : cur.secondary === slot
          ? cur.primary
          : null;
  };

  function closePane(slot: SplitPaneSlot) {
    if (slot === "chat") return s.windowState.closeChat();
    const remaining = siblingOf(slot);
    const doc = slot === "document" ? closeDocTab(Boolean(remaining)) : undefined;
    const pid = s.selectedProjectID();
    const home = pid ? ({ view: "project", projectID: pid } as const) : ({ view: "home" } as const);
    if (slot === "document" && remaining === "chat") {
      s.windowState.openBeside("chat", "board", { workspaceVisible: false });
      if (doc?.wasRouted) void s.nav.navigateTo(home);
    } else if (remaining) {
      expandPane(remaining);
      if (doc?.wasRouted) void s.nav.navigateTo(home, true);
    } else if (!doc?.closedEphemeral) s.nav.openBoard();
  }

  const updateDragHover = (e: DragEvent, setEffect: boolean) => {
    if (!hasDockDragType(e) && !dockDragActive()) return;
    e.preventDefault();
    clearTimeout(dragLeaveTimer);
    if (setEffect && e.dataTransfer) e.dataTransfer.dropEffect = "move";
    else setDockDragActive(true);
    setDropSide(sideFromPointer(e, dropSide()));
  };
  const positionExistingPane = (slot: SplitPaneSlot, side: "left" | "right"): boolean => {
    const cur = layout();
    if (!slotFor(slot)) return false;
    if (isSplitSwappable(cur)) {
      const plan = planSplitDrop(cur, slot, side);
      s.windowState.openBeside(plan.desiredLeft, plan.desiredRight);
    }
    return true;
  };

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
      await open();
      s.windowState.openBeside(plan.desiredLeft, plan.desiredRight, {
        ...(slot !== "board" ? { workspaceVisible: true } : {}),
      });
    };
    const active = s.windowState.activeEphemeral();
    const actions: Record<Exclude<typeof payload.kind, "pane">, () => Promise<void>> = {
      orchestrator: () => drop("chat", true, () => s.commands.space.openOrchestrator(true)),
      ide: () => drop("ide", true, () => s.commands.space.openPersonalIDE(false)),
      preview: () => drop("preview", true, () => s.commands.space.openLiveApp(false)),
      system: () => drop("document", space() === "system", () => s.nav.openSystemSpace(false)),
      wiki: () => drop("document", space() === "knowledge", () => s.nav.openWikiSpace(false)),
      ticket: () => {
        const tid = (payload as { kind: "ticket"; ticketID: string }).ticketID;
        return drop("document", space() === "ticket" && s.selectedTicketID() === tid, () =>
          s.nav.selectTicket(tid),
        );
      },
      draft: () => {
        const tabID = (payload as { kind: "draft"; tabID: string }).tabID;
        return drop(
          "document",
          space() === "ticket-draft" && active?.view === "ticket-draft" && active.id === tabID,
          () => {
            const draft = s.panes.drafts().find((d) => d.id === tabID);
            if (draft)
              s.nav.openEphemeral({ view: "ticket-draft", id: draft.id, label: draft.label });
          },
        );
      },
    };
    await actions[payload.kind]();
  }

  const documentTitle = () => {
    const active = s.windowState.activeEphemeral();
    return desktopSpaceLabel(space(), {
      ticketRef: ticketRef(),
      draftTitle: active?.view === "ticket-draft" ? active.label : undefined,
    });
  };
  const isBoardTransparent = () =>
    (layout().primary === "board" && (!layout().split || layout().secondary === "chat")) ||
    (layout().primary === "chat" && layout().secondary === "board");
  const studioWindowChrome = (): StudioWindowChrome => ({
    draggable: canSwapSplit(),
    onDragStart: (e) => writeDockDragPayload(e, { kind: "pane", slot: "document" }),
    onSwap: canSwapSplit() ? s.windowState.swapPanes : undefined,
    onClose: () => closePane("document"),
    closeLabel: t("desktop.closeWindow"),
  });
  const headerHandlers = (slot: SplitPaneSlot) => ({
    slot,
    draggable: canSwapSplit(),
    onSwap: canSwapSplit() ? s.windowState.swapPanes : undefined,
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
      onDragLeave={(e) => {
        if (!hasDockDragType(e) && !dockDragActive()) return;
        const el = e.currentTarget as HTMLElement;
        if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
        const r = el.getBoundingClientRect();
        if (e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom)
          return;
        clearTimeout(dragLeaveTimer);
        dragLeaveTimer = setTimeout(resetDrag, 90);
      }}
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
        narrow={s.windowState.narrowViewport()}
        defaultRatio={layout().defaultRatio}
        primaryLabel={layout().primaryLabel}
        secondaryLabel={layout().secondaryLabel}
        activeNarrowPane={s.windowState.narrowSplitPane()}
        onNarrowPaneChange={s.windowState.setNarrowSplitPane}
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
          class={`tiled-split-pane workspace-window workspace-window-${space() === "board" ? "minimized" : space()}`}
          data-slot={slotFor("document")}
          aria-label={documentTitle()}
          hidden={!paneVisible("document")}
          inert={!paneVisible("document")}
        >
          <Show
            when={
              !["system", "knowledge", "ticket-draft", "epic-proposal"].includes(space()) &&
              !(space() === "ticket" && s.detail())
            }
          >
            <WindowHeader
              {...headerHandlers("document")}
              icon={DOCUMENT_SPACE_ICONS[space()] ?? "ticket"}
              title={documentTitle()}
              split={layout().split && !s.windowState.narrowViewport()}
              closeLabel={t(space() === "ticket" ? "desktop.closeTicket" : "desktop.closeWindow")}
            />
          </Show>
          <StudioWindowChromeContext value={studioWindowChrome}>
            <div class="workspace-view-body" id="workspace-view-panel" tabindex="-1">
              <PaneBoundary
                loadingOn={(() => {
                  const active = s.windowState.activeEphemeral();
                  return (
                    (active && "id" in active ? active.id : undefined) ??
                    `${space() === "board" ? "" : space()}:${s.selectedTicketID() ?? ""}`
                  );
                })()}
                loading={
                  <p class="muted" role="status">
                    {t("desktop.openingWorkspace")}
                  </p>
                }
              >
                <Show when={EPHEMERAL_VIEWS.has(space())} fallback={<Outlet />}>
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
            "tiled-split-pane stage-pane-chat bg-chrome [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-popover)] shadow-float",
            !layout().split ? "is-full-chat" : "is-ticket-chat",
          ]}
          data-slot={slotFor("chat")}
          hidden={!paneVisible("chat")}
          inert={!paneVisible("chat")}
        >
          <Show
            when={paneVisible("chat") || s.windowState.agentOpen() || s.windowState.hasPane("ide")}
          >
            <PaneBoundary>
              <AssistantPanel
                split={layout().split && !s.windowState.narrowViewport()}
                showSidebarDock={!s.windowState.narrowViewport()}
                onOpenShortcuts={props.onOpenShortcuts}
                onExpand={() => expandPane("chat")}
                onReturnToStage={() => void s.commands.space.openOrchestrator(true)}
                onCloseWindow={() => closePane("chat")}
              />
            </PaneBoundary>
          </Show>
        </section>
      </TiledDesktopSplit>
    </div>
  );
}
