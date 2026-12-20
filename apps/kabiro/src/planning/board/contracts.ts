import { z } from "zod";
import type { DesktopBackgroundKey } from "#domain/interface";
import {
  type knowledgeIcons,
  knowledgePageIconInput,
  moveKnowledgePageInput,
} from "#domain/knowledge";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  moveTicketInput,
  projectBackgroundInput,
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
  moveTicketInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
};

const limitField = (fallback: number) => z.int().positive().max(1000).default(fallback);

export const planningBoardQueryInput = z.strictObject({
  projectId: z.uuid(),
  activeLimit: limitField(201),
  historyLimit: limitField(51),
});
export const planningTrashQueryInput = z.strictObject({
  projectId: z.uuid(),
  limit: limitField(51),
});
export const planningFindTicketsQueryInput = z.strictObject({
  projectId: z.uuid(),
  text: z.string().max(200),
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
  convertedToEpicId: string | null;
  responsibleUserId: string | null;
  approvedRequirementRevisionId: string | null;
  approvedTechnicalDesignRevisionId: string | null;
  requirementApprovedBy: string | null;
  requirementApprovedAt: number | null;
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

export interface PlanningKnowledgePage extends PlanningKnowledgePageOutline {
  currentRevision?:
    | {
        id: string;
        pageId: string;
        ordinal: number;
        title: string;
        body: string;
        createdAt: number;
      }
    | undefined;
}

export interface PlanningProjectsSnapshot {
  projects: PlanningProject[];
  memberships: Array<{
    projectId: string;
    userId: string;
    role: "developer" | "product-contributor";
    manageProject: boolean;
  }>;
}

export interface PlanningProjectBoardSnapshot {
  activeTickets: PlanningTicket[];
  historyTickets: PlanningTicket[];
  prerequisiteTickets: PlanningTicket[];
  epics: PlanningEpic[];
  dependencies: Array<{
    projectId: string;
    ticketId: string;
    prerequisiteId: string;
    createdBy: string;
    createdAt: number;
  }>;
}

export interface PlanningTrashSnapshot {
  tickets: PlanningTicket[];
}

export interface PlanningKnowledgeOutlineSnapshot {
  pages: PlanningKnowledgePageOutline[];
}

export type TicketSearchToken = { readonly pattern: string; readonly idPrefix?: string };

export function parseTicketSearchTokens(text: string): TicketSearchToken[] {
  const tokens: TicketSearchToken[] = [];
  for (const term of text.trim().split(/\s+/).filter(Boolean).slice(0, 12)) {
    if (/^tck-?$/i.test(term)) continue;
    const idPrefix =
      /^tck-([0-9a-f]{1,6})$/i.exec(term)?.[1]?.toLowerCase() ??
      (/^[0-9a-f]{6}$/i.test(term) ? term.toLowerCase() : undefined);
    const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    tokens.push(idPrefix ? { pattern, idPrefix } : { pattern });
  }
  return tokens;
}
