import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import type { Session } from "../../platform/access/contracts";

export type BootstrapAttachmentLimits = {
  fileBytes: number;
  messageBytes: number;
  configured: boolean;
};

export interface BootstrapInitialBoard {
  readonly projectId: string;
  readonly board: PlanningProjectBoardSnapshot;
}

export interface BootstrapRouteContext {
  readonly pathname?: string | undefined;
  readonly projectId?: string | undefined;
  readonly skipBoard?: boolean | undefined;
}

export type Bootstrap = {
  session: Session | null;
  forgeOrigins?: { browser: string; transport: string } | undefined;
  previewDomain?: string | undefined;
  modelRelayConfigured: boolean;
  personalSandboxEnabled?: boolean | undefined;
  attachmentLimits: BootstrapAttachmentLimits;
  identity: { companySignIn: boolean; sessionDays: number };
  initialProjects?: PlanningProjectsSnapshot | undefined;
  initialBoard?: BootstrapInitialBoard | undefined;
};
