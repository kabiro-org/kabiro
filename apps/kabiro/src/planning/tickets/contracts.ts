import { z } from "zod";
import type { RequirementContent, TechnicalDesignContent } from "#domain/requirement";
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
  attachmentSequence: z.number().int().nonnegative().optional(),
});
export type PersonalTicketDraft = z.infer<typeof personalTicketDraftSchema>;

export const readPersonalTicketDraft = (key: string): PersonalTicketDraft =>
  readLocalDraft(key, (raw) => {
    const parsed = personalTicketDraftSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }) ?? { id: crypto.randomUUID(), title: "", description: "" };

export type Ticket = Pick<
  PlanningTicket,
  "id" | "projectId" | "epicId" | "title" | "description" | "state" | "version"
> & {
  currentContent?: string | null | undefined;
  requirementApprovedAt?: string | number | null | undefined;
  updatedAt?: string | undefined;
  trashedAt?: string | number | null | undefined;
  convertedToEpicId?: string | null | undefined;
};

export type TicketDocumentSave = {
  id: string;
  ticketVersion: number;
};

export type TechnicalDesignView = {
  content: TechnicalDesignContent;
  sourceCommit: string | null;
};

export type TicketDetail = {
  ticket: {
    id: string;
    projectId: string;
    epicId: string | null;
    convertedToEpicId: string | null;
    title: string;
    description: string;
    currentContent?: string | null | undefined;
    state: "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";
    version: number;
    updatedAt?: string | undefined;
    trashedAt?: string | undefined;
    requirementApprovedAt?: string | undefined;
  };
  requirement: RequirementContent | null;
  technicalDesign: TechnicalDesignView | null;
  technicalDesignPresent: boolean;
  technicalPlanningRunning: boolean;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
};
