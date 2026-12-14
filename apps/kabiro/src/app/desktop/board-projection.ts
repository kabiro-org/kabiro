import type { Accessor, SourceAccessor } from "solid-js";
import { createMemo } from "solid-js";
import { type BoardStage, ticketBoardStage, ticketBoardStatus } from "#domain/interface";
import { type PrerequisiteView, prerequisiteIsDelivered } from "#domain/ticket";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import { t } from "../i18n/client";
import type { TicketDetail } from "./kabiro-workspace-state";

export interface TicketIndex {
  readonly byID: ReadonlyMap<string, Ticket>;
  readonly byRef: ReadonlyMap<string, Ticket>;
  readonly normalized: readonly { readonly id: string; readonly ticket: Ticket }[];
}

export function buildTicketIndex(tickets: readonly Ticket[]): TicketIndex {
  const byID = new Map<string, Ticket>();
  const byRef = new Map<string, Ticket>();
  const normalized: Array<{ readonly id: string; readonly ticket: Ticket }> = [];
  for (const ticket of tickets) {
    byID.set(ticket.id, ticket);
    if (ticket.trashedAt) continue;
    byRef.set(ticketReference(ticket.id).toUpperCase(), ticket);
    normalized.push({ id: ticket.id.replaceAll("-", "").toUpperCase(), ticket });
  }
  return { byID, byRef, normalized };
}

interface BoardProjectionDependencies {
  changes: Accessor<Change[]>;
  dependencies: ReturnType<typeof createProjectPlanning>["dependencies"];
  attempts: Accessor<RuntimeAttempt[]>;
  projects: ReturnType<typeof createProjectPlanning>["projects"];
  selectedProjectID: SourceAccessor<string | undefined>;
  projectSearchQuery: SourceAccessor<string>;
  tickets: ReturnType<typeof createProjectPlanning>["tickets"];
  ticketLimit: ReturnType<typeof createProjectPlanning>["ticketLimit"];
  history: ReturnType<typeof createProjectPlanning>["history"];
  historyLimit: ReturnType<typeof createProjectPlanning>["historyLimit"];
  prerequisiteTickets: ReturnType<typeof createProjectPlanning>["prerequisiteTickets"];
  trashTickets: ReturnType<typeof createProjectPlanning>["tickets"];
  detail: Accessor<TicketDetail | undefined>;
  epics: ReturnType<typeof createProjectPlanning>["epics"];
  boardHistoryOpen: SourceAccessor<boolean>;
}

