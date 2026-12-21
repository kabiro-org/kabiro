import type { Accessor } from "solid-js";
import { createMemo } from "solid-js";
import { type BoardStage, ticketBoardStage, ticketBoardStatus } from "#domain/interface";
import {
  dependencyWouldCycle,
  type PrerequisiteView,
  prerequisiteIsDelivered,
} from "#domain/ticket";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { Ticket } from "../../planning/tickets/contracts";
import { t } from "../i18n/client";
import { createKeyedListProjection } from "../realtime/reads";
import type { TicketDetail } from "./kabiro-workspace-state";

export function createBoardProjection(deps: {
  changes: Accessor<TicketDeliverySummary[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  selectedProjectID: Accessor<string | undefined>;
  planning: ReturnType<typeof createProjectPlanning>;
  trashTickets: Accessor<readonly Ticket[] | undefined>;
  detail: Accessor<TicketDetail | undefined>;
  boardHistoryOpen: Accessor<boolean>;
}) {
  const { planning } = deps;
  const activeTicketsStore = createKeyedListProjection<Ticket>(
    () => (planning.tickets() as Ticket[] | undefined)?.slice(0, planning.ticketLimit()) ?? [],
  );
  const retainedTicketsStore = createKeyedListProjection<Ticket>(
    () => (planning.history() as Ticket[] | undefined)?.slice(0, planning.historyLimit()) ?? [],
  );
  const projectsStore = createKeyedListProjection(() => planning.projects() ?? []);
  const epicsStore = createKeyedListProjection(() => planning.epics() ?? []);

  const ticketList = createMemo(() => {
    const selected = deps.detail()?.ticket;
    return [
      ...new Map(
        [
          ...activeTicketsStore,
          ...retainedTicketsStore,
          ...((planning.prerequisiteTickets() as Ticket[] | undefined) ?? []),
          ...((deps.trashTickets() as Ticket[] | undefined) ?? []),
          ...(selected ? [selected] : []),
        ].map((tk) => [tk.id, tk]),
      ).values(),
    ];
  });
  const ticketIndex = createMemo(() => ({
    byID: new Map(ticketList().map((tk) => [tk.id, tk])),
  }));
  const changesByTicket = createMemo(() => new Map(deps.changes().map((c) => [c.id, c])));
  const changeFor = (ticketID: string) => changesByTicket().get(ticketID);

  const prerequisitesByTicket = createMemo(() => {
    const byId = ticketIndex().byID;
    const result = new Map<string, PrerequisiteView[]>();
    for (const edge of planning.dependencies() ?? []) {
      const ticket = byId.get(edge.prerequisiteId);
      if (!ticket) continue;
      const list = result.get(edge.ticketId) ?? [];
      list.push({
        id: ticket.id,
        title: ticket.title,
        state: ticket.state,
        delivered: prerequisiteIsDelivered({
          ticketState: ticket.state,
          deliveryState: changeFor(ticket.id)?.deliveryState,
        }),
      });
      result.set(edge.ticketId, list);
    }
    return result;
  });

  const prerequisitesFor = (ticketID: string) => prerequisitesByTicket().get(ticketID) ?? [];
  const stageInput = (ticket: Ticket) => {
    const c = changeFor(ticket.id);
    return {
      ticketState: ticket.state,
      changeState: c?.state,
      verificationState: c?.verificationState,
      buildTurnState: c?.buildTurnState,
      buildTurnPurpose: c?.buildTurnPurpose,
    };
  };
  const lane = (ticket: Ticket): BoardStage | "history" => ticketBoardStage(stageInput(ticket));
  const scopedTickets = createMemo(() => [...activeTicketsStore, ...retainedTicketsStore]);
  const boardHasMore = () =>
    deps.boardHistoryOpen()
      ? (planning.history()?.length ?? 0) > planning.historyLimit()
      : (planning.tickets()?.length ?? 0) > planning.ticketLimit();
  const boardPageLoading = () => planning.boardQuery.loading();

  return {
    selectedProject: createMemo(() => projectsStore.find((p) => p.id === deps.selectedProjectID())),
    ticketList,
    ticketIndex,
    changeFor,
    stagingRuntimeFor: (projectID: string) =>
      deps
        .attempts()
        .find(
          (a) =>
            a.projectId === projectID &&
            a.runtimeKind === "staging" &&
            a.currentStaging === true &&
            !["stopped", "failed"].includes(a.state),
        ),
    epicList: () => epicsStore,
    prerequisitesFor,
    dependencyCandidates(ticketID: string) {
      const edges = planning.dependencies() ?? [];
      const linked = new Set(
        edges.filter((e) => e.ticketId === ticketID).map((e) => e.prerequisiteId),
      );
      return ticketList()
        .filter(
          (tk) =>
            tk.id !== ticketID &&
            !linked.has(tk.id) &&
            !dependencyWouldCycle(edges, ticketID, tk.id),
        )
        .sort((a, b) => a.title.localeCompare(b.title));
    },
    blockersFor: (ticketID: string) => prerequisitesFor(ticketID).filter((p) => !p.delivered),
    historyTickets: createMemo(() => scopedTickets().filter((tk) => lane(tk) === "history")),
    boardHasMore,
    boardPageLoading,
    boardPageLabel: () => {
      const hist = deps.boardHistoryOpen();
      return t(
        boardPageLoading()
          ? hist
            ? "desktop.loadingCompletedTickets"
            : "desktop.loadingActiveTickets"
          : hist
            ? "desktop.showMoreCompletedTickets"
            : "desktop.showMoreActiveTickets",
      );
    },
    boardStatus: (ticket: Ticket) => ticketBoardStatus(stageInput(ticket)),
    scopedTickets,
    lane,
  };
}
