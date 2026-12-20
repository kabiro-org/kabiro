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
import { ticketReference } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import { t } from "../i18n/client";
import { createKeyedListProjection } from "../realtime/reads";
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

export function searchTickets(
  tickets: readonly Ticket[],
  query: string,
  options?: {
    limit?: number;
    scoreOffset?: (ticket: Ticket) => number;
    extraText?: (ticket: Ticket) => string;
  },
): Ticket[] {
  const needle = query.trim().toLocaleLowerCase();
  const ranked: Array<{ ticket: Ticket; score: number }> = [];
  for (const ticket of tickets) {
    if (ticket.trashedAt) continue;
    const base = options?.scoreOffset?.(ticket) ?? 0;
    if (!needle) {
      ranked.push({ ticket, score: base });
      continue;
    }
    const [ref, title] = [
      ticketReference(ticket.id).toLocaleLowerCase(),
      ticket.title.toLocaleLowerCase(),
    ];
    const matchScore =
      ref === needle
        ? -30
        : ref.startsWith(needle) || ref.slice(4).startsWith(needle)
          ? -20
          : title.startsWith(needle)
            ? -10
            : ref.includes(needle) ||
                title.includes(needle) ||
                options?.extraText?.(ticket).toLocaleLowerCase().includes(needle)
              ? 0
              : undefined;
    if (matchScore !== undefined) ranked.push({ ticket, score: base + matchScore });
  }
  ranked.sort((a, b) => a.score - b.score);
  return (options?.limit ? ranked.slice(0, options.limit) : ranked).map((e) => e.ticket);
}

export function createBoardProjection(deps: {
  changes: Accessor<Change[]>;
  dependencies: ReturnType<typeof createProjectPlanning>["dependencies"];
  attempts: Accessor<RuntimeAttempt[]>;
  projects: ReturnType<typeof createProjectPlanning>["projects"];
  selectedProjectID: Accessor<string | undefined>;
  projectSearchQuery: Accessor<string>;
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
  const ticketIndex = createMemo(() => buildTicketIndex(ticketList()));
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
    const change = changeFor(ticket.id);
    return {
      ticketState: ticket.state,
      changeState: change?.state,
      verificationState: change?.verificationState,
      buildTurnState: change?.buildTurnState,
      buildTurnPurpose: change?.buildTurnPurpose,
      implementationState: change?.implementationState,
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
    filteredProjects: createMemo(() => {
      const q = deps.projectSearchQuery().trim().toLocaleLowerCase();
      return q
        ? projectsStore.filter((p) => `${p.name} ${p.slug}`.toLocaleLowerCase().includes(q))
        : projectsStore;
    }),
  };
}
