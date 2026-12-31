import { Outlet, useNavigate, useSearch } from "@tanstack/solid-router";
import { Resizable, ResizableHandle, ResizablePanel } from "@ui-sdk/solid/resizable";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import { readPersonalTicketDraft } from "../../planning/tickets/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import type { BesidePane, BesideSide } from "../navigation/params";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { DesktopRuntimePanes } from "./desktop-runtime-panes";
import {
  type DesktopSpaceKind,
  type DockSplitPayload,
  defaultStageSlot,
  desktopSpaceLabel,
  hasDockSplitType,
  readDockSplitPayload,
  resolveEffectiveBeside,
  resolveStageDropAction,
  type StageDropZone,
  type StageRegion,
  sidebarDefaultRatio,
  useDesktopShell,
  useStudioWindowChrome,
  writeDockSplitPayload,
} from "./desktop-space-state";
import { ProjectBoard } from "./project-board";
import { WindowHeader } from "./window-header";
import { StageWindowDragContext, type StageWindowDragHandler } from "../ui/workspace-chrome";

const AssistantPanel = definePanel(async () => (await import("./assistant-panel")).AssistantPanel);
const TicketDraftPanel = definePanel(
  async () => (await import("../../planning/tickets/ticket-draft-workspace")).TicketDraftWorkspace,
);

const SELF_CHROME_VIEWS = new Set<DesktopSpaceKind>(["system", "knowledge", "ticket-draft"]);
const DOCUMENT_SPACE_ICONS: Partial<Record<DesktopSpaceKind, IconName>> = {
  ticket: "ticket",
  system: "system",
  knowledge: "knowledge",
  settings: "settings",
  trash: "trash",
};
const NARROW_TAB_CLASS =
  "min-h-9 cursor-pointer truncate rounded-sm border-0 bg-transparent px-3 py-1 text-center text-sm font-medium text-ink-muted shadow-none aria-pressed:bg-accent-strong aria-pressed:font-semibold aria-pressed:text-river-deep aria-pressed:shadow-control-active pointer-coarse:min-h-[var(--touch-target)]";

function DocumentWindowPanels() {
  const s = useDesktopShell();
  const windowChrome = useStudioWindowChrome();
  const draftTabID = () => {
    const pid = s.selectedProjectID();
    return pid ? (s.windowState.activeDraftID() ?? `ticket-draft:${pid}`) : undefined;
  };
  const syncDraftContext = (draft: { id: string; title: string; description: string }) => {
    const title = draft.title.trim();
    const description = draft.description.trim();
    s.studio.setActiveContextItem(
      title || description
        ? {
            kind: "draft",
            id: draft.id,
            label: title || t("common.newTicket"),
            subtitle: t("common.draft"),
          }
        : undefined,
    );
  };
  createChangeEffect(
    () =>
      s.windowState.desktopSpace() === "ticket-draft"
        ? ([draftTabID(), s.selectedProjectID()] as const)
        : undefined,
    (entry) => {
      const [tabID, projectID] = entry ?? [];
      if (!tabID || !projectID) {
        if (s.studio.activeContextItem()?.kind === "draft")
          s.studio.setActiveContextItem(undefined);
        return;
      }
      const storageKey = tabID.replace(
        /^ticket-draft:/,
        `ticket-draft:${s.bootstrap.session.user.id}:`,
      );
      const initial = s.personalDrafts.get(tabID) ?? readPersonalTicketDraft(storageKey);
      if (!s.personalDrafts.has(tabID)) s.personalDrafts.set(tabID, initial);
      if (!s.panes.drafts().some((d) => d.id === tabID))
        s.panes.upsertDraft(tabID, initial.title || t("common.newTicket"), projectID);
      syncDraftContext(initial);
    },
  );
  return (
    <Switch>
      <Match when={s.windowState.desktopSpace() === "ticket-draft"}>
        <Show when={draftTabID()} keyed>
          {(tabID) => {
            const projectID = s.selectedProjectID() ?? "";
            const storageKey = tabID.replace(
              /^ticket-draft:/,
              `ticket-draft:${s.bootstrap.session.user.id}:`,
            );
            const initial = s.personalDrafts.get(tabID) ?? readPersonalTicketDraft(storageKey);
            return (
              <TicketDraftPanel
                windowChrome={windowChrome()}
                storageKey={storageKey}
                initial={initial}
                pending={s.pending()}
                onCreate={(draft) =>
                  s.commands.project.publishTicketDraft(draft, "ready", projectID, tabID)
                }
                onChange={(draft) => {
                  s.personalDrafts.set(tabID, draft);
                  s.panes.upsertDraft(tabID, draft.title || t("common.newTicket"), projectID);
                  syncDraftContext(draft);
                }}
              />
            );
          }}
        </Show>
      </Match>
    </Switch>
  );
}

