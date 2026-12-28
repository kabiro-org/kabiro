import { Outlet, useLocation, useRouter } from "@tanstack/solid-router";
import { Resizable, ResizableHandle, ResizablePanel } from "@ui-sdk/solid/resizable";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { isSparseInterviewMode } from "../../planning/tickets/client";
import { readPersonalTicketDraft, type Ticket } from "../../planning/tickets/contracts";
import { rpc } from "../../platform/rpc/client";
import { plainErrorFor } from "../../shared/command-error";
import { t } from "../i18n/client";
import { type BesidePane, parseBesideParam } from "../navigation/params";
import { createAsyncRead } from "../realtime/reads";
import { definePanel, PaneBoundary } from "../ui/feedback";
import type { IconName } from "../ui/icon";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { DesktopRuntimePanes } from "./desktop-runtime-panes";
import {
  type DesktopSpaceKind,
  defaultStageSlot,
  desktopSpaceLabel,
  type StageRegion,
  sidebarDefaultRatio,
  useDesktopShell,
  useStudioWindowChrome,
} from "./desktop-space-state";
import { ProjectBoard } from "./project-board";
import { WindowHeader } from "./window-header";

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
const SELF_CHROME_VIEWS = new Set<DesktopSpaceKind>([
  "system",
  "knowledge",
  "ticket-draft",
  "epic-proposal",
]);
const DOCUMENT_SPACE_ICONS: Partial<Record<DesktopSpaceKind, IconName>> = {
  ticket: "ticket",
  system: "system",
  knowledge: "knowledge",
  settings: "settings",
  trash: "trash",
};
const NARROW_TAB_CLASS =
  "min-h-9 cursor-pointer truncate rounded-sm border-0 bg-transparent px-3 py-1 text-center text-sm font-medium text-ink-muted shadow-none aria-pressed:bg-accent-strong aria-pressed:font-semibold aria-pressed:text-river-deep aria-pressed:shadow-control-active pointer-coarse:min-h-[var(--touch-target)]";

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
  const location = useLocation();
  const router = useRouter();
  const [ratios, setRatios] = createSignal<Record<string, number>>({});

  const space = () => s.windowState.desktopSpace();
  const narrow = () => s.windowState.narrowViewport();
  const chatOpen = () => s.windowState.agentOpen();
  const chatFull = () => s.windowState.chatExpanded();
  const hasCompanionSplit = () => chatOpen() && !chatFull();
  const desktopSplit = () => hasCompanionSplit() && !narrow();
  const besidePane = (): BesidePane | undefined => {
    if (narrow() || chatFull()) return undefined;
    const raw = parseBesideParam(location().searchStr);
    if (!raw || raw === defaultStageSlot(space())) return undefined;
    if ((raw === "ide" || raw === "preview") && !s.permissions.canDevelopProject())
      return undefined;
    return raw;
  };
  const closeBeside = () => {
    const loc = location();
    const params = new URLSearchParams(loc.searchStr);
    params.delete("beside");
    void router.navigate({
      to: loc.pathname,
      search: Object.fromEntries(params.entries()),
      replace: true,
    });
  };

  const ticketRef = () => {
    const id = s.detail()?.ticket.id ?? s.selectedTicketID();
    return id ? ticketReference(id) : t("desktop.ticket");
  };
  const documentTitle = () => {
    const active = s.windowState.activeEphemeral();
    return desktopSpaceLabel(space(), {
      ticketRef: ticketRef(),
      draftTitle: active?.view === "ticket-draft" ? active.label : undefined,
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
    s.panes.clearActive();
    s.windowState.showStage();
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
        <section
          class={[
            "stage-pane-chat glass-window relative col-start-1 row-start-1 m-0 flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-chrome [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-popover)] shadow-float [&[hidden]]:hidden",
            chatFull() ? "is-full-chat" : "is-ticket-chat",
          ]}
          data-slot="primary"
          hidden={!chatVisible()}
          inert={!chatVisible()}
        >
          <Show when={chatVisible() || chatOpen() || space() === "ide"}>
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
          </Show>
        </section>

        <div
          class={[
            "row-start-1 size-full min-h-0 min-w-0 [&[hidden]]:hidden",
            besidePane()
              ? "grid grid-cols-[minmax(320px,1fr)_minmax(320px,1fr)] gap-2"
              : "flex flex-col",
            desktopSplit() ? "col-start-3" : "col-start-1",
          ]}
          data-stage-split={besidePane() ? "true" : "false"}
          hidden={!stageRegionVisible()}
          inert={!stageRegionVisible()}
        >
          <div
            class={`stage-pane-board is-solo-board ${stageOrder("board")} flex size-full min-h-0 min-w-0 flex-col overflow-visible [&[hidden]]:hidden`}
            hidden={!stageVisible("board")}
            inert={!stageVisible("board")}
          >
            <PaneBoundary>
              <ProjectBoard visible={stageVisible("board")} />
            </PaneBoundary>
          </div>

          <section
            class={`workspace-window workspace-window-${space() === "board" ? "minimized" : space()} ${stageOrder("document")} [&[hidden]]:hidden`}
            aria-label={documentTitle()}
            hidden={!stageVisible("document")}
            inert={!stageVisible("document")}
          >
            <Show when={!SELF_CHROME_VIEWS.has(space()) && !(space() === "ticket" && s.detail())}>
              <WindowHeader
                icon={DOCUMENT_SPACE_ICONS[space()] ?? "ticket"}
                title={documentTitle()}
                onClose={s.nav.closeDocument}
                closeLabel={t(space() === "ticket" ? "desktop.closeTicket" : "desktop.closeWindow")}
              />
            </Show>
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
          </section>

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
