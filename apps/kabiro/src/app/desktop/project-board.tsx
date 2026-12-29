import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { Show } from "solid-js";
import type { BoardStage } from "#domain/interface";
import { type Epic, ticketReference } from "../../planning/projects/contracts";
import type { Ticket } from "../../planning/tickets/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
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

export function ProjectBoard() {
  const s = useDesktopShell();
  const canMoveToStage = (tk: Ticket, target: BoardStage): boolean => {
    if (s.pending() || s.changes().some((c) => c.id === tk.id)) return false;
    const from = s.board.lane(tk);
    if (from === target || from === "implementation" || from === "review") return false;
    if (target === "ideas") return from === "requirements" && tk.state === "ready";
    if (target === "requirements") return from === "ideas";
    return (
      target === "implementation" &&
      from === "requirements" &&
      s.permissions.canDevelopProject() &&
      s.board.blockersFor(tk.id).length === 0
    );
  };
  const moveToStage = async (tk: Ticket, target: BoardStage) => {
    const projectId = s.selectedProjectID();
    if (!projectId || !canMoveToStage(tk, target)) return;
    try {
      if (target === "ideas" || target === "requirements") {
        await rpc.movePlanningTicket({
          projectId,
          ticketId: tk.id,
          state: target === "ideas" ? "inbox" : "ready",
        });
      } else if (target === "implementation") {
        if (!(await rpc.getTicketDetail(tk.id)).requirement) {
          s.nav.selectTicket(tk.id);
          return void s.setStore((st) => {
            st.islandNotification = {
              id: `spec-incomplete:${tk.id}:${Date.now()}`,
              badge: ticketReference(tk.id),
              title: t("tickets.incompleteRequirementsReason"),
              tone: "info",
            };
          });
        }
        await rpc.implementTicket({ id: tk.id });
      }
      await s.planning.boardQuery.reload();
    } catch (err) {
      notify.error(plainErrorMessage(err instanceof Error ? err.message : String(err)));
    }
  };

  useShortcut("n", () => s.commands.project.openTicketDraft(), {
    allowInInput: false,
    when: () =>
      Boolean(s.board.selectedProject()) &&
      s.windowState.activeMenu() === "none" &&
      !hasOpenDialog(),
  });

  const saveEpic = async (input: EpicEdit, current?: Epic) => {
    const projectId = s.selectedProjectID();
    if (!projectId) return false;
    const id = current?.id ?? crypto.randomUUID();
    if (current) await rpc.updatePlanningEpic({ projectId, epicId: id, ...input });
    else await rpc.createPlanningEpic({ projectId, id, ...input });
    await s.planning.boardQuery.reload();
    if (s.selectedProjectID() === projectId) s.planning.setSelectedEpicID(id);
    return true;
  };
  const boardHasMore = () =>
    s.store.boardHistoryOpen
      ? (s.planning.history()?.length ?? 0) > s.planning.historyLimit()
      : (s.planning.tickets()?.length ?? 0) > s.planning.ticketLimit();
  const boardPageLabel = () =>
    t(
      s.planning.boardQuery.loading()
        ? s.store.boardHistoryOpen
          ? "desktop.loadingCompletedTickets"
          : "desktop.loadingActiveTickets"
        : s.store.boardHistoryOpen
          ? "desktop.showMoreCompletedTickets"
          : "desktop.showMoreActiveTickets",
    );

  return (
    <section
      class="kanban-desktop @container/board relative flex min-h-0 min-w-0 flex-1 flex-col border-0 bg-transparent shadow-none transition-[opacity,filter] duration-[var(--duration-normal)] ease-standard focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&.obscured]:opacity-55 [&.obscured]:[filter:saturate(0.7)_blur(1px)]"
      aria-label={t("desktop.ticketBoardAria")}
      tabindex="-1"
    >
      <Show
        when={s.board.selectedProject()}
        fallback={
          s.planning.projectsQuery.loading() || s.routeProjectID() ? null : (
            <DesktopEmpty
              hasProjects={(s.planning.projects()?.length ?? 0) > 0}
              onChoose={() => s.windowState.setActiveMenu("project-menu")}
              onCreate={
                s.projectSetup
                  ? () => {
                      s.windowState.closeMenus();
                      s.projectSetup?.open();
                    }
                  : undefined
              }
            />
          )
        }
      >
        {s.store.boardHistoryOpen && (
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
                onClick={() =>
                  s.setStore((st) => {
                    st.boardHistoryOpen = false;
                  })
                }
              >
                {t("desktop.returnToActiveWork")}
              </button>
            </div>
          </div>
        )}

        <TicketBoardContents
          tickets={s.board.scopedTickets()}
          epics={s.board.epicList()}
          archivedTickets={s.board.historyTickets()}
          historyOpen={s.store.boardHistoryOpen}
          pending={s.pending()}
          selectedTicketID={s.selectedTicketID()}
          stage={s.board.lane}
          status={s.board.boardStatus}
          blockers={s.board.blockersFor}
          reference={ticketReference}
          onSelect={(ticketID, beside) => {
            const pid = s.selectedProjectID();
            if (beside && pid && !s.windowState.narrowViewport()) {
              s.windowState.showStage();
              void s.nav.navigate({
                to: "/projects/$projectId/tickets/$ticketId",
                params: { projectId: pid, ticketId: ticketID },
                search: { beside: "board" },
              });
              return;
            }
            s.nav.selectTicket(ticketID);
          }}
          onCreateTicket={() => s.commands.project.openTicketDraft()}
          needsYouItems={s.inbox
            .allNeedsYou()
            .filter((i) => !s.selectedProjectID() || i.projectId === s.selectedProjectID())}
          onOpenInboxItem={(item) => void s.inbox.open(item)}
          canMoveToStage={canMoveToStage}
          onMoveToStage={moveToStage}
          epicID={s.planning.selectedEpicID()}
          onEpic={s.planning.setSelectedEpicID}
          onSaveEpic={saveEpic}
          ticketsIncomplete={
            s.planning.boardQuery.loading() ||
            (s.planning.tickets()?.length ?? 0) > s.planning.ticketLimit() ||
            (s.planning.history()?.length ?? 0) > s.planning.historyLimit()
          }
        />

        {boardHasMore() && (
          <div class="home-board-more flex justify-center pt-2 pb-24">
            <Button
              variant="quiet"
              size="md"
              class="home-board-more-button"
              disabled={s.planning.boardQuery.loading()}
              onClick={() =>
                s.store.boardHistoryOpen
                  ? s.planning.setHistoryLimit((l) => l + 50)
                  : s.planning.setTicketLimit((l) => l + 200)
              }
            >
              {boardPageLabel()}
            </Button>
          </div>
        )}
      </Show>
    </section>
  );
}
