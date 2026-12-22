import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { Show } from "solid-js";
import type { BoardStage } from "#domain/interface";
import { ticketReference } from "../../planning/projects/contracts";
import type { Ticket } from "../../planning/tickets/contracts";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { hasOpenDialog } from "../ui/client";
import { Icon } from "../ui/icon";
import { notify } from "../ui/toast";
import { DesktopEmpty } from "../ui/workspace-chrome";
import { useDesktopShell } from "./desktop-space-state";

export function ProjectBoard(props: { visible?: boolean }) {
  const shell = useDesktopShell();
  const {
    store,
    setStore,
    selectedProjectID,
    selectedTicketID,
    planning,
    board,
    permissions,
    changes,
    projectSetup,
    windowState,
    pending,
    routeProjectID,
    inbox,
    nav,
    commands: { project },
  } = shell;

  const hasActiveBuild = (ticketID: string) => changes().some((c) => c.id === ticketID);
  const canMoveToStage = (tk: Ticket, target: BoardStage): boolean => {
    if (pending() || hasActiveBuild(tk.id)) return false;
    const from = board.lane(tk);
    if (from === target || from === "implementation" || from === "review") return false;
    if (target === "ideas") return from === "requirements" && tk.state === "ready";
    if (target === "requirements") return from === "ideas";
    if (target === "implementation")
      return (
        from === "requirements" &&
        permissions.canDevelopProject() &&
        board.blockersFor(tk.id).length === 0
      );
    return false;
  };
  const moveToStage = async (tk: Ticket, target: BoardStage) => {
    const projectId = selectedProjectID();
    if (!projectId || !canMoveToStage(tk, target)) return;
    try {
      if (target === "ideas" || target === "requirements") {
        await rpc.movePlanningTicket({
          projectId,
          ticketId: tk.id,
          expectedVersion: tk.version,
          state: target === "ideas" ? "inbox" : "ready",
        });
        await planning.boardQuery.reload();
        return;
      }
      if (target === "implementation") {
        const current = await rpc.getTicketDetail(tk.id);
        const latestRev = current.documentRevisions.find((r) => r.kind === "requirement");
        if (!latestRev) {
          nav.selectTicket(tk.id);
          setStore((s) => {
            s.islandNotification = {
              id: `spec-incomplete:${tk.id}:${Date.now()}`,
              badge: ticketReference(tk.id),
              title: t("tickets.incompleteRequirementsReason"),
              tone: "info",
            };
          });
          return;
        }
        const technicalDesignRevisionId = current.technicalDesigns?.[0]?.id;
        await rpc.implementTicket({
          id: tk.id,
          input: {
            revisionId: latestRev.id,
            ...(technicalDesignRevisionId ? { technicalDesignRevisionId } : {}),
          },
        });
        await planning.boardQuery.reload();
      }
    } catch (err) {
      notify.error(plainErrorMessage(err instanceof Error ? err.message : String(err)));
    }
  };

  const isVisible = () =>
    props.visible !== undefined ? props.visible : !windowState.workspaceVisible();

  useShortcut("n", () => project.openTicketDraft(), {
    allowInInput: false,
    when: () =>
      isVisible() &&
      Boolean(board.selectedProject()) &&
      windowState.activeMenu() === "none" &&
      !hasOpenDialog(),
  });

  return (
    <section
      class="kanban-desktop @container/board relative flex min-h-0 min-w-0 flex-1 flex-col border-0 bg-transparent shadow-none transition-[opacity,filter] duration-[var(--duration-normal)] ease-standard focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&[hidden]]:hidden [&.obscured]:opacity-55 [&.obscured]:[filter:saturate(0.7)_blur(1px)]"
      aria-label={t("desktop.ticketBoardAria")}
      tabindex="-1"
      hidden={!isVisible()}
      inert={!isVisible()}
    >
      <Show
        when={board.selectedProject()}
        fallback={
          planning.projectsQuery.loading() || routeProjectID() ? null : (
            <DesktopEmpty
              hasProjects={(planning.projects()?.length ?? 0) > 0}
              onChoose={() => windowState.setActiveMenu("project-menu")}
              onCreate={
                projectSetup
                  ? () => {
                      windowState.closeMenus();
                      projectSetup.open();
                    }
                  : undefined
              }
            />
          )
        }
      >
        <Show when={store.boardHistoryOpen}>
          <div class="home-history-bar-wrap flex justify-center px-4 pt-2">
            <div
              class="home-history-bar glass-chrome inline-flex items-center gap-2 rounded-pill bg-window px-3 py-1 text-xs text-ink-muted"
              role="status"
            >
              <Icon name="history" />
              <span>{t("desktop.viewingHistory")}</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                class="home-history-return cursor-pointer border-0 bg-transparent p-0 font-semibold text-river-deep shadow-none"
                onClick={() => {
                  setStore((s) => {
                    s.boardHistoryOpen = false;
                  });
                }}
              >
                {t("desktop.returnToActiveWork")}
              </button>
            </div>
          </div>
        </Show>

        <TicketBoardContents
          tickets={board.scopedTickets()}
          epics={board.epicList()}
          archivedTickets={board.historyTickets()}
          historyOpen={store.boardHistoryOpen}
          pending={pending()}
          selectedTicketID={selectedTicketID()}
          stage={board.lane}
          status={board.boardStatus}
          blockers={board.blockersFor}
          reference={ticketReference}
          onSelect={nav.selectTicket}
          onCreateTicket={() => project.openTicketDraft()}
          needsYouItems={inbox
            .allNeedsYou()
            .filter((i) => !selectedProjectID() || i.projectId === selectedProjectID())}
          onOpenInboxItem={(item, beside) => void inbox.open(item, beside)}
          canMoveToStage={canMoveToStage}
          onMoveToStage={moveToStage}
          epicID={planning.selectedEpicID()}
          onEpic={planning.setSelectedEpicID}
          onSaveEpic={project.saveEpic}
          canCreateEpic={false}
          ticketsIncomplete={
            planning.boardQuery.loading() ||
            (planning.tickets()?.length ?? 0) > planning.ticketLimit() ||
            (planning.history()?.length ?? 0) > planning.historyLimit()
          }
          loadingMore={planning.boardQuery.loading()}
          onLoadMore={() => {
            planning.setTicketLimit((l) => l + 200);
            planning.setHistoryLimit((l) => l + 50);
          }}
        />

        <Show when={board.boardHasMore()}>
          <div class="home-board-more flex justify-center pt-2 pb-24">
            <Button
              variant="quiet"
              size="md"
              class="home-board-more-button"
              disabled={Boolean(board.boardPageLoading())}
              onClick={() =>
                store.boardHistoryOpen
                  ? planning.setHistoryLimit((l) => l + 50)
                  : planning.setTicketLimit((l) => l + 200)
              }
            >
              {board.boardPageLabel()}
            </Button>
          </div>
        </Show>
      </Show>
    </section>
  );
}
