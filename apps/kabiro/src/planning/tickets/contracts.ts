import { z } from "zod";
import type { SourceCitation } from "#domain/conversation";
import type { RequirementContent, TechnicalDesignContent } from "#domain/requirement";
import type { PlanningTicket } from "../board/contracts";
import { readLocalDraft } from "../local-draft";

export type RequirementProposal = {
  id: string;
  ticket: { title: string; description: string };
  requirement: RequirementContent;
  base: { version: number; revisionId: string | null };
};

export type TicketDraft = {
  title: string;
  description: string;
  requirement: RequirementContent;
  expectedVersion?: number;
  requirementRevisionId?: string | null;
  proposalEntryId?: string | undefined;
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
  trashedAt?: string | number | null | undefined;
  convertedToEpicId?: string | null | undefined;
};

export type RequirementRevision = {
  id: string;
  ordinal: number;
  canonicalContent: string;
  contentDigest: string;
  createdAt?: string | undefined;
  approvedAt?: string | undefined;
  author?: string | undefined;
  authorKind?: "human" | "ai" | undefined;
};

export type TicketDocumentRevision = RequirementRevision & {
  kind?: "requirement" | undefined;
  title: string;
  description: string;
  requirementRevisionId: string | null;
  proposalEntryId?: string | null | undefined;
};

// Exact base for the next write, independent of delayed read projections.
export type TicketDocumentSave = {
  id: string;
  ticketVersion: number;
  requirementRevisionId: string | null;
};

export type TechnicalDesignRevision = {
  id: string;
  ordinal: number;
  requirementRevisionId: string;
  sourceCommit: string;
  content: TechnicalDesignContent;
  citations: SourceCitation[];
  authorKind: "human" | "ai";
  createdAt: string;
  approved: boolean;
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
  };
  documentRevisions: TicketDocumentRevision[];
  proposal: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
};
