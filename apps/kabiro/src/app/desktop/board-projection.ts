import type { Accessor } from "solid-js";
import { createMemo } from "solid-js";
import { type BoardStage, ticketBoardStage, ticketBoardStatus } from "#domain/interface";
import {
  dependencyWouldCycle,
  type PrerequisiteView,
  prerequisiteIsDelivered,
} from "#domain/ticket";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import { t } from "../i18n/client";
import { createKeyedListProjection } from "../realtime/reads";
import type { TicketDetail } from "./kabiro-workspace-state";

export function createBoardProjection(deps: {
  changes: Accessor<Change[]>;
  dependencies: ReturnType<typeof createProjectPlanning>["dependencies"];
  attempts: Accessor<RuntimeAttempt[]>;
  projects: ReturnType<typeof createProjectPlanning>["projects"];
  selectedProjectID: Accessor<string | undefined>;
  tickets: ReturnType<typeof createProjectPlanning>["tickets"];
  ticketLimit: ReturnType<typeof createProjectPlanning>["ticketLimit"];
  history: ReturnType<typeof createProjectPlanning>["history"];
  historyLimit: ReturnType<typeof createProjectPlanning>["historyLimit"];
  prerequisiteTickets: ReturnType<typeof createProjectPlanning>["prerequisiteTickets"];
  trashTickets: { data: Accessor<readonly Ticket[] | undefined> };
  detail: Accessor<TicketDetail | undefined>;
  epics: ReturnType<typeof createProjectPlanning>["epics"];
  boardHistoryOpen: Accessor<boolean>;
}) {
  const activeTicketsStore = createKeyedListProjection<Ticket>(
    () => (deps.tickets.data() as Ticket[] | undefined)?.slice(0, deps.ticketLimit()) ?? [],
  );
  const retainedTicketsStore = createKeyedListProjection<Ticket>(
    () => (deps.history.data() as Ticket[] | undefined)?.slice(0, deps.historyLimit()) ?? [],
  );
  const ticketList = createMemo(() => {
    const selected = deps.detail()?.ticket;
    return [
      ...new Map(
        [
          ...activeTicketsStore,
          ...retainedTicketsStore,
          ...((deps.prerequisiteTickets.data() as Ticket[] | undefined) ?? []),
          ...((deps.trashTickets.data() as Ticket[] | undefined) ?? []),
          ...(selected ? [selected] : []),
        ].map((tk) => [tk.id, tk]),
      ).values(),
    ];
  });
  const ticketIndex = createMemo(() => ({
    byID: new Map(ticketList().map((tk) => [tk.id, tk])),
  }));
  const changesByTicket = createMemo(() => new Map(deps.changes().map((c) => [c.ticketId, c])));
  const changeFor = (ticketID: string) => changesByTicket().get(ticketID);

  const prerequisitesByTicket = createMemo(() => {
    const byId = ticketIndex().byID;
    const result = new Map<string, PrerequisiteView[]>();
    for (const edge of deps.dependencies.data() ?? []) {
      const ticket = byId.get(edge.prerequisiteId);
      if (!ticket) continue;
      const change = changeFor(ticket.id);
      const list = result.get(edge.ticketId) ?? [];
      list.push({
        id: ticket.id,
        title: ticket.title,
        state: ticket.state,
        delivered: prerequisiteIsDelivered({
          ticketState: ticket.state,
          changeState: change?.state,
          verificationState: change?.verificationState,
          mergeState: change?.mergeState,
          promotionState: change?.promotionState,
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
      implementationState: c?.implementationState,
    };
  };
  const lane = (ticket: Ticket): BoardStage | "history" => ticketBoardStage(stageInput(ticket));
  const scopedTickets = createMemo(() => [...activeTicketsStore, ...retainedTicketsStore]);
  const boardHasMore = () =>
    deps.boardHistoryOpen()
      ? (deps.history.data()?.length ?? 0) > deps.historyLimit()
      : (deps.tickets.data()?.length ?? 0) > deps.ticketLimit();
  const boardPageLoading = () => (deps.boardHistoryOpen() ? deps.history : deps.tickets).loading();
  const projectsStore = createKeyedListProjection(() => deps.projects.data() ?? []);
  const epicsStore = createKeyedListProjection(() => deps.epics.data() ?? []);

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
      const edges = deps.dependencies.data() ?? [];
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
