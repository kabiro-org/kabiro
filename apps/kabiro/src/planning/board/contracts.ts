import { z } from "zod";
import { desktopBackgroundKeys } from "#domain/interface/background";
import {
  knowledgeIcons,
  knowledgePageIconInput,
  moveKnowledgePageInput,
} from "#domain/knowledge/page-tree";
import { posInt, trimmed } from "#domain/schema-primitives";
import { ticketDependencyInput } from "#domain/ticket/dependency";
import { assignTicketEpicInput, createEpicInput, updateEpicInput } from "#domain/ticket/epic";
import { createTicketInput } from "#domain/ticket/ticket";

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

export const updateTicketInput = z
  .strictObject({
    projectId: z.uuid(),
    ticketId: z.uuid(),
    expectedVersion: posInt,
    title: trimmed(200).optional(),
    description: z.string().max(10_000).optional(),
  })
  .refine(
    (value) => value.title !== undefined || value.description !== undefined,
    "Ticket update is empty",
  );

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

export const planningProjectSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  repositoryUrl: z.string(),
  defaultBranch: z.string(),
  actorTemplatePath: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  desktopBackgroundKey: z.enum(desktopBackgroundKeys),
});

export type PlanningProject = z.infer<typeof planningProjectSchema>;

export const planningMembershipSchema = z.object({
  projectId: z.uuid(),
  userId: z.uuid(),
  role: z.enum(["developer", "product-contributor"]),
  manageProject: z.boolean(),
});

export type PlanningMembership = z.infer<typeof planningMembershipSchema>;

export const planningEpicSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  parentId: z.uuid().nullable(),
  title: z.string(),
  description: z.string(),
  version: z.number(),
  createdBy: z.uuid(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type PlanningEpic = z.infer<typeof planningEpicSchema>;

export const planningTicketSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  title: z.string(),
  description: z.string(),
  state: z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]),
  version: z.number(),
  createdBy: z.uuid(),
  createdAt: z.number(),
  updatedAt: z.number(),
  epicId: z.uuid().nullable(),
  trashedAt: z.number().nullable(),
  trashStopPending: z.boolean(),
  trashError: z.string().nullable(),
  convertedToEpicId: z.uuid().nullable(),
  responsibleUserId: z.uuid().nullable(),
  requirementApprovalId: z.uuid().nullable(),
  approvedRequirementRevisionId: z.uuid().nullable(),
  approvedTechnicalDesignRevisionId: z.uuid().nullable(),
  requirementApprovedBy: z.uuid().nullable(),
  requirementApprovedAt: z.number().nullable(),
  approvedMonitoringIncidentId: z.uuid().nullable(),
  approvedMonitoringPolicyId: z.uuid().nullable(),
});

export type PlanningTicket = z.infer<typeof planningTicketSchema>;

export const planningDependencySchema = z.object({
  projectId: z.uuid(),
  ticketId: z.uuid(),
  prerequisiteId: z.uuid(),
  createdBy: z.uuid(),
  createdAt: z.number(),
});

export type PlanningDependency = z.infer<typeof planningDependencySchema>;

export const planningKnowledgePageOutlineSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  slug: z.string(),
  title: z.string(),
  state: z.enum(["active", "archived"]),
  version: z.number(),
  currentRevisionId: z.uuid().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  parentId: z.uuid().nullable(),
  sortOrder: z.number(),
  icon: z.enum(knowledgeIcons),
  metadataVersion: z.number(),
});

export type PlanningKnowledgePageOutline = z.infer<typeof planningKnowledgePageOutlineSchema>;

export const planningKnowledgeRevisionSchema = z.object({
  id: z.uuid(),
  pageId: z.uuid(),
  ordinal: z.number(),
  title: z.string(),
  body: z.string(),
  createdAt: z.number(),
});

export type PlanningKnowledgeRevision = z.infer<typeof planningKnowledgeRevisionSchema>;

export const planningKnowledgePageSchema = planningKnowledgePageOutlineSchema.extend({
  currentRevision: planningKnowledgeRevisionSchema.optional(),
});

export type PlanningKnowledgePage = z.infer<typeof planningKnowledgePageSchema>;

export const planningProjectsSnapshotSchema = z.object({
  projects: z.array(planningProjectSchema),
  memberships: z.array(planningMembershipSchema),
});

export type PlanningProjectsSnapshot = z.infer<typeof planningProjectsSnapshotSchema>;

export const planningProjectBoardSnapshotSchema = z.object({
  activeTickets: z.array(planningTicketSchema),
  historyTickets: z.array(planningTicketSchema),
  prerequisiteTickets: z.array(planningTicketSchema),
  epics: z.array(planningEpicSchema),
  dependencies: z.array(planningDependencySchema),
});

export type PlanningProjectBoardSnapshot = z.infer<typeof planningProjectBoardSnapshotSchema>;

export const planningTrashSnapshotSchema = z.object({
  tickets: z.array(planningTicketSchema),
});

export type PlanningTrashSnapshot = z.infer<typeof planningTrashSnapshotSchema>;

export const planningFindTicketsSnapshotSchema = z.object({
  tickets: z.array(planningTicketSchema),
});

export type PlanningFindTicketsSnapshot = z.infer<typeof planningFindTicketsSnapshotSchema>;

export const planningKnowledgeOutlineSnapshotSchema = z.object({
  pages: z.array(planningKnowledgePageOutlineSchema),
});

export type PlanningKnowledgeOutlineSnapshot = z.infer<
  typeof planningKnowledgeOutlineSnapshotSchema
>;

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
