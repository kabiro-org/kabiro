import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { implementationInput } from "#domain/change/implementation";
import { ticketDocumentInput, ticketFollowUpInput } from "#domain/requirement/document";
import { saveTechnicalDesignInput } from "#domain/requirement/technical-design";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const cancelTicketImplementation = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, commandID: string]) => args)
  .handler(async ({ data: [ticketID, commandID] }) =>
    kabiroWrite(async (context) => {
      await context.tickets.cancelImplementation(
        context.actorID,
        z.uuid().parse(ticketID),
        z.uuid().parse(commandID),
      );
    }),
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

registerSharedReads(getTicketDetail);
