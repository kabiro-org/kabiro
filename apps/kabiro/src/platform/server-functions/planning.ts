import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { implementationInput } from "#domain/change";
import { attachmentInput } from "#domain/conversation";
import type { knowledgeEditInput } from "#domain/knowledge";
import {
  saveTechnicalDesignInput,
  ticketDocumentInput,
  ticketFollowUpInput,
} from "#domain/requirement";
import type {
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
import { idArg, kabiroRead, kabiroWrite, noArgs, twoIdArgs, uuid } from "./context";
import { registerSharedReads } from "./shared-reads";

// Projects

export const getPlanningProjects = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.planning.listProjects(context.actorID)));

export const setProjectBackground = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof projectBackgroundInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.setProjectBackground(context.actorID, input)),
  );

// Attachments

export const getAttachmentMetadata = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [attachmentID] }) =>
    kabiroRead((context) => context.attachments.metadata(context.actorID, uuid(attachmentID))),
  );

export const beginAttachment = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof attachmentInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.attachments.begin(context.actorID, attachmentInput.parse(input)),
    ),
  );

// Inbox & attention

export const getInbox = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.inbox.list(context.actorID)));

export const getAttentionPeople = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.inbox.people(context.actorID, uuid(projectID))),
  );

export const getTicketAttention = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [ticketID] }) =>
    kabiroRead((context) => context.inbox.ticket(context.actorID, uuid(ticketID))),
  );

export const setTicketResponsibility = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof responsibilityInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.inbox.responsibility(
        context.actorID,
        uuid(ticketID),
        responsibilityInput.parse(input),
      ),
    ),
  );

export const setTicketFollowing = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, following: boolean]) => args)
  .handler(async ({ data: [ticketID, following] }) =>
    kabiroWrite((context) =>
      context.inbox.follow(context.actorID, uuid(ticketID), z.boolean().parse(following)),
    ),
  );

export const markInboxItem = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof inboxReceiptInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.inbox.receipt(context.actorID, inboxReceiptInput.parse(input)),
    ),
  );

// Knowledge & repository documents

export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.planning.listKnowledgeOutline(context.actorID, projectID)),
  );

export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator(twoIdArgs)
  .handler(async ({ data: [projectID, pageID] }) =>
    kabiroRead((context) => context.planning.getKnowledgePage(context.actorID, projectID, pageID)),
  );

export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof moveKnowledgePageInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.moveKnowledgePage(context.actorID, input)),
  );

export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof knowledgePageIconInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.setKnowledgePageIcon(context.actorID, input)),
  );

export const getKnowledgeGeneration = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.knowledge.generation(context.actorID, uuid(projectID))),
  );

export const generateKnowledge = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) => context.knowledge.generate(context.actorID, uuid(projectID))),
  );

export const saveKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [pageID: string, input: z.input<typeof knowledgeEditInput>]) => args)
  .handler(async ({ data: [pageID, input] }) =>
    kabiroWrite((context) => context.knowledge.save(context.actorID, uuid(pageID), input)),
  );

export const archiveKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [pageID: string, expectedVersion: number]) => args)
  .handler(async ({ data: [pageID, expectedVersion] }) =>
    kabiroWrite((context) =>
      context.knowledge.archive(
        context.actorID,
        uuid(pageID),
        z.number().int().positive().parse(expectedVersion),
      ),
    ),
  );

export const restoreKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [pageID: string, revisionID: string, expectedVersion: number]) => args)
  .handler(async ({ data: [pageID, revisionID, expectedVersion] }) =>
    kabiroWrite((context) =>
      context.knowledge.restore(
        context.actorID,
        uuid(pageID),
        uuid(revisionID),
        z.number().int().positive().parse(expectedVersion),
      ),
    ),
  );

export const getKnowledgeSources = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [pageID] }) =>
    kabiroRead((context) => context.knowledge.sources(context.actorID, uuid(pageID))),
  );

export const getKnowledgeHistory = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [pageID] }) =>
    kabiroRead((context) => context.knowledge.history(context.actorID, uuid(pageID))),
  );

export const searchKnowledge = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, query: string]) => args)
  .handler(async ({ data: [projectID, query] }) =>
    kabiroRead((context) =>
      context.knowledge.search(context.actorID, uuid(projectID), z.string().parse(query)),
    ),
  );

export const getRepositoryDocuments = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.knowledge.documents(context.actorID, uuid(projectID))),
  );

export const getRepositoryDocument = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, path: string]) => args)
  .handler(async ({ data: [projectID, path] }) =>
    kabiroRead((context) =>
      context.knowledge.document(context.actorID, uuid(projectID), z.string().min(1).parse(path)),
    ),
  );

// Tickets & board

export const getPlanningBoard = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningBoardQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) =>
      context.planning.getProjectBoard(context.actorID, input.projectId, {
        ...(input.activeLimit !== undefined ? { activeLimit: input.activeLimit } : {}),
        ...(input.historyLimit !== undefined ? { historyLimit: input.historyLimit } : {}),
      }),
    ),
  );

export const getPlanningTrash = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningTrashQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) =>
      context.planning.listTrashTickets(context.actorID, input.projectId, input.limit),
    ),
  );

export const findPlanningTickets = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningFindTicketsQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) =>
      context.planning.findTickets(context.actorID, input.projectId, input.text),
    ),
  );

export const createPlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof createTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.createTicket(context.actorID, input)),
  );

export const movePlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof moveTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.moveTicket(context.actorID, input)),
  );

export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof assignTicketEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.assignTicketEpic(context.actorID, input)),
  );

export const createPlanningEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof createEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.createEpic(context.actorID, input)),
  );

export const updatePlanningEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof updateEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.updateEpic(context.actorID, input)),
  );

export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ticketDependencyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.addTicketDependency(context.actorID, input)),
  );

export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ticketDependencyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.planning.removeTicketDependency(context.actorID, input)),
  );

export const saveTicketTechnicalDesign = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof saveTechnicalDesignInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.saveTechnicalDesign(
        context.actorID,
        uuid(ticketID),
        saveTechnicalDesignInput.parse(input),
      ),
    ),
  );

export const getTicketDetail = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [ticketID] }) =>
    kabiroRead((context) => context.tickets.detail(context.actorID, uuid(ticketID))),
  );

export const saveTicketDocument = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof ticketDocumentInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.save(context.actorID, uuid(ticketID), ticketDocumentInput.parse(input)),
    ),
  );

export const createTicketFollowUp = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof ticketFollowUpInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.followUp(context.actorID, uuid(ticketID), ticketFollowUpInput.parse(input)),
    ),
  );

export const trashTicket = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [ticketID] }) =>
    kabiroWrite((context) => context.tickets.trash(context.actorID, uuid(ticketID))),
  );

export const restoreTicket = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, expectedVersion: number]) => args)
  .handler(async ({ data: [ticketID, expectedVersion] }) =>
    kabiroWrite((context) =>
      context.tickets.restore(
        context.actorID,
        uuid(ticketID),
        z.number().int().positive().parse(expectedVersion),
      ),
    ),
  );

export const implementTicket = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof implementationInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.implement(context.actorID, uuid(ticketID), implementationInput.parse(input)),
    ),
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
