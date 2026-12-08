import type { Session } from "../../platform/access/contracts";
import type { Bootstrap } from "../bootstrap/contracts";
import type {
  RequirementProposal,
  RequirementRevision,
  TechnicalDesignRevision,
  Ticket,
  TicketDocumentRevision,
} from "../../coding/change/contracts";
import type { ProjectSummary } from "../../planning/projects/contracts";

export type KabiroDesktopProps = Pick<
  Bootstrap,
  "uiPreference" | "modelRelayConfigured" | "forgeOrigins"
> & { session: Session };

export type DesktopProject = ProjectSummary;

export interface TicketDetail {
  ticket: Ticket;
  revisions: RequirementRevision[];
  documentRevisions: TicketDocumentRevision[];
  proposal?: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
}

export type ReadTicketDetail = (ticketID?: string) => Promise<TicketDetail | undefined>;

export type DesktopMutation = <T>(
  operation: () => Promise<T>,
  contextIsCurrent?: () => boolean,
  key?: string,
) => Promise<{ ok: true; value: Awaited<T> } | { ok: false; value?: never }>;
