import type {
  epic,
  knowledgePage,
  knowledgeRevision,
  project,
  projectMembership,
  ticket,
  ticketDependency,
} from "#db/schema";
import {
  epic as epicTable,
  knowledgePage as knowledgePageTable,
  knowledgeRevision as knowledgeRevisionTable,
  projectMembership as projectMembershipTable,
  project as projectTable,
  ticketDependency as ticketDependencyTable,
  ticket as ticketTable,
} from "#db/schema";
import type {
  PlanningDependency,
  PlanningEpic,
  PlanningKnowledgePageOutline,
  PlanningKnowledgeRevision,
  PlanningMembership,
  PlanningProject,
  PlanningTicket,
} from "./contracts";

export const projectFields = {
  id: projectTable.id,
  slug: projectTable.slug,
  name: projectTable.name,
  repositoryUrl: projectTable.repositoryUrl,
  defaultBranch: projectTable.defaultBranch,
  actorTemplatePath: projectTable.actorTemplatePath,
  createdAt: projectTable.createdAt,
  updatedAt: projectTable.updatedAt,
  desktopBackgroundKey: projectTable.desktopBackgroundKey,
};

export const membershipFields = {
  projectId: projectMembershipTable.projectId,
  userId: projectMembershipTable.userId,
  role: projectMembershipTable.role,
  manageProject: projectMembershipTable.manageProject,
};

export const epicFields = {
  id: epicTable.id,
  projectId: epicTable.projectId,
  parentId: epicTable.parentId,
  title: epicTable.title,
  description: epicTable.description,
  version: epicTable.version,
  createdBy: epicTable.createdBy,
  createdAt: epicTable.createdAt,
  updatedAt: epicTable.updatedAt,
};

export const ticketFields = {
  id: ticketTable.id,
  projectId: ticketTable.projectId,
  title: ticketTable.title,
  description: ticketTable.description,
  state: ticketTable.state,
  version: ticketTable.version,
  createdBy: ticketTable.createdBy,
  createdAt: ticketTable.createdAt,
  updatedAt: ticketTable.updatedAt,
  epicId: ticketTable.epicId,
  trashedAt: ticketTable.trashedAt,
  trashStopPending: ticketTable.trashStopPending,
  trashError: ticketTable.trashError,
  convertedToEpicId: ticketTable.convertedToEpicId,
  responsibleUserId: ticketTable.responsibleUserId,
  requirementApprovalId: ticketTable.requirementApprovalId,
  approvedRequirementRevisionId: ticketTable.approvedRequirementRevisionId,
  approvedTechnicalDesignRevisionId: ticketTable.approvedTechnicalDesignRevisionId,
  requirementApprovedBy: ticketTable.requirementApprovedBy,
  requirementApprovedAt: ticketTable.requirementApprovedAt,
  approvedMonitoringIncidentId: ticketTable.approvedMonitoringIncidentId,
  approvedMonitoringPolicyId: ticketTable.approvedMonitoringPolicyId,
};

export const dependencyFields = {
  projectId: ticketDependencyTable.projectId,
  ticketId: ticketDependencyTable.ticketId,
  prerequisiteId: ticketDependencyTable.prerequisiteId,
  createdBy: ticketDependencyTable.createdBy,
  createdAt: ticketDependencyTable.createdAt,
};

export const knowledgeOutlineFields = {
  id: knowledgePageTable.id,
  projectId: knowledgePageTable.projectId,
  slug: knowledgePageTable.slug,
  title: knowledgePageTable.title,
  state: knowledgePageTable.state,
  version: knowledgePageTable.version,
  currentRevisionId: knowledgePageTable.currentRevisionId,
  createdAt: knowledgePageTable.createdAt,
  updatedAt: knowledgePageTable.updatedAt,
  parentId: knowledgePageTable.parentId,
  sortOrder: knowledgePageTable.sortOrder,
  icon: knowledgePageTable.icon,
  metadataVersion: knowledgePageTable.metadataVersion,
};

export const knowledgeRevisionFields = {
  id: knowledgeRevisionTable.id,
  pageId: knowledgeRevisionTable.pageId,
  ordinal: knowledgeRevisionTable.ordinal,
  title: knowledgeRevisionTable.title,
  body: knowledgeRevisionTable.body,
  createdAt: knowledgeRevisionTable.createdAt,
};

const mapTimestamps = <T extends { createdAt: Date; updatedAt: Date }>(row: T) => ({
  ...row,
  createdAt: row.createdAt.getTime(),
  updatedAt: row.updatedAt.getTime(),
});

export const mapProject = (
  row: Pick<typeof project.$inferSelect, keyof typeof projectFields>,
): PlanningProject => mapTimestamps(row);

export const mapMembership = (
  row: Pick<typeof projectMembership.$inferSelect, keyof typeof membershipFields>,
): PlanningMembership => ({ ...row });

export const mapEpic = (
  row: Pick<typeof epic.$inferSelect, keyof typeof epicFields>,
): PlanningEpic => mapTimestamps(row);

export const mapTicket = (
  row: Pick<typeof ticket.$inferSelect, keyof typeof ticketFields>,
): PlanningTicket => ({
  ...mapTimestamps(row),
  trashedAt: row.trashedAt ? row.trashedAt.getTime() : null,
  requirementApprovedAt: row.requirementApprovedAt ? row.requirementApprovedAt.getTime() : null,
});

export const mapDependency = (
  row: Pick<typeof ticketDependency.$inferSelect, keyof typeof dependencyFields>,
): PlanningDependency => ({ ...row, createdAt: row.createdAt.getTime() });

export const mapKnowledgeOutline = (
  row: Pick<typeof knowledgePage.$inferSelect, keyof typeof knowledgeOutlineFields>,
): PlanningKnowledgePageOutline => mapTimestamps(row);

export const mapKnowledgeRevision = (
  row: Pick<typeof knowledgeRevision.$inferSelect, keyof typeof knowledgeRevisionFields>,
): PlanningKnowledgeRevision => ({ ...row, createdAt: row.createdAt.getTime() });
