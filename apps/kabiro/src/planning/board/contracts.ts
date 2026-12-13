import { z } from "zod";
import { type DesktopBackgroundKey, desktopBackgroundKeys } from "#domain/interface";
import {
  type knowledgeIcons,
  knowledgePageIconInput,
  moveKnowledgePageInput,
} from "#domain/knowledge";
import { posInt } from "#domain/schema-primitives";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  type TicketState,
  ticketDependencyInput,
  updateEpicInput,
} from "#domain/ticket";

export {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  ticketDependencyInput,
  updateEpicInput,
};

export const projectBackgroundInput = z.strictObject({
  projectId: z.uuid(),
  desktopBackgroundKey: z.enum(desktopBackgroundKeys, {
    error: "Choose a background from the Project artwork collection",
  }),
});

export const moveTicketInput = z.strictObject({
  projectId: z.uuid(),
  ticketId: z.uuid(),
  expectedVersion: posInt,
  state: z.enum(["inbox", "backlog", "ready", "cancelled"], {
    error: "Ticket planning state is unsupported",
  }),
});

export const planningBoardQueryInput = z.strictObject({
  projectId: z.uuid(),
  activeLimit: z.int().positive().max(1000).default(201),
  historyLimit: z.int().positive().max(1000).default(51),
});

export const planningTrashQueryInput = z.strictObject({
  projectId: z.uuid(),
  limit: z.int().positive().max(1000).default(51),
});

export const planningFindTicketsQueryInput = z.strictObject({
  projectId: z.uuid(),
  text: z.string().max(200),
});

export const planningKnowledgeOutlineQueryInput = z.strictObject({
  projectId: z.uuid(),
});

export const planningKnowledgePageQueryInput = z.strictObject({
  projectId: z.uuid(),
  pageId: z.uuid(),
});

export interface PlanningProject {
  id: string;
  slug: string;
  name: string;
  repositoryUrl: string;
  defaultBranch: string;
  actorTemplatePath: string;
  createdAt: number;
  updatedAt: number;
  desktopBackgroundKey: DesktopBackgroundKey;
}

export interface PlanningMembership {
  projectId: string;
  userId: string;
  role: "developer" | "product-contributor";
  manageProject: boolean;
}

export interface PlanningEpic {
  id: string;
  projectId: string;
  parentId: string | null;
  title: string;
  description: string;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface PlanningTicket {
  id: string;
  projectId: string;
  title: string;
  description: string;
  state: TicketState;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  epicId: string | null;
  trashedAt: number | null;
  trashStopPending: boolean;
  trashError: string | null;
  convertedToEpicId: string | null;
  responsibleUserId: string | null;
  approvedRequirementRevisionId: string | null;
  approvedTechnicalDesignRevisionId: string | null;
  requirementApprovedBy: string | null;
  requirementApprovedAt: number | null;
}

export interface PlanningDependency {
  projectId: string;
  ticketId: string;
  prerequisiteId: string;
  createdBy: string;
  createdAt: number;
}

export interface PlanningKnowledgePageOutline {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  state: "active" | "archived";
  version: number;
  currentRevisionId: string | null;
  createdAt: number;
  updatedAt: number;
  parentId: string | null;
  sortOrder: number;
  icon: (typeof knowledgeIcons)[number];
}

export interface PlanningKnowledgeRevision {
  id: string;
  pageId: string;
  ordinal: number;
  title: string;
  body: string;
  createdAt: number;
}

export interface PlanningKnowledgePage extends PlanningKnowledgePageOutline {
  currentRevision?: PlanningKnowledgeRevision | undefined;
}

export interface PlanningProjectsSnapshot {
  projects: PlanningProject[];
  memberships: PlanningMembership[];
}

export interface PlanningProjectBoardSnapshot {
  activeTickets: PlanningTicket[];
  historyTickets: PlanningTicket[];
  prerequisiteTickets: PlanningTicket[];
  epics: PlanningEpic[];
  dependencies: PlanningDependency[];
}

export interface PlanningTrashSnapshot {
  tickets: PlanningTicket[];
}

export interface PlanningFindTicketsSnapshot {
  tickets: PlanningTicket[];
}

export interface PlanningKnowledgeOutlineSnapshot {
  pages: PlanningKnowledgePageOutline[];
}

export type TicketSearchToken = {
  readonly pattern: string;
  readonly idRange?: {
    readonly min: string;
    readonly maxExclusive?: string;
  };
};

export function parseTicketSearchTokens(text: string): TicketSearchToken[] {
  const tokens: TicketSearchToken[] = [];
  for (const term of text.trim().split(/\s+/).filter(Boolean).slice(0, 12)) {
    if (/^tck-?$/i.test(term)) continue;
    const reference =
      /^tck-([0-9a-f]{1,6})$/i.exec(term)?.[1]?.toLowerCase() ??
      (/^[0-9a-f]{6}$/i.test(term) ? term.toLowerCase() : undefined);
    const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    if (reference) {
      const uuidFor = (value: string) => `${value.padEnd(8, "0")}-0000-0000-0000-000000000000`;
      const end = (parseInt(reference, 16) + 1).toString(16).padStart(reference.length, "0");
      tokens.push({
        pattern,
        idRange:
          end.length > reference.length
            ? { min: uuidFor(reference) }
            : { min: uuidFor(reference), maxExclusive: uuidFor(end) },
      });
    } else {
      tokens.push({ pattern });
    }
  }
  return tokens;
}
