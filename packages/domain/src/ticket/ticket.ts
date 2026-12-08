import { z } from "zod";
import { trimmed } from "../schema-primitives";

export type TicketState = "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";

export const createTicketInput = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  title: trimmed(200),
  description: z.string().max(10_000).default(""),
  state: z.enum(["inbox", "ready"]).optional(),
});

export function canPlanTicket(current: TicketState, next: TicketState) {
  if (current === "in-progress") return false;
  if (current === "cancelled") return next === "inbox";
  return next !== "in-progress";
}
