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
import { inboxStateInput, responsibilityInput } from "../../planning/inbox/contracts";
import {
  authMiddleware,
  idAndInput,
  idInput,
  noInput,
  schemaInput,
  twoIdsInput,
  withActor,
  writeMiddleware,
} from "./context";

const expectedVersion = z.number().int().positive();

// Projects

export const getPlanningProjects = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.planning.listProjects(actor)));

export const setProjectBackground = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(projectBackgroundInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.setProjectBackground(actor, input)));

// Attachments

export const getAttachmentMetadata = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.attachments.metadata(actor, id)));

export const beginAttachment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(attachmentInput))
  .handler(withActor((kabiro, actor, input) => kabiro.attachments.begin(actor, input)));

// Inbox & attention

export const getInbox = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.inbox.list(actor)));

export const getAttentionPeople = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.inbox.people(actor, id)));

export const getTicketAttention = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.inbox.ticket(actor, id)));

export const setTicketResponsibility = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(responsibilityInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.inbox.responsibility(actor, id, input)),
  );

export const setTicketFollowing = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(z.boolean()))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.inbox.follow(actor, id, input)));

export const markInboxItem = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(inboxStateInput))
  .handler(withActor((kabiro, actor, input) => kabiro.inbox.setState(actor, input)));

// Knowledge & repository documents

export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.planning.listKnowledgeOutline(actor, id)));

export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(twoIdsInput)
  .handler(
    withActor((kabiro, actor, { projectId, id }) =>
      kabiro.planning.getKnowledgePage(actor, projectId, id),
    ),
  );

export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(moveKnowledgePageInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.moveKnowledgePage(actor, input)));

export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(knowledgePageIconInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.setKnowledgePageIcon(actor, input)));

export const getKnowledgeGeneration = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.knowledge.generation(id, actor)));

export const generateKnowledge = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.knowledge.generate(id, actor)));

export const saveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(knowledgeEditInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.knowledge.edit(id, input, actor)));

export const archiveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(expectedVersion))
  .handler(
    withActor(async (kabiro, actor, { id, input }) => {
      await kabiro.knowledge.archive(id, input, actor);
    }),
  );

export const getKnowledgeSources = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.knowledge.sources(id, actor)));

export const searchKnowledge = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAndInput(z.string()))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.knowledge.searchForUser(actor, id, input)),
  );

export const getRepositoryDocuments = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.knowledge.documentsForUser(actor, id)));

export const getRepositoryDocument = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAndInput(z.string().min(1)))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.knowledge.documentForUser(actor, id, input)),
  );

// Tickets & board

export const getPlanningBoard = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(schemaInput(planningBoardQueryInput))
  .handler(
    withActor((kabiro, actor, input) =>
      kabiro.planning.getProjectBoard(actor, input.projectId, {
        activeLimit: input.activeLimit,
        historyLimit: input.historyLimit,
      }),
    ),
  );

export const getPlanningTrash = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(schemaInput(planningTrashQueryInput))
  .handler(
    withActor((kabiro, actor, input) =>
      kabiro.planning.listTrashTickets(actor, input.projectId, input.limit),
    ),
  );

export const findPlanningTickets = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(schemaInput(planningFindTicketsQueryInput))
  .handler(
    withActor((kabiro, actor, input) =>
      kabiro.planning.findTickets(actor, input.projectId, input.text),
    ),
  );

export const createPlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(createTicketInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.createTicket(actor, input)));

export const movePlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(moveTicketInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.moveTicket(actor, input)));

export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(assignTicketEpicInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.assignTicketEpic(actor, input)));

export const createPlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(createEpicInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.createEpic(actor, input)));

export const updatePlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(updateEpicInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.updateEpic(actor, input)));

export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(ticketDependencyInput))
  .handler(withActor((kabiro, actor, input) => kabiro.planning.addTicketDependency(actor, input)));

export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(ticketDependencyInput))
  .handler(
    withActor((kabiro, actor, input) => kabiro.planning.removeTicketDependency(actor, input)),
  );

export const saveTicketTechnicalDesign = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(saveTechnicalDesignInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      kabiro.tickets.saveTechnicalDesign(actor, id, input),
    ),
  );

export const getTicketDetail = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.tickets.detail(actor, id)));

export const saveTicketDocument = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(ticketDocumentInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.tickets.save(actor, id, input)));

export const createTicketFollowUp = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(ticketFollowUpInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.tickets.followUp(actor, id, input)));

export const trashTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.tickets.trash(actor, id)));

export const restoreTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(expectedVersion))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.tickets.restore(actor, id, input)));

export const implementTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(implementationInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.tickets.implement(actor, id, input)));
