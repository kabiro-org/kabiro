import { z } from "zod";
import type { RequirementContent } from "#domain/requirement";
import type { PlanningTicket } from "../board/contracts";
import { readLocalDraft } from "../local-draft";

export type TicketDraft = {
  title: string;
  description: string;
  requirement: RequirementContent;
  expectedVersion?: number;
};

const personalTicketDraftSchema = z.object({
  id: z.uuid(),
  title: z.string().max(200),
  description: z.string().max(10_000),
  stage: z.enum(["inbox", "ready"]).optional(),
  conversationId: z.uuid().optional(),
});
export type PersonalTicketDraft = z.infer<typeof personalTicketDraftSchema>;

export const readPersonalTicketDraft = (key: string): PersonalTicketDraft =>
  readLocalDraft(key, (raw) => {
    const parsed = personalTicketDraftSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }) ?? { id: crypto.randomUUID(), title: "", description: "" };

export type Ticket = Pick<
  PlanningTicket,
  | "id"
  | "projectId"
  | "epicId"
  | "title"
  | "description"
  | "state"
  | "version"
  | "updatedAt"
  | "trashedAt"
  | "responsibleName"
  | "requirementApprovedAt"
  | "criteriaCount"
> & {
  currentContent?: string | null | undefined;
  hasChange?: boolean | undefined;
};

export type TicketDocumentSave = {
  id: string;
  ticketVersion: number;
};

export type TicketDetail = {
  ticket: Ticket;
  requirement: RequirementContent | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
};
