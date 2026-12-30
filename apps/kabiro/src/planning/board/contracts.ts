import { z } from "zod";
import type { DesktopBackgroundKey } from "#domain/interface";
import { type knowledgeIcons, moveKnowledgePageInput } from "#domain/knowledge";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  type EpicRunState,
  epicRunInput,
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
  epicRunInput,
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

export interface PlanningProject {
  id: string;
  slug: string;
  name: string;
  repositoryUrl: string;
  defaultBranch: string;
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
  runState: EpicRunState;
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
  responsibleUserId: string | null;
  responsibleName?: string | null | undefined;
  requirementApprovedAt: number | null;
  criteriaCount?: number | undefined;
}

export interface PlanningKnowledgePageOutline {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  parentId: string | null;
  sortOrder: number;
  icon: (typeof knowledgeIcons)[number];
}

export interface PlanningKnowledgePage extends PlanningKnowledgePageOutline {
  body: string;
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

export interface PlanningKnowledgeOutlineSnapshot {
  pages: PlanningKnowledgePageOutline[];
}
