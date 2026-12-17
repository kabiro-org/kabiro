import { z } from "zod";
import type { SourceCitation } from "#domain/conversation";
import type { RequirementContent, TechnicalDesignContent } from "#domain/requirement";
import type { PlanningTicket } from "../../planning/board/contracts";
import { optionalString } from "../../shared/optional-values";

export type RequirementProposal = {
  id: string;
  ticket: { title: string; description: string };
  requirement: RequirementContent;
  fullPlanning?: boolean | undefined;
  base: { version: number; documentId: string | null; revisionId: string | null };
};

export type TicketDraft = {
  title: string;
  description: string;
  requirement: RequirementContent;
  expectedVersion?: number;
  expectedDocumentId?: string | null;
  requirementRevisionId?: string | null;
  proposalEntryId?: string | undefined;
};

const personalTicketDraftSchema = z.object({
  id: z.uuid(),
  title: z.string().max(200),
  description: z.string().max(10_000),
  stage: z.enum(["inbox", "ready"]).optional(),
  attachmentSequence: z.number().int().nonnegative().optional(),
});
export type PersonalTicketDraft = z.infer<typeof personalTicketDraftSchema>;

export function readPersonalTicketDraft(key: string): PersonalTicketDraft {
  try {
    const parsed = personalTicketDraftSchema.safeParse(
      JSON.parse(localStorage.getItem(key) ?? "null"),
    );
    if (parsed.success) return parsed.data;
  } catch {
    /* A new local draft remains usable without browser storage. */
  }
  return { id: crypto.randomUUID(), title: "", description: "" };
}

export type Ticket = Pick<
  PlanningTicket,
  "id" | "projectId" | "epicId" | "title" | "description" | "state" | "version"
> & {
  trashedAt?: string | number | null | undefined;
  trashStopPending?: boolean | null | undefined;
  trashError?: string | null | undefined;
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

export const changeSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  ticketId: z.string(),
  approvedRequirementRevisionId: optionalString,
  branchName: z.string(),
  baseSha: z.string(),
  headSha: optionalString,
  state: z.string(),
  version: z.coerce.number().int().positive().optional(),
  runtimeAttemptId: optionalString,
  runtimeState: optionalString,
  verificationState: optionalString,
  buildTurnState: optionalString,
  buildTurnPurpose: optionalString,
  implementationState: optionalString,
  deliveryApprovedAt: optionalString,
  mergeState: optionalString,
  promotionState: optionalString,
  failure: optionalString,
});

export type Change = z.infer<typeof changeSchema>;

export type TechnicalDesignRevision = {
  id: string;
  ordinal: number;
  requirementRevisionId: string;
  sourceCommit: string;
  content: TechnicalDesignContent;
  citations: SourceCitation[];
  diagramRenders: Array<string | null>;
  rendererVersion: string;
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
    state: "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";
    version: number;
    trashedAt?: string | undefined;
    trashStopPending?: boolean | undefined;
    trashError?: string | undefined;
  };
  revisions: RequirementRevision[];
  documentRevisions: TicketDocumentRevision[];
  proposal: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
};

export const changesResponseSchema = z.object({ changes: z.array(changeSchema) });
