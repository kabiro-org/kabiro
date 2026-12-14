import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { implementationInput } from "#domain/change";
import { attachmentInput } from "#domain/conversation";
import { knowledgeEditInput } from "#domain/knowledge";
import {
  saveTechnicalDesignInput,
  ticketDocumentInput,
  ticketFollowUpInput,
} from "#domain/requirement";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  planningBoardQueryInput,
  planningFindTicketsQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import { inboxReceiptInput, responsibilityInput } from "../../planning/inbox/contracts";
import { idArg, noArgs, twoIdArgs, writeMiddleware, zodArgs } from "./context";
import { registerSharedReads } from "./shared-reads";

const expectedVersion = z.number().int().positive();

// Projects

export const getPlanningProjects = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.planning.listProjects(kabiro.actorID));

export const setProjectBackground = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(projectBackgroundInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.setProjectBackground(kabiro.actorID, input),
  );

// Attachments

export const getAttachmentMetadata = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [attachmentID], context: { kabiro } }) =>
    kabiro.attachments.metadata(kabiro.actorID, attachmentID),
  );

export const beginAttachment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(attachmentInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.attachments.begin(kabiro.actorID, input),
  );

// Inbox & attention

export const getInbox = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.inbox.list(kabiro.actorID));

export const getAttentionPeople = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.inbox.people(kabiro.actorID, projectID),
  );

export const getTicketAttention = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [ticketID], context: { kabiro } }) =>
    kabiro.inbox.ticket(kabiro.actorID, ticketID),
  );

export const setTicketResponsibility = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), responsibilityInput))
  .handler(({ data: [ticketID, input], context: { kabiro } }) =>
    kabiro.inbox.responsibility(kabiro.actorID, ticketID, input),
  );

export const setTicketFollowing = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.boolean()))
  .handler(({ data: [ticketID, following], context: { kabiro } }) =>
    kabiro.inbox.follow(kabiro.actorID, ticketID, following),
  );

export const markInboxItem = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(inboxReceiptInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.inbox.receipt(kabiro.actorID, input));

// Knowledge & repository documents

export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.planning.listKnowledgeOutline(kabiro.actorID, projectID),
  );

export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator(twoIdArgs)
  .handler(({ data: [projectID, pageID], context: { kabiro } }) =>
    kabiro.planning.getKnowledgePage(kabiro.actorID, projectID, pageID),
  );

export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(moveKnowledgePageInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.moveKnowledgePage(kabiro.actorID, input),
  );

export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(knowledgePageIconInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.setKnowledgePageIcon(kabiro.actorID, input),
  );

export const getKnowledgeGeneration = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.knowledge.generation(kabiro.actorID, projectID),
  );

export const generateKnowledge = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.knowledge.generate(kabiro.actorID, projectID),
  );

export const saveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), knowledgeEditInput))
  .handler(({ data: [pageID, input], context: { kabiro } }) =>
    kabiro.knowledge.save(kabiro.actorID, pageID, input),
  );

export const archiveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), expectedVersion))
  .handler(({ data: [pageID, version], context: { kabiro } }) =>
    kabiro.knowledge.archive(kabiro.actorID, pageID, version),
  );

export const restoreKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), expectedVersion))
  .handler(({ data: [pageID, revisionID, version], context: { kabiro } }) =>
    kabiro.knowledge.restore(kabiro.actorID, pageID, revisionID, version),
  );

export const getKnowledgeSources = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [pageID], context: { kabiro } }) =>
    kabiro.knowledge.sources(kabiro.actorID, pageID),
  );

export const getKnowledgeHistory = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [pageID], context: { kabiro } }) =>
    kabiro.knowledge.history(kabiro.actorID, pageID),
  );

export const searchKnowledge = createServerFn({ method: "POST" })
  .validator(zodArgs(z.uuid(), z.string()))
  .handler(({ data: [projectID, query], context: { kabiro } }) =>
    kabiro.knowledge.search(kabiro.actorID, projectID, query),
  );

export const getRepositoryDocuments = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.knowledge.documents(kabiro.actorID, projectID),
  );

export const getRepositoryDocument = createServerFn({ method: "POST" })
  .validator(zodArgs(z.uuid(), z.string().min(1)))
  .handler(({ data: [projectID, path], context: { kabiro } }) =>
    kabiro.knowledge.document(kabiro.actorID, projectID, path),
  );

// Tickets & board

export const getPlanningBoard = createServerFn({ method: "POST" })
  .validator(zodArgs(planningBoardQueryInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.getProjectBoard(kabiro.actorID, input.projectId, {
      activeLimit: input.activeLimit,
      historyLimit: input.historyLimit,
    }),
  );

export const getPlanningTrash = createServerFn({ method: "POST" })
  .validator(zodArgs(planningTrashQueryInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.listTrashTickets(kabiro.actorID, input.projectId, input.limit),
  );

export const findPlanningTickets = createServerFn({ method: "POST" })
  .validator(zodArgs(planningFindTicketsQueryInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.findTickets(kabiro.actorID, input.projectId, input.text),
  );

export const createPlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(createTicketInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.createTicket(kabiro.actorID, input),
  );

export const movePlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(moveTicketInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.moveTicket(kabiro.actorID, input),
  );

export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(assignTicketEpicInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.assignTicketEpic(kabiro.actorID, input),
  );

export const createPlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(createEpicInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.createEpic(kabiro.actorID, input),
  );

export const updatePlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(updateEpicInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.updateEpic(kabiro.actorID, input),
  );

export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(ticketDependencyInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.addTicketDependency(kabiro.actorID, input),
  );

export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(ticketDependencyInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.planning.removeTicketDependency(kabiro.actorID, input),
  );

export const saveTicketTechnicalDesign = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), saveTechnicalDesignInput))
  .handler(({ data: [ticketID, input], context: { kabiro } }) =>
    kabiro.tickets.saveTechnicalDesign(kabiro.actorID, ticketID, input),
  );

export const getTicketDetail = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [ticketID], context: { kabiro } }) =>
    kabiro.tickets.detail(kabiro.actorID, ticketID),
  );

export const saveTicketDocument = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), ticketDocumentInput))
  .handler(({ data: [ticketID, input], context: { kabiro } }) =>
    kabiro.tickets.save(kabiro.actorID, ticketID, input),
  );

export const createTicketFollowUp = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), ticketFollowUpInput))
  .handler(({ data: [ticketID, input], context: { kabiro } }) =>
    kabiro.tickets.followUp(kabiro.actorID, ticketID, input),
  );

export const trashTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [ticketID], context: { kabiro } }) =>
    kabiro.tickets.trash(kabiro.actorID, ticketID),
  );

export const restoreTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), expectedVersion))
  .handler(({ data: [ticketID, version], context: { kabiro } }) =>
    kabiro.tickets.restore(kabiro.actorID, ticketID, version),
  );

export const implementTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), implementationInput))
  .handler(({ data: [ticketID, input], context: { kabiro } }) =>
    kabiro.tickets.implement(kabiro.actorID, ticketID, input),
  );

registerSharedReads(
  getPlanningProjects,
  getAttachmentMetadata,
  getInbox,
  getAttentionPeople,
  getTicketAttention,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getKnowledgeGeneration,
  getKnowledgeSources,
  getKnowledgeHistory,
  searchKnowledge,
  getRepositoryDocuments,
  getRepositoryDocument,
  getPlanningBoard,
  getPlanningTrash,
  findPlanningTickets,
  getTicketDetail,
);
