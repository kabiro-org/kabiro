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
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import { inboxStateInput, responsibilityInput } from "../../planning/inbox/contracts";
import {
  authMiddleware,
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  withActor as run,
  twoIdsInput as twoIds,
  schemaInput as v,
  writeMiddleware,
} from "./context";

const expectedVersion = z.number().int().positive();

// Projects & Attachments
export const getPlanningProjects = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.planning.listProjects(a)));
export const setProjectBackground = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(projectBackgroundInput))
  .handler(run((kabiro, a, d) => kabiro.planning.setProjectBackground(a, d)));
export const getAttachmentMetadata = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.attachments.metadata(a, d)));
export const beginAttachment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(attachmentInput))
  .handler(run((kabiro, a, d) => kabiro.attachments.begin(a, d)));

// Inbox & attention
export const getInbox = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.inbox.list(a)));
export const getAttentionPeople = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.inbox.people(a, d)));
export const getTicketAttention = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.inbox.ticket(a, d)));
export const setTicketResponsibility = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(responsibilityInput))
  .handler(run((kabiro, a, d) => kabiro.inbox.responsibility(a, d.id, d.input)));
export const setTicketFollowing = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(z.boolean()))
  .handler(run((kabiro, a, d) => kabiro.inbox.follow(a, d.id, d.input)));
export const markInboxItem = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(inboxStateInput))
  .handler(run((kabiro, a, d) => kabiro.inbox.setState(a, d)));

// Knowledge & repository documents
export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.planning.listKnowledgeOutline(a, d)));
export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(twoIds)
  .handler(run((kabiro, a, d) => kabiro.planning.getKnowledgePage(a, d.projectId, d.id)));
export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(moveKnowledgePageInput))
  .handler(run((kabiro, a, d) => kabiro.planning.moveKnowledgePage(a, d)));
export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(knowledgePageIconInput))
  .handler(run((kabiro, a, d) => kabiro.planning.setKnowledgePageIcon(a, d)));
export const getKnowledgeGeneration = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.knowledge.generation(d, a)));
export const generateKnowledge = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.knowledge.generate(d, a)));
export const saveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(knowledgeEditInput))
  .handler(run((kabiro, a, d) => kabiro.knowledge.edit(d.id, d.input, a)));
export const archiveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(expectedVersion))
  .handler(
    run(async (kabiro, a, d) => {
      await kabiro.knowledge.archive(d.id, d.input, a);
    }),
  );
export const getKnowledgeSources = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.knowledge.sources(d, a)));
export const searchKnowledge = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idWith(z.string()))
  .handler(run((kabiro, a, d) => kabiro.knowledge.searchForUser(a, d.id, d.input)));
export const getRepositoryDocuments = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.knowledge.documentsForUser(a, d)));
export const getRepositoryDocument = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idWith(z.string().min(1)))
  .handler(run((kabiro, a, d) => kabiro.knowledge.documentForUser(a, d.id, d.input)));

// Tickets & board
export const getPlanningBoard = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(v(planningBoardQueryInput))
  .handler(
    run((kabiro, a, d) =>
      kabiro.planning.getProjectBoard(a, d.projectId, {
        activeLimit: d.activeLimit,
        historyLimit: d.historyLimit,
      }),
    ),
  );
export const getPlanningTrash = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(v(planningTrashQueryInput))
  .handler(run((kabiro, a, d) => kabiro.planning.listTrashTickets(a, d.projectId, d.limit)));
export const createPlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(createTicketInput))
  .handler(run((kabiro, a, d) => kabiro.planning.createTicket(a, d)));
export const movePlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(moveTicketInput))
  .handler(run((kabiro, a, d) => kabiro.planning.moveTicket(a, d)));
export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(assignTicketEpicInput))
  .handler(run((kabiro, a, d) => kabiro.planning.assignTicketEpic(a, d)));
export const createPlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(createEpicInput))
  .handler(run((kabiro, a, d) => kabiro.planning.createEpic(a, d)));
export const updatePlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(updateEpicInput))
  .handler(run((kabiro, a, d) => kabiro.planning.updateEpic(a, d)));
export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(ticketDependencyInput))
  .handler(run((kabiro, a, d) => kabiro.planning.addTicketDependency(a, d)));
export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(ticketDependencyInput))
  .handler(run((kabiro, a, d) => kabiro.planning.removeTicketDependency(a, d)));
export const saveTicketTechnicalDesign = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(saveTechnicalDesignInput))
  .handler(run((kabiro, a, d) => kabiro.tickets.saveTechnicalDesign(a, d.id, d.input)));
export const getTicketDetail = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.tickets.detail(a, d)));
export const saveTicketDocument = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(ticketDocumentInput))
  .handler(run((kabiro, a, d) => kabiro.tickets.save(a, d.id, d.input)));
export const createTicketFollowUp = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(ticketFollowUpInput))
  .handler(run((kabiro, a, d) => kabiro.tickets.followUp(a, d.id, d.input)));
export const trashTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.tickets.trash(a, d)));
export const restoreTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(expectedVersion))
  .handler(run((kabiro, a, d) => kabiro.tickets.restore(a, d.id, d.input)));
export const implementTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(implementationInput))
  .handler(run((kabiro, a, d) => kabiro.tickets.implement(a, d.id, d.input)));
