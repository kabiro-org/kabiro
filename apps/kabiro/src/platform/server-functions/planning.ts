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
  idAnd,
  idArg,
  noArgs,
  twoIdArgs,
  withActor,
  writeMiddleware,
  zodArgs,
} from "./context";

const expectedVersion = z.number().int().positive();

// Projects

export const getPlanningProjects = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.planning.listProjects(actor)));

export const setProjectBackground = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(projectBackgroundInput))
  .handler(
    withActor((kabiro, actor, args) => kabiro.planning.setProjectBackground(actor, ...args)),
  );

// Attachments

export const getAttachmentMetadata = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.attachments.metadata(actor, ...args)));

export const beginAttachment = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(attachmentInput))
  .handler(withActor((kabiro, actor, args) => kabiro.attachments.begin(actor, ...args)));

// Inbox & attention

export const getInbox = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.inbox.list(actor)));

export const getAttentionPeople = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.inbox.people(actor, ...args)));

export const getTicketAttention = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.inbox.ticket(actor, ...args)));

export const setTicketResponsibility = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(responsibilityInput))
  .handler(withActor((kabiro, actor, args) => kabiro.inbox.responsibility(actor, ...args)));

export const setTicketFollowing = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(z.boolean()))
  .handler(withActor((kabiro, actor, args) => kabiro.inbox.follow(actor, ...args)));

export const markInboxItem = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(inboxStateInput))
  .handler(withActor((kabiro, actor, args) => kabiro.inbox.setState(actor, ...args)));

// Knowledge & repository documents

export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(
    withActor((kabiro, actor, args) => kabiro.planning.listKnowledgeOutline(actor, ...args)),
  );

export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(twoIdArgs)
  .handler(withActor((kabiro, actor, args) => kabiro.planning.getKnowledgePage(actor, ...args)));

export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(moveKnowledgePageInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.moveKnowledgePage(actor, ...args)));

export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(knowledgePageIconInput))
  .handler(
    withActor((kabiro, actor, args) => kabiro.planning.setKnowledgePageIcon(actor, ...args)),
  );

export const getKnowledgeGeneration = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.generation(...args, actor)));

export const generateKnowledge = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.generate(...args, actor)));

export const saveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(knowledgeEditInput))
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.edit(...args, actor)));

export const archiveKnowledgePage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(expectedVersion))
  .handler(
    withActor(async (kabiro, actor, args) => {
      await kabiro.knowledge.archive(...args, actor);
    }),
  );

export const getKnowledgeSources = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.sources(...args, actor)));

export const searchKnowledge = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAnd(z.string()))
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.searchForUser(actor, ...args)));

export const getRepositoryDocuments = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.documentsForUser(actor, ...args)));

export const getRepositoryDocument = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAnd(z.string().min(1)))
  .handler(withActor((kabiro, actor, args) => kabiro.knowledge.documentForUser(actor, ...args)));

// Tickets & board

export const getPlanningBoard = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(zodArgs(planningBoardQueryInput))
  .handler(
    withActor((kabiro, actor, [input]) =>
      kabiro.planning.getProjectBoard(actor, input.projectId, {
        activeLimit: input.activeLimit,
        historyLimit: input.historyLimit,
      }),
    ),
  );

export const getPlanningTrash = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(zodArgs(planningTrashQueryInput))
  .handler(
    withActor((kabiro, actor, [input]) =>
      kabiro.planning.listTrashTickets(actor, input.projectId, input.limit),
    ),
  );

export const findPlanningTickets = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(zodArgs(planningFindTicketsQueryInput))
  .handler(
    withActor((kabiro, actor, [input]) =>
      kabiro.planning.findTickets(actor, input.projectId, input.text),
    ),
  );

export const createPlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(createTicketInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.createTicket(actor, ...args)));

export const movePlanningTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(moveTicketInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.moveTicket(actor, ...args)));

export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(assignTicketEpicInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.assignTicketEpic(actor, ...args)));

export const createPlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(createEpicInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.createEpic(actor, ...args)));

export const updatePlanningEpic = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(updateEpicInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.updateEpic(actor, ...args)));

export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(ticketDependencyInput))
  .handler(withActor((kabiro, actor, args) => kabiro.planning.addTicketDependency(actor, ...args)));

export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(ticketDependencyInput))
  .handler(
    withActor((kabiro, actor, args) => kabiro.planning.removeTicketDependency(actor, ...args)),
  );

export const saveTicketTechnicalDesign = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(saveTechnicalDesignInput))
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.saveTechnicalDesign(actor, ...args)));

export const getTicketDetail = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.detail(actor, ...args)));

export const saveTicketDocument = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(ticketDocumentInput))
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.save(actor, ...args)));

export const createTicketFollowUp = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(ticketFollowUpInput))
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.followUp(actor, ...args)));

export const trashTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.trash(actor, ...args)));

export const restoreTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(expectedVersion))
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.restore(actor, ...args)));

export const implementTicket = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(implementationInput))
  .handler(withActor((kabiro, actor, args) => kabiro.tickets.implement(actor, ...args)));
