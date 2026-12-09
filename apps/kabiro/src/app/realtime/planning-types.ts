import type { Accessor } from "solid-js";
import type { z } from "zod";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import type { knowledgeIcons } from "#domain/knowledge/page-tree";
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
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  movePlanningKnowledgePage,
  setPlanningKnowledgePageIcon,
} from "../../platform/server-functions/knowledge";
import {
  getPlanningProjects,
  setProjectBackground,
} from "../../platform/server-functions/projects";
import { serverCall } from "../../platform/server-functions/result";
import {
  addPlanningTicketDependency,
  assignPlanningTicketEpic,
  createPlanningEpic,
  createPlanningTicket,
  findPlanningTickets,
  getPlanningBoard,
  getPlanningTrash,
  movePlanningTicket,
  removePlanningTicketDependency,
  updatePlanningEpic,
} from "../../platform/server-functions/tickets";
import type {
  PlanningMutationHandle,
  PlanningQueryCompleteness,
  PlanningQueryError,
} from "./planning-state";

export const PLANNING_CACHE_SCHEMA_VERSION = "v1";
export const PRELOAD_FRESH_MS = 30_000;

export interface PlanningQueryResult<T> {
  readonly data: Accessor<T>;
  readonly completeness: Accessor<PlanningQueryCompleteness>;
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
  ): Promise<{ pageId: string; parentId: string | null; metadataVersion: number }>;
  setKnowledgePageIcon(
    input: z.input<typeof knowledgePageIconInput>,
  ): Promise<{ pageId: string; icon: (typeof knowledgeIcons)[number]; metadataVersion: number }>;
}

export interface PlanningMutators {
  readonly projects: {
    setBackground(
      input: z.input<typeof projectBackgroundInput>,
    ): PlanningMutationHandle<PlanningProject>;
  };
  readonly tickets: {
    create(input: z.input<typeof createTicketInput>): PlanningMutationHandle<PlanningTicket>;
    move(input: z.input<typeof moveTicketInput>): PlanningMutationHandle<PlanningTicket>;
    assignEpic(
      input: z.input<typeof assignTicketEpicInput>,
    ): PlanningMutationHandle<PlanningTicket>;
  };
  readonly epics: {
    create(input: z.input<typeof createEpicInput>): PlanningMutationHandle<PlanningEpic>;
    update(input: z.input<typeof updateEpicInput>): PlanningMutationHandle<PlanningEpic>;
  };
  readonly dependencies: {
    add(
      input: z.input<typeof ticketDependencyInput>,
    ): PlanningMutationHandle<{ dependency: PlanningDependency; version: number }>;
    remove(
      input: z.input<typeof ticketDependencyInput>,
    ): PlanningMutationHandle<{ ticketId: string; prerequisiteId: string; version: number }>;
  };
  readonly knowledge: {
    move(
      input: z.input<typeof moveKnowledgePageInput>,
    ): PlanningMutationHandle<{ pageId: string; parentId: string | null; metadataVersion: number }>;
    setIcon(input: z.input<typeof knowledgePageIconInput>): PlanningMutationHandle<{
      pageId: string;
      icon: (typeof knowledgeIcons)[number];
      metadataVersion: number;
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
  readonly metadataVersion: number;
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

export function isHistoryState(state: PlanningTicket["state"]): boolean {
  return state === "done" || state === "cancelled";
}

export function sortEpicsInPlace(epics: PlanningEpic[]) {
  epics.sort((a, b) => a.title.localeCompare(b.title));
}

export function upsertTicketInList(list: PlanningTicket[], next: PlanningTicket) {
  const index = list.findIndex((item) => item.id === next.id);
  if (index >= 0) list[index] = next;
  else list.unshift(next);
}

export function removeTicketFromList(list: PlanningTicket[], ticketId: string) {
  const index = list.findIndex((item) => item.id === ticketId);
  if (index >= 0) list.splice(index, 1);
}

export function applyMovedTicketToBoard(
  draft: PlanningProjectBoardSnapshot,
  moved: PlanningTicket,
  wasInHistory: boolean,
) {
  const targetHistory = isHistoryState(moved.state);
  if (targetHistory === wasInHistory) {
    const bucket = targetHistory ? draft.historyTickets : draft.activeTickets;
    const row = bucket.find((item) => item.id === moved.id);
    if (row) {
      row.state = moved.state;
      row.version = moved.version;
      row.updatedAt = moved.updatedAt;
    }
  } else if (targetHistory) {
    removeTicketFromList(draft.activeTickets, moved.id);
    upsertTicketInList(draft.historyTickets, moved);
  } else {
    removeTicketFromList(draft.historyTickets, moved.id);
    upsertTicketInList(draft.activeTickets, moved);
  }
  const prereq = draft.prerequisiteTickets.find((item) => item.id === moved.id);
  if (prereq) {
    prereq.state = moved.state;
    prereq.version = moved.version;
    prereq.updatedAt = moved.updatedAt;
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
        metadataVersion: page.metadataVersion,
        bumpedVersion: page.metadataVersion + 1,
      });
    }
  }
  return snapshots;
}

export function rejectedHandle<T>(cause: unknown): PlanningMutationHandle<T> {
  const rejected = Promise.reject<T>(cause);
  // Prevent unhandled rejection noise when caller awaits client before server.
  void rejected.catch(() => {});
  return {
    client: Promise.reject(cause),
    server: rejected,
  };
}
