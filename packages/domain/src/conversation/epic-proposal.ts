import { z } from "zod";
import { requirementContentInput } from "../requirement/content";
import { posInt, trimmed } from "../schema-primitives";

const memberKey = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const workText = z.strictObject({
  title: trimmed(200),
  description: z.string().max(10000).default(""),
});
export const epicProposalInput = z
  .strictObject({
    epic: workText,
    members: z
      .array(
        z.strictObject({
          key: memberKey,
          existingTicketId: z.uuid().nullable().default(null),
          expectedVersion: posInt.nullable().default(null),
          ...workText.shape,
          requirement: requirementContentInput,
          dependsOn: z.array(memberKey).max(12).default([]),
        }),
      )
      .min(2)
      .max(12),
  })
  .superRefine((proposal, context) => {
    const members = new Map(proposal.members.map((member) => [member.key, member]));
    if (members.size !== proposal.members.length)
      context.addIssue({ code: "custom", message: "Member keys must be unique" });
    const reused = new Set<string>();
    for (const member of proposal.members) {
      if (Boolean(member.existingTicketId) !== Boolean(member.expectedVersion))
        context.addIssue({
          code: "custom",
          message: "Reused Tickets require their observed version",
        });
      if (member.existingTicketId && reused.has(member.existingTicketId))
        context.addIssue({ code: "custom", message: "Reuse each Ticket once" });
      if (member.existingTicketId) reused.add(member.existingTicketId);
      const visited = new Set<string>();
      const walk = (key: string): boolean => {
        if (key === member.key) return true;
        if (visited.has(key)) return false;
        visited.add(key);
        return members.get(key)?.dependsOn.some(walk) ?? false;
      };
      if (member.dependsOn.some((key) => !members.has(key) || walk(key)))
        context.addIssue({
          code: "custom",
          message: "Dependencies must name members and cannot cycle",
        });
    }
  });
export type EpicProposal = z.infer<typeof epicProposalInput>;
export const confirmEpicProposalInput = z.strictObject({
  commandId: z.uuid(),
  proposal: epicProposalInput,
});
