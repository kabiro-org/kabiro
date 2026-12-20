import type { JSX } from "@solidjs/web";
import type { DeliveryBlock, TicketBoardInput } from "#domain/interface";
import type { RequirementContent, TechnicalDesignContent } from "#domain/requirement";
import type { PrerequisiteView } from "#domain/ticket";
import type { AgentMessage, AgentTodoItem } from "../../agents/agent/contracts";
import type { StudioWindowChrome } from "../../app/ui/workspace-chrome";
import type {
  Change,
  RequirementProposal,
  RequirementRevision,
  TechnicalDesignRevision,
  TicketDocumentRevision,
  TicketDocumentSave,
  TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { type Epic, requirementContent } from "../projects/contracts";

export type TicketDependencyPickerProps = {
  candidates: readonly { id: string; title: string }[];
  admitted: boolean;
  onAdd(ticketId: string): Promise<boolean>;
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
};

export type RequirementRevisionView = Omit<RequirementRevision, "author"> & {
  author?: string | null | undefined;
  title?: string | undefined;
  description?: string | undefined;
};

export type TicketDocumentRevisionView = Omit<TicketDocumentRevision, "author"> & {
  author?: string | null | undefined;
};

type ChangeView = Pick<Change, "id" | "state" | "baseSha" | "branchName"> &
  Partial<
    Pick<
      Change,
      | "approvedRequirementRevisionId"
      | "runtimeState"
      | "verificationState"
      | "buildTurnState"
      | "buildTurnPurpose"
      | "implementationState"
      | "failure"
    >
  > & { headSha?: string | null | undefined };

export type TicketWorkspaceProps = {
  windowChrome?: StudioWindowChrome | undefined;
  projectID?: string | undefined;
  people?: JSX.Element;
  feedbackID?: string | undefined;
  current: {
    ticket: TicketView;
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
  buildMessages?: readonly AgentMessage[] | undefined;
  chatSplitOpen?: boolean | undefined;
  interviewActive?: boolean | undefined;
  interviewDecisions?:
    | readonly { readonly id: string; readonly question: string; readonly answer: string }[]
    | undefined;
  epics: readonly Epic[];
  dependencies: TicketDependencyPickerProps & {
    prerequisites: readonly PrerequisiteView[];
    pending?: boolean | undefined;
    onOpen(ticketId: string): void;
    onRemove(ticketId: string): void;
  };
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

export const canEditTicketSpecification = (t: TicketView) =>
  !t.trashedAt && !t.convertedToEpicId && t.state !== "cancelled";

export const parseRequirement = (rev: RequirementRevisionView) => requirementContent(rev, true);

export const normalizedRequirement = (c: RequirementContent): RequirementContent => ({
  summary: c.summary.trim(),
  acceptanceCriteria: c.acceptanceCriteria.map((v) => v.trim()).filter(Boolean),
  nonGoals: c.nonGoals.map((v) => v.trim()).filter(Boolean),
});

export const sameRequirement = (a: RequirementContent, b: RequirementContent) =>
  JSON.stringify(normalizedRequirement(a)) === JSON.stringify(normalizedRequirement(b));
