import { Outlet, useNavigate, useSearch } from "@tanstack/solid-router";
import { Resizable, ResizableHandle, ResizablePanel } from "@ui-sdk/solid/resizable";
import { createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import { readPersonalTicketDraft } from "../../planning/tickets/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import type { BesidePane } from "../navigation/params";
import { definePanel, PaneBoundary } from "../ui/feedback";
import type { IconName } from "../ui/icon";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { DesktopRuntimePanes } from "./desktop-runtime-panes";
import {
  type DesktopSpaceKind,
  defaultStageSlot,
  desktopSpaceLabel,
  resolveEffectiveBeside,
  type StageRegion,
  sidebarDefaultRatio,
  useDesktopShell,
  useStudioWindowChrome,
} from "./desktop-space-state";
import { ProjectBoard } from "./project-board";
import { type DockSplitPayload, hasDockSplitType, readDockSplitPayload } from "./top-dock";
import { WindowHeader } from "./window-header";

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

export function DesktopStage(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const s = useDesktopShell();
  const rootSearch = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const [ratios, setRatios] = createSignal<Record<string, number>>({});
  const [splitDragActive, setSplitDragActive] = createSignal(false);
  const [splitDropHover, setSplitDropHover] = createSignal(false);

  onSettled(() => {
    const ac = new AbortController();
    const { signal } = ac;
    const reset = () => {
      setSplitDragActive(false);
      setSplitDropHover(false);
    };
    window.addEventListener("dragstart", (e) => hasDockSplitType(e) && setSplitDragActive(true), {
      capture: true,
      signal,
    });
    for (const [ev, cap] of [
      ["dragend", true],
      ["drop", false],
      ["blur", false],
    ] as const)
      window.addEventListener(ev, reset, { capture: cap, signal });
    return () => ac.abort();
  });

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
  const closeBeside = () =>
    void navigate({ to: ".", search: (prev) => ({ ...prev, beside: undefined }), replace: true });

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
  const stageOrder = (region: StageRegion) => (besidePane() === region ? "order-2" : "order-1");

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
  const acceptSplitDrop = (payload: DockSplitPayload | undefined) => {
    setSplitDragActive(false);
    setSplitDropHover(false);
    if (!payload || narrow()) return;
    if (payload.kind === "beside") {
      if (
        (payload.pane === "ide" && !s.permissions.canDevelopProject()) ||
        payload.pane === defaultStageSlot(space())
      )
        return;
      s.windowState.showStage();
      void navigate({ to: ".", search: (prev) => ({ ...prev, beside: payload.pane }) });
      return;
    }
    const pid = s.selectedProjectID();
    if (!pid) return;
    const slot = defaultStageSlot(space());
    const beside = slot === "document" ? besidePane() : slot;
    const search = beside ? { beside } : {};
    s.windowState.showStage();
    if (payload.kind === "ticket")
      return void navigate({
        to: "/projects/$projectId/tickets/$ticketId",
        params: { projectId: pid, ticketId: payload.ticketID },
        search,
      });
    void navigate({
      to: payload.space === "system" ? "/projects/$projectId/system" : "/projects/$projectId/wiki",
      params: { projectId: pid },
      search,
    });
  };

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
            ? "grid-cols-[minmax(320px,calc((100%-10px)*var(--split-primary,0.34)))_10px_minmax(320px,1fr)]"
            : "grid-cols-[minmax(0,1fr)]",
        ]}
      >
        <Show when={chatVisible()}>
          <section
            class="stage-pane-chat glass-window relative col-start-1 row-start-1 m-0 flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-chrome [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-popover)] shadow-float"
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
              ? "grid grid-cols-[minmax(320px,1fr)_minmax(320px,1fr)] gap-2"
              : "flex flex-col",
            desktopSplit() ? "col-start-3" : "col-start-1",
          ]}
          data-stage-split={besidePane() ? "true" : "false"}
          hidden={!stageRegionVisible()}
          inert={!stageRegionVisible()}
        >
          <Show when={splitDragActive() && !narrow()}>
            <section
              aria-label={t("desktop.dropToSplit")}
              class={[
                "absolute inset-y-2 right-2 z-30 flex w-[calc(50%-8px)] items-center justify-center rounded-window border-2 border-dashed transition-colors duration-[var(--duration-fast)]",
                splitDropHover()
                  ? "border-river-deep bg-accent/70 text-river-deep [backdrop-filter:blur(10px)]"
                  : "border-glass-border-strong bg-chrome/55 text-ink-muted [backdrop-filter:blur(6px)]",
              ]}
              onDragOver={(e) => {
                if (!splitDragActive() && !hasDockSplitType(e)) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                if (!splitDropHover()) setSplitDropHover(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                  setSplitDropHover(false);
              }}
              onDrop={(e) => {
                if (!splitDragActive() && !hasDockSplitType(e)) return;
                e.preventDefault();
                acceptSplitDrop(readDockSplitPayload(e));
              }}
            >
              <span class="pointer-events-none rounded-pill border border-glass-border-strong bg-chrome px-3.5 py-1.5 text-xs font-semibold shadow-control">
                {t("desktop.dropToSplit")}
              </span>
            </section>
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
            <section
              class={`workspace-window workspace-window-${space()} ${stageOrder("document")}`}
              aria-label={documentTitle()}
            >
              <Show when={!SELF_CHROME_VIEWS.has(space()) && !(space() === "ticket" && s.detail())}>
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
                    <p class="muted" role="status">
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
          </Show>

          <DesktopRuntimePanes
            stageVisible={stageVisible}
            stageOrder={stageOrder}
            onCloseStage={closeRuntimeStage}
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
              class="tiled-split-divider pointer-events-auto relative grid h-full w-[10px] flex-none cursor-col-resize touch-none place-items-center bg-transparent outline-none after:h-11 after:w-1 after:rounded-pill after:bg-[color-mix(in_srgb,var(--color-ink)_16%,transparent)] after:transition-[background-color,height,box-shadow] after:duration-150 after:ease-standard hover:after:h-[72px] hover:after:bg-river-deep focus-visible:after:h-[72px] focus-visible:after:bg-river-deep focus-visible:after:shadow-focus data-[dragging]:after:h-[72px] data-[dragging]:after:bg-river-deep"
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
