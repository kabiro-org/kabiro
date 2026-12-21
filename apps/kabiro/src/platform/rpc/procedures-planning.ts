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
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  procedure as p,
  twoIdsInput as twoIds,
  schemaInput as v,
} from "./server";

const expectedVersion = z.number().int().positive();

export const planningProcedures = {
  // Projects & Attachments
  getPlanningProjects: p(empty, (k, a) => k.planning.listProjects(a)),
  setProjectBackground: p(v(projectBackgroundInput), (k, a, d) =>
    k.planning.setProjectBackground(a, d),
  ),
  beginAttachment: p(v(attachmentInput), (k, a, d) => k.attachments.begin(a, d)),

  // Inbox & attention
  getInbox: p(empty, (k, a) => k.inbox.list(a)),
  getAttentionPeople: p(id, (k, a, d) => k.inbox.people(a, d)),
  getTicketAttention: p(id, (k, a, d) => k.inbox.ticket(a, d)),
  setTicketResponsibility: p(idWith(responsibilityInput), (k, a, d) =>
    k.inbox.responsibility(a, d.id, d.input),
  ),
  setTicketFollowing: p(idWith(z.boolean()), (k, a, d) => k.inbox.follow(a, d.id, d.input)),
  markInboxItem: p(v(inboxStateInput), (k, a, d) => k.inbox.setState(a, d)),

  // Knowledge & repository documents
  getPlanningKnowledgeOutline: p(id, (k, a, d) => k.planning.listKnowledgeOutline(a, d)),
  getPlanningKnowledgePage: p(twoIds, (k, a, d) =>
    k.planning.getKnowledgePage(a, d.projectId, d.id),
  ),
  movePlanningKnowledgePage: p(v(moveKnowledgePageInput), (k, a, d) =>
    k.planning.moveKnowledgePage(a, d),
  ),
  getKnowledgeGeneration: p(id, (k, a, d) => k.knowledge.generation(d, a)),
  generateKnowledge: p(id, (k, a, d) => k.knowledge.generate(d, a)),
  saveKnowledgePage: p(idWith(knowledgeEditInput), (k, a, d) => k.knowledge.edit(d.id, d.input, a)),
  archiveKnowledgePage: p(idWith(expectedVersion), async (k, a, d) => {
    await k.knowledge.archive(d.id, d.input, a);
  }),
  getKnowledgeSources: p(id, (k, a, d) => k.knowledge.sources(d, a)),
  searchKnowledge: p(idWith(z.string()), (k, a, d) => k.knowledge.searchForUser(a, d.id, d.input)),
  getRepositoryDocuments: p(id, (k, a, d) => k.knowledge.documentsForUser(a, d)),
  getRepositoryDocument: p(idWith(z.string().min(1)), (k, a, d) =>
    k.knowledge.documentForUser(a, d.id, d.input),
  ),

  // Tickets & board
  getPlanningBoard: p(v(planningBoardQueryInput), (k, a, d) =>
    k.planning.getProjectBoard(a, d.projectId, {
      activeLimit: d.activeLimit,
      historyLimit: d.historyLimit,
    }),
  ),
  getPlanningTrash: p(v(planningTrashQueryInput), (k, a, d) =>
    k.planning.listTrashTickets(a, d.projectId, d.limit),
  ),
  createPlanningTicket: p(v(createTicketInput), (k, a, d) => k.planning.createTicket(a, d)),
  movePlanningTicket: p(v(moveTicketInput), (k, a, d) => k.planning.moveTicket(a, d)),
  assignPlanningTicketEpic: p(v(assignTicketEpicInput), (k, a, d) =>
    k.planning.assignTicketEpic(a, d),
  ),
  createPlanningEpic: p(v(createEpicInput), (k, a, d) => k.planning.createEpic(a, d)),
  updatePlanningEpic: p(v(updateEpicInput), (k, a, d) => k.planning.updateEpic(a, d)),
  addPlanningTicketDependency: p(v(ticketDependencyInput), (k, a, d) =>
    k.planning.addTicketDependency(a, d),
  ),
  removePlanningTicketDependency: p(v(ticketDependencyInput), (k, a, d) =>
    k.planning.removeTicketDependency(a, d),
  ),
  saveTicketTechnicalDesign: p(idWith(saveTechnicalDesignInput), (k, a, d) =>
    k.tickets.saveTechnicalDesign(a, d.id, d.input),
  ),
  getTicketDetail: p(id, (k, a, d) => k.tickets.detail(a, d)),
  saveTicketDocument: p(idWith(ticketDocumentInput), (k, a, d) => k.tickets.save(a, d.id, d.input)),
  createTicketFollowUp: p(idWith(ticketFollowUpInput), (k, a, d) =>
    k.tickets.followUp(a, d.id, d.input),
  ),
  trashTicket: p(id, (k, a, d) => k.tickets.trash(a, d)),
  restoreTicket: p(idWith(expectedVersion), (k, a, d) => k.tickets.restore(a, d.id, d.input)),
  implementTicket: p(idWith(implementationInput), (k, a, d) =>
    k.tickets.implement(a, d.id, d.input),
  ),
} as const;
