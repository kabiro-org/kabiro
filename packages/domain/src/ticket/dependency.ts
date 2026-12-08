import { z } from "zod";
import { posInt } from "../schema-primitives";

export const ticketDependencyInput = z
  .strictObject({
    projectId: z.uuid(),
    ticketId: z.uuid(),
    prerequisiteId: z.uuid(),
    expectedVersion: posInt,
  })
  .refine((value) => value.ticketId !== value.prerequisiteId, "A Ticket cannot depend on itself");

export type TicketDependency = { ticketId: string; prerequisiteId: string };
export type PrerequisiteView = {
  id: string;
  title: string;
  state: "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";
  delivered: boolean;
};

export const prerequisiteIsDelivered = (input: {
  ticketState: string;
  changeState?: string | undefined;
  verificationState?: string | undefined;
  mergeState?: string | undefined;
  promotionState?: string | undefined;
}) =>
  input.ticketState === "done" &&
  input.changeState === "delivered" &&
  input.verificationState === "succeeded" &&
  input.mergeState === "succeeded" &&
  input.promotionState === "succeeded";

export function dependencyWouldCycle(
  dependencies: readonly TicketDependency[],
  ticketId: string,
  prerequisiteId: string,
) {
  const prerequisites = new Map<string, string[]>();
  for (const edge of dependencies) {
    prerequisites.set(edge.ticketId, [
      ...(prerequisites.get(edge.ticketId) ?? []),
      edge.prerequisiteId,
    ]);
  }
  const visited = new Set<string>();
  const remaining = [prerequisiteId];
  while (remaining.length) {
    const current = remaining.pop();
    if (current === ticketId) return true;
    if (!current || visited.has(current)) continue;
    visited.add(current);
    remaining.push(...(prerequisites.get(current) ?? []));
  }
  return false;
}