function dockSplitMeta(
  payload: DockSplitPayload,
  doc: { icon: IconName; label: string },
): { icon: IconName; label: string } {
  if (payload.kind === "window") {
    if (payload.region === "board") return { icon: "kanban", label: t("desktop.home") };
    if (payload.region === "ide") return { icon: "ide", label: t("desktop.ide") };
    if (payload.region === "preview") return { icon: "preview", label: t("common.preview") };
    return doc;
  }
  if (payload.kind === "beside") {
    if (payload.pane === "board") return { icon: "kanban", label: t("desktop.home") };
    if (payload.pane === "ide") return { icon: "ide", label: t("desktop.ide") };
    return { icon: "preview", label: t("common.preview") };
  }
  if (payload.kind === "ticket") return { icon: "ticket", label: t("desktop.ticket") };
  return payload.space === "system"
    ? { icon: "system", label: t("common.system") }
    : { icon: "knowledge", label: t("common.wiki") };
}

export function DesktopStage(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const s = useDesktopShell();
  const rootSearch = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const [ratios, setRatios] = createSignal<Record<string, number>>({});
  const [splitHoverZone, setSplitHoverZone] = createSignal<StageDropZone | undefined>(undefined);

  const resetSplitDrag = () => {
    s.setDockSplitDrag(undefined);
    setSplitHoverZone(undefined);
  };

  onSettled(() => {
    const ac = new AbortController();
    const { signal } = ac;
    for (const [ev, cap] of [
      ["dragend", true],
      ["drop", false],
      ["blur", false],
    ] as const)
      window.addEventListener(ev, resetSplitDrag, { capture: cap, signal });
    return () => ac.abort();
  });

  // Safety net: if a dragged source unmounts (e.g. popover closes) or drops on an iframe
  // and dragend never fires, clear the drag overlay on the next pointer/Escape event.
  createChangeEffect(
    () => Boolean(s.dockSplitDrag()),
    (active) => {
      if (!active) return;
      const ac = new AbortController();
      const { signal } = ac;
      window.addEventListener("pointermove", resetSplitDrag, { capture: true, once: true, signal });
      window.addEventListener("pointerup", resetSplitDrag, { capture: true, once: true, signal });
      window.addEventListener(
        "keydown",
        (e) => {
          if (e.key === "Escape") resetSplitDrag();
        },
        { capture: true, signal },
      );
      return () => ac.abort();
    },
  );

  const space = () => s.windowState.desktopSpace();
  const narrow = () => s.windowState.narrowViewport();
  const chatOpen = () => s.windowState.agentOpen();
  const chatFull = () => s.windowState.chatExpanded();
  const hasCompanionSplit = () => chatOpen() && !chatFull();
  const desktopSplit = () => hasCompanionSplit() && !narrow();
  const besidePane = (): BesidePane | undefined =>
    resolveEffectiveBeside({
      raw: rootSearch().beside,
      narrow: narrow(),
      chatExpanded: chatFull(),
      space: space(),
      canDevelop: s.permissions.canDevelopProject(),
    });
  const besideSide = (): BesideSide =>
    besidePane() && rootSearch().besideSide === "left" ? "left" : "right";
  const closeBeside = () =>
    void navigate({
      to: ".",
      search: (prev) => ({ ...prev, beside: undefined, besideSide: undefined }),
      replace: true,
    });

  const ticketRef = () => {
    const id = s.detail()?.ticket.id ?? s.selectedTicketID();
    return id ? ticketReference(id) : t("desktop.ticket");
  };
  const documentTitle = () => {
    const draftID = s.windowState.activeDraftID();
    const draftLabel = draftID ? s.panes.drafts().find((d) => d.id === draftID)?.label : undefined;
    return desktopSpaceLabel(space(), {
      ticketRef: ticketRef(),
      draftTitle: draftLabel,
    });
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

  const ratioKey = () => `${space()}${sparseInterviewMode() ? ":interview" : ""}`;
  const defaultRatio = () => sidebarDefaultRatio(space(), sparseInterviewMode());
  const sidebarRatio = () => ratios()[ratioKey()] ?? defaultRatio();
  const setRatio = (next: number) => setRatios((prev) => ({ ...prev, [ratioKey()]: next }));
  const resetRatio = (e: Event) => {
    e.preventDefault();
    setRatio(defaultRatio());
  };

  const chatVisible = () =>
    chatOpen() && (!narrow() || chatFull() || s.windowState.narrowPane() === "chat");
  const stageRegionVisible = () =>
    !chatFull() && (!narrow() || !chatOpen() || s.windowState.narrowPane() === "stage");
  const stageVisible = (region: StageRegion) =>
    stageRegionVisible() && (defaultStageSlot(space()) === region || besidePane() === region);
  const stageOrder = (region: StageRegion) =>
    besidePane() === region
      ? besideSide() === "left"
        ? "order-1"
        : "order-2"
      : besideSide() === "left"
        ? "order-2"
        : "order-1";

  const companionLabel = () =>
    t(space() === "ticket" ? "desktop.ticketChat" : "common.chatActorAssistant");
  const stageLabel = () =>
    space() === "board"
      ? t("desktop.home")
      : space() === "ide"
        ? t("desktop.ide")
        : space() === "preview"
          ? t("common.preview")
          : documentTitle();

  const closeRuntimeStage = (slot?: "ide" | "preview") => {
    if (slot && besidePane() === slot) return closeBeside();
    void s.nav.clearPane();
  };
  const acceptSplitDrop = (payload: DockSplitPayload | undefined, zone: StageDropZone) => {
    resetSplitDrag();
    if (!payload || narrow()) return;
    const action = resolveStageDropAction({
      payload,
      zone,
      space: space(),
      beside: besidePane(),
      canDevelop: s.permissions.canDevelopProject(),
      projectID: s.selectedProjectID(),
    });
    if (action.kind === "none") return;
    s.windowState.showStage();
    if (action.kind === "close-beside") return closeBeside();
    if (action.kind === "open-board") return void s.nav.openBoard();
    if (action.kind === "open-pane")
      return void navigate({
        to: ".",
        search: (prev) => ({
          ...prev,
          pane: action.pane,
          draft: undefined,
          beside: undefined,
          besideSide: undefined,
        }),
      });
    if (action.kind === "set-beside-side")
      return void navigate({
        to: ".",
        search: (prev) => ({ ...prev, besideSide: action.besideSide }),
      });
    if (action.kind === "set-beside")
      return void navigate({
        to: ".",
        search: (prev) => ({ ...prev, beside: action.beside, besideSide: action.besideSide }),
      });
    const search = action.beside
      ? { beside: action.beside, ...(action.besideSide ? { besideSide: action.besideSide } : {}) }
      : {};
    if (action.kind === "navigate-ticket")
      return void navigate({
        to: "/projects/$projectId/tickets/$ticketId",
        params: { projectId: action.projectID, ticketId: action.ticketID },
        search,
      });
    void navigate({
      to: action.space === "system" ? "/projects/$projectId/system" : "/projects/$projectId/wiki",
      params: { projectId: action.projectID },
      search,
    });
  };
  const createWindowDragHandler = (region: StageRegion): StageWindowDragHandler => ({
    enabled: () => !narrow(),
    startDrag: (e: DragEvent) => {
      if (narrow()) return;
      const payload: DockSplitPayload = { kind: "window", region };
      s.setDockSplitDrag(payload);
      writeDockSplitPayload(e, payload);
    },
    onDoubleClick: () => {
      if (!narrow() && besidePane()) acceptSplitDrop({ kind: "window", region }, "full");
    },
  });
  const documentDragHandler = createWindowDragHandler("document");

  return (
    <div
      class="desktop-stage flex size-full min-h-0 min-w-0 flex-1 flex-col gap-2 has-[[data-dragging]]:cursor-col-resize has-[[data-dragging]]:select-none"
      data-space={space()}
      data-split={desktopSplit() ? "true" : "false"}
      style={{ "--split-primary": `${sidebarRatio() / 100}` }}
    >
      <Show when={hasCompanionSplit() && narrow()}>
        <ToggleGroup
          class="glass-chrome grid flex-none grid-cols-2 gap-1 rounded-md p-1"
          aria-label={t("desktop.splitPanesAria")}
          deselectable={false}
          value={[s.windowState.narrowPane()]}
          onValueChange={([next]) =>
            next &&
            next !== s.windowState.narrowPane() &&
            s.windowState.setNarrowPane(next as "chat" | "stage")
          }
        >
          <Toggle value="chat" class={NARROW_TAB_CLASS}>
            {companionLabel()}
          </Toggle>
          <Toggle value="stage" class={NARROW_TAB_CLASS}>
            {stageLabel()}
          </Toggle>
        </ToggleGroup>
      </Show>

      <div
        class={[
          "relative grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] gap-0",
          desktopSplit()
            ? "grid-cols-[minmax(320px,calc((100%-var(--desktop-gutter))*var(--split-primary,0.34)))_var(--desktop-gutter)_minmax(320px,1fr)]"
            : "grid-cols-[minmax(0,1fr)]",
        ]}
      >
        <Show when={chatVisible()}>
          <section
            class="stage-pane-chat glass-window relative col-start-1 row-start-1 m-0 flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-panel"
            data-slot="primary"
          >
            <PaneBoundary>
              <AssistantPanel
                split={desktopSplit()}
                showSidebarDock={!narrow()}
                onOpenShortcuts={props.onOpenShortcuts}
                onExpand={() => void s.commands.space.openOrchestrator(false, { full: true })}
                onReturnToStage={() => void s.commands.space.openOrchestrator(true)}
                onCloseWindow={s.windowState.closeChat}
              />
            </PaneBoundary>
          </section>
        </Show>

        <div
          class={[
            "relative row-start-1 size-full min-h-0 min-w-0 [&[hidden]]:hidden",
            besidePane()
              ? "grid grid-cols-[minmax(320px,1fr)_minmax(320px,1fr)] gap-[var(--desktop-gutter)]"
              : "flex flex-col",
            desktopSplit() ? "col-start-3" : "col-start-1",
            s.dockSplitDrag() ? "[&_iframe]:pointer-events-none" : undefined,
          ]}
          data-stage-split={besidePane() ? "true" : "false"}
          hidden={!stageRegionVisible()}
          inert={!stageRegionVisible()}
        >
          <Show when={!narrow() ? s.dockSplitDrag() : undefined}>
            {(dragPayload) => {
              const meta = () =>
                dockSplitMeta(dragPayload(), {
                  icon: DOCUMENT_SPACE_ICONS[space()] ?? "ticket",
                  label: documentTitle(),
                });
              const showFullWidthZone = () =>
                Boolean(besidePane()) || dragPayload().kind !== "window";
              const fullHovered = () => splitHoverZone() === "full";
              const fullLabel = () => t("desktop.dropToFullWidth", { target: meta().label });
              return (
                <div class="pointer-events-none absolute inset-0 z-40">
                  <Show when={showFullWidthZone() && fullHovered()}>
                    <div
                      aria-hidden="true"
                      class="pointer-events-none absolute inset-1 z-0 flex items-center justify-center rounded-window border border-river-deep/55 bg-[color-mix(in_srgb,var(--color-river-deep)_12%,var(--material-chrome))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_22%,transparent),var(--shadow-float)] [backdrop-filter:var(--backdrop-chrome)] animate-[window-in_var(--duration-fast)_var(--ease-enter)]"
                    >
                      <span class="glass-chrome pointer-events-none inline-flex items-center gap-2 rounded-pill px-3.5 py-1.5 text-xs font-semibold text-ink shadow-float [&_svg]:size-3.5 [&_svg]:text-river-deep">
                        <Icon name={meta().icon} weight="duotone" />
                        <span>{fullLabel()}</span>
                      </span>
                    </div>
                  </Show>
                  <For each={["left", "right"] as const}>
                    {(side) => {
                      const hovered = () => splitHoverZone() === side;
                      const label = () =>
                        t(
                          side === "left" ? "desktop.dropToSplitLeft" : "desktop.dropToSplitRight",
                          {
                            target: meta().label,
                          },
                        );
                      return (
                        <section
                          aria-label={label()}
                          data-split-drop-side={side}
                          data-drop-hover={hovered() ? "true" : undefined}
                          class={[
                            "pointer-events-auto absolute inset-y-1 flex w-[calc(50%-6px)] items-center rounded-window transition-[background-color,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
                            side === "left" ? "left-1" : "right-1",
                            hovered()
                              ? "justify-center border border-river-deep/55 bg-[color-mix(in_srgb,var(--color-river-deep)_12%,var(--material-chrome))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_22%,transparent),var(--shadow-float)] [backdrop-filter:var(--backdrop-chrome)] animate-[window-in_var(--duration-fast)_var(--ease-enter)]"
                              : side === "left"
                                ? "justify-start border border-transparent bg-transparent"
                                : "justify-end border border-transparent bg-transparent",
                          ]}
                          onDragOver={(e) => {
                            if (!s.dockSplitDrag() && !hasDockSplitType(e)) return;
                            e.preventDefault();
                            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                            if (splitHoverZone() !== side) setSplitHoverZone(side);
                          }}
                          onDragLeave={(e) => {
                            if (
                              !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                              splitHoverZone() === side
                            )
                              setSplitHoverZone(undefined);
                          }}
                          onDrop={(e) => {
                            const payload = readDockSplitPayload(e) ?? s.dockSplitDrag();
                            if (!payload) return;
                            e.preventDefault();
                            acceptSplitDrop(payload, side);
                          }}
                        >
                          <Show
                            when={hovered()}
                            fallback={
                              !fullHovered() ? (
                                <span
                                  class={[
                                    "pointer-events-none h-24 w-1.5 rounded-pill bg-river-deep/35 shadow-control transition-opacity duration-[var(--duration-fast)]",
                                    side === "left" ? "ml-1.5" : "mr-1.5",
                                  ]}
                                  aria-hidden="true"
                                />
                              ) : null
                            }
                          >
                            <span class="glass-chrome pointer-events-none inline-flex items-center gap-2 rounded-pill px-3.5 py-1.5 text-xs font-semibold text-ink shadow-float [&_svg]:size-3.5 [&_svg]:text-river-deep">
                              <Icon name={meta().icon} weight="duotone" />
                              <span>{label()}</span>
                            </span>
                          </Show>
                        </section>
                      );
                    }}
                  </For>
                  <Show when={showFullWidthZone()}>
                    <section
                      aria-label={fullLabel()}
                      data-split-drop-side="full"
                      data-drop-hover={fullHovered() ? "true" : undefined}
                      class="pointer-events-auto absolute top-1 left-1/2 z-10 flex h-[76px] w-[min(300px,36%)] -translate-x-1/2 items-start justify-center pt-2"
                      onDragOver={(e) => {
                        if (!s.dockSplitDrag() && !hasDockSplitType(e)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                        if (splitHoverZone() !== "full") setSplitHoverZone("full");
                      }}
                      onDragLeave={(e) => {
                        if (
                          !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                          splitHoverZone() === "full"
                        )
                          setSplitHoverZone(undefined);
                      }}
                      onDrop={(e) => {
                        const payload = readDockSplitPayload(e) ?? s.dockSplitDrag();
                        if (!payload) return;
                        e.preventDefault();
                        e.stopPropagation();
                        acceptSplitDrop(payload, "full");
                      }}
                    >
                      <Show when={!fullHovered()}>
                        <span class="glass-chrome pointer-events-none inline-flex items-center gap-1.5 rounded-pill px-3 py-1 text-xs font-medium text-ink-soft shadow-control [&_svg]:size-3.5 [&_svg]:text-river-deep">
                          <Icon name="expand-window" />
                          <span>{t("desktop.dropFullWidthHint")}</span>
                        </span>
                      </Show>
                    </section>
                  </Show>
                </div>
              );
            }}
          </Show>
          <Show when={stageVisible("board")}>
            <div
              class={`stage-pane-board ${stageOrder("board")} flex size-full min-h-0 min-w-0 flex-col overflow-visible`}
            >
              <PaneBoundary>
                <ProjectBoard />
              </PaneBoundary>
            </div>
          </Show>

          <Show when={defaultStageSlot(space()) === "document"}>
            <StageWindowDragContext value={documentDragHandler}>
              <section
                class={`workspace-window workspace-window-${space()} ${stageOrder("document")}`}
                aria-label={documentTitle()}
              >
                <Show
                  when={!SELF_CHROME_VIEWS.has(space()) && !(space() === "ticket" && s.detail())}
                >
                  <WindowHeader
                    icon={DOCUMENT_SPACE_ICONS[space()] ?? "ticket"}
                    title={documentTitle()}
                    onClose={s.nav.closeDocument}
                    closeLabel={t(
                      space() === "ticket" ? "desktop.closeTicket" : "desktop.closeWindow",
                    )}
                  />
                </Show>
                <div class="workspace-view-body" id="workspace-view-panel" tabindex="-1">
                  <PaneBoundary
                    loadingOn={
                      s.windowState.activeDraftID() ??
                      `${space() === "board" ? "" : space()}:${s.selectedTicketID() ?? ""}`
                    }
                    loading={
                      <p class="empty-workspace m-0" role="status">
                        {t("desktop.openingWorkspace")}
                      </p>
                    }
                  >
                    <Show when={space() === "ticket-draft"} fallback={<Outlet />}>
                      <DocumentWindowPanels />
                    </Show>
                  </PaneBoundary>
                </div>
              </section>
            </StageWindowDragContext>
          </Show>

          <DesktopRuntimePanes
            stageVisible={stageVisible}
            stageOrder={stageOrder}
            onCloseStage={closeRuntimeStage}
            createWindowDragHandler={createWindowDragHandler}
          />
        </div>

        <Show when={desktopSplit()}>
          <Resizable
            class="pointer-events-none absolute inset-0 z-10 flex size-full"
            orientation="horizontal"
            step={5}
            largeStep={10}
            layout={[sidebarRatio(), 100 - sidebarRatio()]}
            onLayoutChange={([primary]) => primary !== undefined && setRatio(primary)}
          >
            <ResizablePanel
              id="primary"
              minSize="320px"
              class="pointer-events-none"
              style={{ "--resizable-panel-size": `${sidebarRatio()}%` }}
            />
            <ResizableHandle
              class="tiled-split-divider pointer-events-auto relative grid h-full w-[var(--desktop-gutter)] flex-none cursor-col-resize touch-none place-items-center bg-transparent outline-none after:h-11 after:w-1 after:rounded-pill after:bg-[color-mix(in_srgb,var(--color-ink)_16%,transparent)] after:transition-[background-color,height,box-shadow] after:duration-[var(--duration-fast)] after:ease-standard hover:after:h-[72px] hover:after:bg-river-deep focus-visible:after:h-[72px] focus-visible:after:bg-river-deep focus-visible:after:shadow-focus data-[dragging]:after:h-[72px] data-[dragging]:after:bg-river-deep"
              aria-label={t("desktop.resizePanesAria", {
                primary: companionLabel(),
                secondary: stageLabel(),
              })}
              data-tip={t("desktop.resizeDividerTip")}
              data-tip-anchor="pointer"
              data-tip-speed="quick"
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && resetRatio(e)}
              onDblClick={resetRatio}
            />
            <ResizablePanel
              id="secondary"
              minSize="320px"
              class="pointer-events-none"
              style={{ "--resizable-panel-size": `${100 - sidebarRatio()}%` }}
            />
          </Resizable>
        </Show>
      </div>
    </div>
  );
}
