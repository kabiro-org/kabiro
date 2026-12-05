import { z } from "zod";

export const ticketStates = [
  "inbox",
  "backlog",
  "ready",
  "in-progress",
  "cancelled",
  "done",
] as const;
export type TicketState = (typeof ticketStates)[number];

export const createTicketInput = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(10_000).default(""),
    state: z.enum(["inbox", "ready"]).optional(),
  })
  .strict();

export function canPlanTicket(current: TicketState, next: TicketState) {
  if (current === "in-progress") return false;
  if (current === "cancelled") return next === "inbox";
  return next !== "in-progress";
}
