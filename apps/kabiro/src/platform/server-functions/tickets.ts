import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { implementationInput } from "#domain/change/implementation";
import { ticketDocumentInput, ticketFollowUpInput } from "#domain/requirement/document";
import { saveTechnicalDesignInput } from "#domain/requirement/technical-design";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  moveTicketInput,
  planningBoardQueryInput,
  planningFindTicketsQueryInput,
  planningTrashQueryInput,
  ticketDependencyInput,
  updateEpicInput,
  updateTicketInput,
} from "../../planning/board/contracts";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getPlanningBoard = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningBoardQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) => {
      const parsed = planningBoardQueryInput.parse(input);
      return context.planning.getProjectBoard(context.actorID, parsed.projectId, {
        activeLimit: parsed.activeLimit,
        historyLimit: parsed.historyLimit,
      });
    }),
  );

export const getPlanningTrash = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningTrashQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) => {
      const parsed = planningTrashQueryInput.parse(input);
      return context.planning.listTrashTickets(context.actorID, parsed.projectId, parsed.limit);
    }),
  );

export const findPlanningTickets = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningFindTicketsQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) => {
      const parsed = planningFindTicketsQueryInput.parse(input);
      return context.planning.findTickets(context.actorID, parsed.projectId, parsed.text);
    }),
  );

export const createPlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof createTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.createTicket(context.actorID, createTicketInput.parse(input)),
    ),
  );

export const updatePlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof updateTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.updateTicket(context.actorID, updateTicketInput.parse(input)),
    ),
  );

export const movePlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof moveTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.moveTicket(context.actorID, moveTicketInput.parse(input)),
    ),
  );

export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof assignTicketEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.assignTicketEpic(context.actorID, assignTicketEpicInput.parse(input)),
    ),
  );

export const createPlanningEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof createEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.createEpic(context.actorID, createEpicInput.parse(input)),
    ),
  );

export const updatePlanningEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof updateEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.updateEpic(context.actorID, updateEpicInput.parse(input)),
    ),
  );

export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ticketDependencyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.addTicketDependency(context.actorID, ticketDependencyInput.parse(input)),
    ),
  );

export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ticketDependencyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.removeTicketDependency(context.actorID, ticketDependencyInput.parse(input)),
    ),
  );

export const saveTicketTechnicalDesign = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof saveTechnicalDesignInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.saveTechnicalDesign(
        context.actorID,
        z.uuid().parse(ticketID),
        saveTechnicalDesignInput.parse(input),
      ),
    ),
  );

export const getTicketDetail = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string]) => args)
  .handler(async ({ data: [ticketID] }) =>
    kabiroRead((context) => context.tickets.detail(context.actorID, z.uuid().parse(ticketID))),
  );
export const saveTicketDocument = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof ticketDocumentInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.save(
        context.actorID,
        z.uuid().parse(ticketID),
        ticketDocumentInput.parse(input),
      ),
    ),
  );
export const createTicketFollowUp = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof ticketFollowUpInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.followUp(
        context.actorID,
        z.uuid().parse(ticketID),
        ticketFollowUpInput.parse(input),
      ),
    ),
  );
export const trashTicket = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string]) => args)
  .handler(async ({ data: [ticketID] }) =>
    kabiroWrite((context) => context.tickets.trash(context.actorID, z.uuid().parse(ticketID))),
  );
export const restoreTicket = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, expectedVersion: number]) => args)
  .handler(async ({ data: [ticketID, expectedVersion] }) =>
    kabiroWrite((context) =>
      context.tickets.restore(
        context.actorID,
        z.uuid().parse(ticketID),
        z.number().int().positive().parse(expectedVersion),
      ),
    ),
  );
export const implementTicket = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof implementationInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.tickets.implement(
        context.actorID,
        z.uuid().parse(ticketID),
        implementationInput.parse(input),
      ),
    ),
  );

registerSharedReads(getPlanningBoard, getPlanningTrash, findPlanningTickets, getTicketDetail);
