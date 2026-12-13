import type { Accessor } from "solid-js";
import type { z } from "zod";
import type { DesktopBackgroundKey } from "#domain/interface";
import type { knowledgeIcons } from "#domain/knowledge";
import type {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  PlanningDependency,
  PlanningEpic,
  PlanningFindTicketsSnapshot,
  PlanningKnowledgeOutlineSnapshot,
  PlanningKnowledgePage,
  PlanningKnowledgePageOutline,
  PlanningProject,
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
  PlanningTicket,
  PlanningTrashSnapshot,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import {
  addPlanningTicketDependency,
  assignPlanningTicketEpic,
  createPlanningEpic,
  createPlanningTicket,
  findPlanningTickets,
  getPlanningBoard,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getPlanningProjects,
  getPlanningTrash,
  movePlanningKnowledgePage,
  movePlanningTicket,
  removePlanningTicketDependency,
  setPlanningKnowledgePageIcon,
  setProjectBackground,
  updatePlanningEpic,
} from "../../platform/server-functions/planning";
import { serverCall } from "../../platform/server-functions/result";

import type { PlanningQueryError } from "./planning-state";

export const PRELOAD_FRESH_MS = 30_000;

export type PlanningQueryStatus = "loading" | "refreshing" | "ready";

export interface PlanningQueryResult<T> {
  readonly data: Accessor<T>;
  readonly loading: Accessor<boolean>;
  readonly error: Accessor<PlanningQueryError | undefined>;
  readonly retry: () => void;
}

export interface PlanningBoardQueryParams {
  readonly projectId: string;
  readonly activeLimit: number;
  readonly historyLimit: number;
}

export interface PlanningTrashQueryParams {
  readonly projectId: string;
  readonly limit: number;
}

export interface PlanningFindTicketsQueryParams {
  readonly projectId: string;
  readonly text: string;
}

export interface PlanningKnowledgePageQueryParams {
  readonly projectId: string;
  readonly pageId: string;
}

export interface PlanningTransport {
  listProjects(signal?: AbortSignal): Promise<PlanningProjectsSnapshot>;
  getProjectBoard(
    input: PlanningBoardQueryParams,
    signal?: AbortSignal,
  ): Promise<PlanningProjectBoardSnapshot>;
  listTrashTickets(
    input: PlanningTrashQueryParams,
    signal?: AbortSignal,
  ): Promise<PlanningTrashSnapshot>;
  findTickets(
    input: PlanningFindTicketsQueryParams,
    signal?: AbortSignal,
  ): Promise<PlanningFindTicketsSnapshot>;
  listKnowledgeOutline(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<PlanningKnowledgeOutlineSnapshot>;
  getKnowledgePage(
    projectId: string,
    pageId: string,
    signal?: AbortSignal,
  ): Promise<PlanningKnowledgePage | null>;
  setProjectBackground(input: z.input<typeof projectBackgroundInput>): Promise<PlanningProject>;
  createTicket(input: z.input<typeof createTicketInput>): Promise<PlanningTicket>;
  moveTicket(input: z.input<typeof moveTicketInput>): Promise<PlanningTicket>;
  assignTicketEpic(input: z.input<typeof assignTicketEpicInput>): Promise<PlanningTicket>;
  createEpic(input: z.input<typeof createEpicInput>): Promise<PlanningEpic>;
  updateEpic(input: z.input<typeof updateEpicInput>): Promise<PlanningEpic>;
  addTicketDependency(
    input: z.input<typeof ticketDependencyInput>,
  ): Promise<{ dependency: PlanningDependency; version: number }>;
  removeTicketDependency(
    input: z.input<typeof ticketDependencyInput>,
  ): Promise<{ ticketId: string; prerequisiteId: string; version: number }>;
  moveKnowledgePage(
    input: z.input<typeof moveKnowledgePageInput>,
  ): Promise<{ pageId: string; parentId: string | null; version: number }>;
  setKnowledgePageIcon(
    input: z.input<typeof knowledgePageIconInput>,
  ): Promise<{ pageId: string; icon: (typeof knowledgeIcons)[number]; version: number }>;
}

export interface PlanningMutators {
  readonly projects: {
    setBackground(input: z.input<typeof projectBackgroundInput>): Promise<PlanningProject>;
  };
  readonly tickets: {
    create(input: z.input<typeof createTicketInput>): Promise<PlanningTicket>;
    move(input: z.input<typeof moveTicketInput>): Promise<PlanningTicket>;
    assignEpic(input: z.input<typeof assignTicketEpicInput>): Promise<PlanningTicket>;
  };
  readonly epics: {
    create(input: z.input<typeof createEpicInput>): Promise<PlanningEpic>;
    update(input: z.input<typeof updateEpicInput>): Promise<PlanningEpic>;
  };
  readonly dependencies: {
    add(
      input: z.input<typeof ticketDependencyInput>,
    ): Promise<{ dependency: PlanningDependency; version: number }>;
    remove(
      input: z.input<typeof ticketDependencyInput>,
    ): Promise<{ ticketId: string; prerequisiteId: string; version: number }>;
  };
  readonly knowledge: {
    move(
      input: z.input<typeof moveKnowledgePageInput>,
    ): Promise<{ pageId: string; parentId: string | null; version: number }>;
    setIcon(input: z.input<typeof knowledgePageIconInput>): Promise<{
      pageId: string;
      icon: (typeof knowledgeIcons)[number];
      version: number;
    }>;
  };
}

export type PendingBackgroundEntry = {
  readonly seq: number;
  readonly key: DesktopBackgroundKey;
  readonly previousKey: DesktopBackgroundKey | undefined;
};

export type PageOrderSnapshot = {
  readonly id: string;
  readonly parentId: string | null;
  readonly sortOrder: number;
  readonly version: number;
  readonly bumpedVersion: number;
};

export type KnowledgeIconValue = (typeof knowledgeIcons)[number];

export const defaultPlanningTransport: PlanningTransport = {
  listProjects: (signal) =>
    serverCall(getPlanningProjects({ ...(signal ? { signal } : {}), data: [] })),
  getProjectBoard: (input, signal) =>
    serverCall(getPlanningBoard({ ...(signal ? { signal } : {}), data: [input] })),
  listTrashTickets: (input, signal) =>
    serverCall(getPlanningTrash({ ...(signal ? { signal } : {}), data: [input] })),
  findTickets: (input, signal) =>
    serverCall(findPlanningTickets({ ...(signal ? { signal } : {}), data: [input] })),
  listKnowledgeOutline: (projectId, signal) =>
    serverCall(getPlanningKnowledgeOutline({ ...(signal ? { signal } : {}), data: [projectId] })),
  getKnowledgePage: (projectId, pageId, signal) =>
    serverCall(
      getPlanningKnowledgePage({ ...(signal ? { signal } : {}), data: [projectId, pageId] }),
    ),
  setProjectBackground: (input) => serverCall(setProjectBackground({ data: [input] })),
  createTicket: (input) => serverCall(createPlanningTicket({ data: [input] })),
  moveTicket: (input) => serverCall(movePlanningTicket({ data: [input] })),
  assignTicketEpic: (input) => serverCall(assignPlanningTicketEpic({ data: [input] })),
  createEpic: (input) => serverCall(createPlanningEpic({ data: [input] })),
  updateEpic: (input) => serverCall(updatePlanningEpic({ data: [input] })),
  addTicketDependency: (input) => serverCall(addPlanningTicketDependency({ data: [input] })),
  removeTicketDependency: (input) => serverCall(removePlanningTicketDependency({ data: [input] })),
  moveKnowledgePage: (input) => serverCall(movePlanningKnowledgePage({ data: [input] })),
  setKnowledgePageIcon: (input) => serverCall(setPlanningKnowledgePageIcon({ data: [input] })),
};

export const EMPTY_PROJECTS: PlanningProjectsSnapshot = { projects: [], memberships: [] };
export const EMPTY_BOARD: PlanningProjectBoardSnapshot = {
  activeTickets: [],
  historyTickets: [],
  prerequisiteTickets: [],
  epics: [],
  dependencies: [],
};

export function planningRowKey(item: unknown): unknown {
  if (!item || typeof item !== "object") return undefined;
  if ("id" in item && typeof item.id === "string") return item.id;
  if ("ticketId" in item && "prerequisiteId" in item) {
    return `${String(item.ticketId)}:${String(item.prerequisiteId)}`;
  }
  if ("projectId" in item && "userId" in item) {
    return `${String(item.projectId)}:${String(item.userId)}`;
  }
  return undefined;
}

export function isAbortError(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return cause instanceof DOMException && cause.name === "AbortError";
}

export function isUnauthenticated(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  if ("status" in cause && (cause as { status?: unknown }).status === 401) return true;
  if ("code" in cause && (cause as { code?: unknown }).code === "unauthenticated") return true;
  return false;
}

function isHistoryState(state: PlanningTicket["state"]): boolean {
  return state === "done" || state === "cancelled";
}

export function sortEpicsInPlace(epics: PlanningEpic[]) {
  epics.sort((a, b) => a.title.localeCompare(b.title));
}

function upsertTicketInList(list: PlanningTicket[], next: PlanningTicket) {
  const index = list.findIndex((item) => item.id === next.id);
  if (index >= 0) list[index] = next;
  else list.unshift(next);
}

export function removeTicketFromList(list: PlanningTicket[], ticketId: string) {
  const index = list.findIndex((item) => item.id === ticketId);
  if (index >= 0) list.splice(index, 1);
}

export function findTicketInBoard(
  board: PlanningProjectBoardSnapshot,
  ticketId: string,
): PlanningTicket | undefined {
  return (
    board.activeTickets.find((item) => item.id === ticketId) ??
    board.historyTickets.find((item) => item.id === ticketId)
  );
}

export function upsertTicketInBoard(draft: PlanningProjectBoardSnapshot, ticket: PlanningTicket) {
  const inHistory = isHistoryState(ticket.state);
  removeTicketFromList(inHistory ? draft.activeTickets : draft.historyTickets, ticket.id);
  upsertTicketInList(inHistory ? draft.historyTickets : draft.activeTickets, ticket);
  const prereqIndex = draft.prerequisiteTickets.findIndex((item) => item.id === ticket.id);
  if (prereqIndex >= 0) draft.prerequisiteTickets[prereqIndex] = ticket;
}

export function updateTicketInBoard(
  draft: PlanningProjectBoardSnapshot,
  ticketId: string,
  apply: (ticket: PlanningTicket, bucket: PlanningTicket[], index: number) => void,
) {
  for (const bucket of [draft.activeTickets, draft.historyTickets, draft.prerequisiteTickets]) {
    const index = bucket.findIndex((item) => item.id === ticketId);
    const item = index >= 0 ? bucket[index] : undefined;
    if (item) apply(item, bucket, index);
  }
}

export async function runOptimisticMutation<TArgs, TState, TResult>(options: {
  readonly schema: { parse(input: unknown): TArgs };
  readonly input: unknown;
  readonly onUnauthorized: () => void;
  readonly begin?: (args: TArgs) => void;
  readonly finish?: (args: TArgs) => void;
  readonly optimistic: (args: TArgs) => TState;
  readonly execute: (args: TArgs) => Promise<TResult>;
  readonly commit: (args: TArgs, result: TResult, state: TState) => void;
  readonly rollback: (args: TArgs, state: TState) => void;
}): Promise<TResult> {
  const args = options.schema.parse(options.input);
  const state = options.optimistic(args);
  options.begin?.(args);
  try {
    const result = await options.execute(args);
    options.commit(args, result, state);
    return result;
  } catch (cause) {
    if (isUnauthenticated(cause)) options.onUnauthorized();
    else options.rollback(args, state);
    throw cause;
  } finally {
    options.finish?.(args);
  }
}

export function collectPageOrderSnapshots(
  pages: readonly PlanningKnowledgePageOutline[],
  order: readonly string[],
  parentId: string | null,
): PageOrderSnapshot[] {
  const snapshots: PageOrderSnapshot[] = [];
  for (const [sortOrder, id] of order.entries()) {
    const page = pages.find((item) => item.id === id);
    if (page && (page.sortOrder !== sortOrder || page.parentId !== parentId)) {
      snapshots.push({
        id,
        parentId: page.parentId,
        sortOrder: page.sortOrder,
        version: page.version,
        bumpedVersion: page.version + 1,
      });
    }
  }
  return snapshots;
}