export function createBoardProjection(dependencies: BoardProjectionDependencies) {
  const activeTickets = createMemo(
    () =>
      (dependencies.tickets.data() as Ticket[] | undefined)?.slice(0, dependencies.ticketLimit()) ??
      [],
  );

  const retainedTickets = createMemo(
    () =>
      (dependencies.history.data() as Ticket[] | undefined)?.slice(
        0,
        dependencies.historyLimit(),
      ) ?? [],
  );

  const ticketList = createMemo(() => {
    const selected = dependencies.detail()?.ticket;
    return [
      ...new Map(
        [
          ...activeTickets(),
          ...retainedTickets(),
          ...((dependencies.prerequisiteTickets.data() as Ticket[] | undefined) ?? []),
          ...((dependencies.trashTickets.data() as Ticket[] | undefined) ?? []),
          ...(selected ? [selected] : []),
        ].map((ticket) => [ticket.id, ticket]),
      ).values(),
    ];
  });

  const ticketIndex = createMemo(() => buildTicketIndex(ticketList()));

  const changesByTicket = createMemo(
    () => new Map(dependencies.changes().map((change) => [change.ticketId, change])),
  );

  function changeFor(ticketID: string) {
    return changesByTicket().get(ticketID);
  }

  const prerequisitesByTicket = createMemo(() => {
    const byId = ticketIndex().byID;
    const result = new Map<string, PrerequisiteView[]>();
    for (const edge of dependencies.dependencies.data() ?? []) {
      const ticket = byId.get(edge.prerequisiteId);
      if (!ticket) continue;
      const change = changeFor(ticket.id);
      const prerequisite = {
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
      };
      let list = result.get(edge.ticketId);
      if (!list) {
        list = [];
        result.set(edge.ticketId, list);
      }
      list.push(prerequisite);
    }
    return result;
  });

  function prerequisitesFor(ticketID: string) {
    return prerequisitesByTicket().get(ticketID) ?? [];
  }

  function blockersFor(ticketID: string) {
    return prerequisitesFor(ticketID).filter((prerequisite) => !prerequisite.delivered);
  }

  function dependencyCandidates(ticketID: string) {
    const edges = dependencies.dependencies.data() ?? [];
    const dependents = new Map<string, string[]>();
    const linked = new Set<string>();
    for (const edge of edges) {
      if (edge.ticketId === ticketID) linked.add(edge.prerequisiteId);
      let list = dependents.get(edge.prerequisiteId);
      if (!list) {
        list = [];
        dependents.set(edge.prerequisiteId, list);
      }
      list.push(edge.ticketId);
    }
    const ancestors = new Set<string>([ticketID]);
    const stack = [ticketID];
    while (stack.length) {
      const current = stack.pop();
      if (!current) continue;
      for (const dependent of dependents.get(current) ?? []) {
        if (ancestors.has(dependent)) continue;
        ancestors.add(dependent);
        stack.push(dependent);
      }
    }
    return ticketList()
      .filter((ticket) => !linked.has(ticket.id) && !ancestors.has(ticket.id))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  function stagingRuntimeFor(projectID: string) {
    return dependencies
      .attempts()
      .find(
        (attempt) =>
          attempt.projectId === projectID &&
          attempt.runtimeKind === "staging" &&
          attempt.currentStaging === true &&
          !["stopped", "failed"].includes(attempt.state),
      );
  }

  function lane(ticket: Ticket): BoardStage | "history" {
    const change = changeFor(ticket.id);
    return ticketBoardStage({
      ticketState: ticket.state,
      changeState: change?.state,
      verificationState: change?.verificationState,
      buildTurnState: change?.buildTurnState,
      buildTurnPurpose: change?.buildTurnPurpose,
      implementationState: change?.implementationState,
    });
  }

  function boardStatus(ticket: Ticket) {
    const change = changeFor(ticket.id);
    return ticketBoardStatus({
      ticketState: ticket.state,
      changeState: change?.state,
      verificationState: change?.verificationState,
      buildTurnState: change?.buildTurnState,
      buildTurnPurpose: change?.buildTurnPurpose,
      implementationState: change?.implementationState,
    });
  }

  const selectedProject = createMemo(() =>
    dependencies.projects
      .data()
      ?.find((project) => project.id === dependencies.selectedProjectID()),
  );

  const filteredProjects = createMemo(() => {
    const list = dependencies.projects.data() ?? [];
    const query = dependencies.projectSearchQuery().trim().toLocaleLowerCase();
    if (!query) return list;
    return list.filter((project) =>
      `${project.name} ${project.slug}`.toLocaleLowerCase().includes(query),
    );
  });

  const epicList = createMemo(() => dependencies.epics.data() ?? []);

  const scopedTickets = createMemo(() => [...activeTickets(), ...retainedTickets()]);

  const historyTickets = createMemo(() =>
    scopedTickets().filter((ticket) => lane(ticket) === "history"),
  );

  const boardHasMore = () =>
    dependencies.boardHistoryOpen()
      ? (dependencies.history.data()?.length ?? 0) > dependencies.historyLimit()
      : (dependencies.tickets.data()?.length ?? 0) > dependencies.ticketLimit();

  const boardPageLoading = () =>
    (dependencies.boardHistoryOpen() ? dependencies.history : dependencies.tickets).loading();

  const boardPageLabel = () => {
    const historyOpen = dependencies.boardHistoryOpen();
    if (boardPageLoading()) {
      return historyOpen ? t("desktop.loadingCompletedTickets") : t("desktop.loadingActiveTickets");
    }
    if (boardHasMore()) {
      return historyOpen
        ? t("desktop.showMoreCompletedTickets")
        : t("desktop.showMoreActiveTickets");
    }
    return historyOpen ? t("desktop.allCompletedTicketsShown") : t("desktop.allActiveTicketsShown");
  };

  return {
    selectedProject,
    ticketList,
    ticketIndex,
    changeFor,
    stagingRuntimeFor,
    epicList,
    prerequisitesFor,
    dependencyCandidates,
    blockersFor,
    historyTickets,
    boardHasMore,
    boardPageLoading,
    boardPageLabel,
    boardStatus,
    scopedTickets,
    lane,
    filteredProjects,
  };
}
