import type { JSX } from "@solidjs/web";
import type { DeliveryBlock, TicketBoardInput } from "#domain/interface";
import type { RequirementContent, TechnicalDesignContent } from "#domain/requirement";
import type { CandidateReviewResult } from "#domain/review";
import type { PrerequisiteView } from "#domain/ticket";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import type {
  RequirementProposal,
  TechnicalDesignRevision,
  TicketDocumentSave,
  TicketDraft,
} from "../../coding/change/contracts";
import { type Epic, requirementContent } from "../projects/contracts";

export type TicketDependenciesProps = {
  prerequisites: readonly PrerequisiteView[];
  pending: boolean;
  onOpen(ticketId: string): void;
  onRemove(ticketId: string): void;
};

export type TicketDependencyPickerProps = {
  candidates: readonly { id: string; title: string }[];
  admitted: boolean;
  onAdd(ticketId: string): Promise<boolean>;
};

type TicketWorkspaceDependencies = Omit<TicketDependenciesProps, "pending"> &
  TicketDependencyPickerProps & {
    pending?: boolean | undefined;
  };

export type TicketView = {
  id: string;
  title: string;
  description: string;
  state: TicketBoardInput["ticketState"];
  version: number;
  epicId?: string | null | undefined;
  convertedToEpicId?: string | null | undefined;
  trashedAt?: string | number | null | undefined;
  trashStopPending?: boolean | null | undefined;
};

export type RequirementRevisionView = {
  id: string;
  ordinal: number;
  canonicalContent: string;
  contentDigest: string;
  createdAt?: string | undefined;
  approvedAt?: string | undefined;
  author?: string | null | undefined;
  authorKind?: "human" | "ai" | undefined;
  title?: string | undefined;
  description?: string | undefined;
};

export type TicketDocumentRevisionView = RequirementRevisionView & {
  title: string;
  description: string;
  requirementRevisionId: string | null;
};

type ChangeView = {
  id: string;
  approvedRequirementRevisionId?: string | undefined;
  state: string;
  baseSha: string;
  headSha?: string | null | undefined;
  branchName: string;
  runtimeState?: string | undefined;
  verificationState?: string | undefined;
  buildTurnState?: string | undefined;
  buildTurnPurpose?: string | undefined;
  implementationState?: string | undefined;
  failure?: string | undefined;
};

type DeliveryView = {
  openReviewThreads?: number | undefined;
  checksStopId?: string | undefined;
  checksRetryAttemptId?: string | undefined;
  pullRequestNumber?: number | undefined;
  pullRequestUrl?: string | undefined;
  pullRequestState?: string | undefined;
  verificationState?: string | undefined;
  verificationSummary?: string | undefined;
  verificationPreparationFailure?: string | undefined;
  verificationComputeWait?: boolean | undefined;
  verificationFailureKind?: string | undefined;
  correctionState?: string | undefined;
  actionRunUrl?: string | undefined;
  reviewState?: string | undefined;
  reviewCurrent?: boolean | undefined;
  reviewSummary?: string | undefined;
  reviewUi?: "checked" | "not-applicable" | "unverified" | undefined;
  reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  reviewFindings?: CandidateReviewResult["findings"] | undefined;
  approvedAt?: string | undefined;
  mergeState?: string | undefined;
  promotionState?: string | undefined;
  promotionId?: string | undefined;
  promotionFailure?: string | undefined;
  cleanupError?: string | undefined;
  replacementRuntimeState?: string | undefined;
};

export type TicketWorkspaceProps = {
  projectID?: string | undefined;
  people?: JSX.Element;
  feedbackID?: string | undefined;
  current: {
    ticket: TicketView;
    revisions: RequirementRevisionView[];
    documentRevisions: TicketDocumentRevisionView[];
    origin: { id: string; title: string } | null;
    followUps: Array<{ id: string; title: string }>;
    proposal?: RequirementProposal | null;
    technicalDesigns?: TechnicalDesignRevision[] | undefined;
    technicalDesignPresent?: boolean | undefined;
    technicalPlanningPending?: boolean | undefined;
  };
  ticketReference: string;
  change?: ChangeView | undefined;
  delivery?: DeliveryView | undefined;
  deliveryBlock?: DeliveryBlock | undefined;
  latestRevision?: RequirementRevisionView | undefined;
  latestRequirement?: RequirementContent | undefined;
  pending: boolean;
  buildInProgress?: boolean;
  buildTodos?: readonly AgentTodoItem[] | undefined;
  buildActivity?: string | undefined;
  epics: readonly Epic[];
  dependencies: TicketWorkspaceDependencies;
  onAssignEpic(epicId: string | null): void;
  drafts: Map<string, TicketDraft>;
  onInterview(): void;
  onFullPlanning?(): void;
  onTechnicalPlanning?(): void;
  onSaveTechnicalDesign?(revisionID: string, content: TechnicalDesignContent): Promise<boolean>;
  planningBusy?: boolean;
  onSaveDocument(input: TicketDraft, ticketID: string): Promise<TicketDocumentSave | undefined>;
  onConfirmRequirements(
    input: TicketDraft,
    ticketID: string,
  ): Promise<TicketDocumentSave | undefined>;
  clarificationAction: { label: string; status: boolean; working?: boolean | undefined };
  awaitingAnswer?: boolean;
  onFollowUp(): void;
  onOpenTicket(id: string): void;
  onOpenEpic(id: string): void;
  onTrash(): void;
  onRestore(): void;
  onImplement(revisionID: string): void;
  codingOptionsOpen: boolean;
  implementationAvailable: boolean;
  computeWait?: string | null | undefined;
  onStopImplementation(): void;
  onOpenIDE(): void;
  onOpenLocalConnect?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  livePreview?: (() => JSX.Element) | undefined;
  active?: boolean | undefined;
  onApproveDelivery(changeID: string): void;
  onRetryReview?(changeID: string): void;
  onRetryPromotion?(changeID: string): void;
  onResumeChecks?(changeID: string): void;
  canDevelop: boolean;
  userID?: string;
};

export function canEditTicketSpecification(ticket: TicketView): boolean {
  return !ticket.trashedAt && !ticket.convertedToEpicId && ticket.state !== "cancelled";
}

export function parseRequirement(revision: RequirementRevisionView) {
  return requirementContent(revision, true);
}

export function normalizedRequirement(content: RequirementContent): RequirementContent {
  return {
    summary: content.summary.trim(),
    acceptanceCriteria: content.acceptanceCriteria.map((value) => value.trim()).filter(Boolean),
    nonGoals: content.nonGoals.map((value) => value.trim()).filter(Boolean),
  };
}

export function sameRequirement(left: RequirementContent, right: RequirementContent) {
  return (
    JSON.stringify(normalizedRequirement(left)) === JSON.stringify(normalizedRequirement(right))
  );
}
