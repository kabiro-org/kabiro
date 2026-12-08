import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { inboxReceiptInput, responsibilityInput } from "../../planning/inbox/contracts";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getInbox = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.inbox.list(context.actorID)));

export const getAttentionPeople = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.inbox.people(context.actorID, z.uuid().parse(projectID))),
  );

export const getTicketAttention = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string]) => args)
  .handler(async ({ data: [ticketID] }) =>
    kabiroRead((context) => context.inbox.ticket(context.actorID, z.uuid().parse(ticketID))),
  );

export const setTicketResponsibility = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, input: z.input<typeof responsibilityInput>]) => args)
  .handler(async ({ data: [ticketID, input] }) =>
    kabiroWrite((context) =>
      context.inbox.responsibility(
        context.actorID,
        z.uuid().parse(ticketID),
        responsibilityInput.parse(input),
      ),
    ),
  );

export const setTicketFollowing = createServerFn({ method: "POST" })
  .validator((args: [ticketID: string, following: boolean]) => args)
  .handler(async ({ data: [ticketID, following] }) =>
    kabiroWrite((context) =>
      context.inbox.follow(context.actorID, z.uuid().parse(ticketID), z.boolean().parse(following)),
    ),
  );

export const markInboxItem = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof inboxReceiptInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.inbox.receipt(context.actorID, inboxReceiptInput.parse(input)),
    ),
  );

registerSharedReads(getInbox, getAttentionPeople, getTicketAttention);
